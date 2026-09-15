import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DailyLedgerJob, dailyStatsSourceFor } from "./dailyLedger.js";
import { buildConfig } from "./config.js";
import { GridStore } from "./state.js";

const DAY = 86_400_000;
const MIN = 60_000;
const D0 = Date.UTC(2026, 8, 14); // 2026-09-14 00:00Z
const CONFIG = buildConfig({ lowerBound: 50000, upperBound: 60000, symbol: "BTCUSDT" });

function fresh(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-ledger-")), "test.db"));
}

function candle(openTime: number, close: number) {
  return { openTime, open: close, high: close + 1, low: close - 1, close };
}

test("source tag follows the ledger environment the way report and lab write it", () => {
  assert.equal(dailyStatsSourceFor("live"), "live");
  assert.equal(dailyStatsSourceFor("testnet"), "live");
  assert.equal(dailyStatsSourceFor("shadow"), "shadow");
  assert.equal(dailyStatsSourceFor("shadow-live"), "shadow");
});

test("observed candles become today's persisted row with its closing price", async () => {
  const store = fresh();
  let now = D0 + 3 * 60 * MIN; // 03:00Z
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 120; m++) job.onCandle(candle(D0 + 60 * MIN + m * MIN, 55000 + m));
  await job.tick();
  const rows = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.day, "2026-09-14");
  assert.equal(rows[0]!.lastClose, 55119);
  assert.equal(rows[0]!.inventoryMtmQuote, 0, "no inventory held: a flat mark, not an unknown one");
  assert.equal(rows[0]!.source, "live");

  // A later pass in the same day REPLACES the row (idempotent per day): a
  // continuously observing process has growing coverage, so it always wins.
  now = D0 + 4 * 60 * MIN;
  for (let m = 0; m < 60; m++) job.onCandle(candle(D0 + 3 * 60 * MIN + m * MIN, 56000));
  await job.tick();
  const again = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 10 });
  assert.equal(again.length, 1);
  assert.equal(again[0]!.lastClose, 56000);
  assert.ok((again[0]!.klineCoverage ?? 0) > (rows[0]!.klineCoverage ?? 1), "coverage grew");
  store.close();
});

test("a day with no observed candles gets no row — unknown, never flat", async () => {
  const store = fresh();
  // Activity yesterday (a filled BUY) so the window covers two days...
  store.recordPendingNew({
    clientOrderId: "g1_B_L1_y",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 1,
    price: "51000.00",
    origQty: "0.001",
    now: D0 - 12 * 60 * MIN,
  });
  store.ackOrder("g1_B_L1_y", 1, D0 - 12 * 60 * MIN);
  store.applyOrderState({
    clientOrderId: "g1_B_L1_y",
    status: "FILLED",
    executedQty: "0.001",
    cummulativeQuoteQty: "51",
    exchangeOrderId: 1,
    now: D0 - 11 * 60 * MIN,
  });
  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  // ...but the bot only observed today's candles.
  for (let m = 0; m < 30; m++) job.onCandle(candle(D0 + m * MIN, 52000));
  await job.tick();
  const rows = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 10 });
  assert.deepEqual(
    rows.map((r) => r.day),
    ["2026-09-14"],
    "yesterday has no row because nothing was observed for it",
  );
  // Today's mark values the inventory carried in from yesterday.
  assert.equal(rows[0]!.inventoryMtmQuote, 0.001 * 52000 - 51);
  store.close();
});

test("yesterday's candles are kept through rollover and pruned after", () => {
  const store = fresh();
  let now = D0 + 23 * 60 * MIN + 59 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  job.onCandle(candle(now, 1));
  now = D0 + DAY + MIN; // just past midnight
  job.onCandle(candle(now, 1));
  assert.deepEqual(job.observedDays(), [D0, D0 + DAY], "yesterday survives the rollover");
  now = D0 + 2 * DAY + MIN;
  job.onCandle(candle(now, 1));
  assert.deepEqual(job.observedDays(), [D0 + DAY, D0 + 2 * DAY], "two days back is pruned");
  store.close();
});

test("a failed pass is one event and never a throw", async () => {
  const store = fresh();
  const events: string[] = [];
  const job = new DailyLedgerJob({ store, config: CONFIG, onEvent: (m) => events.push(m) });
  job.onCandle(candle(Date.now(), 1));
  store.close(); // the pass will hit a closed database
  await job.tick();
  assert.equal(events.length, 1);
  assert.match(events[0]!, /daily ledger pass failed/);
});

test("the job never imports the exchange client", () => {
  const src = readFileSync("src/dailyLedger.ts", "utf8");
  assert.doesNotMatch(src, /binanceRest|publicGet|fetch\(/);
});

test("a restart's partial view never overwrites a fuller row for the same day", async () => {
  const store = fresh();
  // Pass 1: a long-running process has observed 20 hours of today.
  let now = D0 + 20 * 60 * MIN;
  const before = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 20 * 60; m++) before.onCandle(candle(D0 + m * MIN, 50000 + (m % 7)));
  await before.tick();
  const full = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.ok((full.klineCoverage ?? 0) > 0.99);
  const offeredBefore = full.zigzagReversals;

  // Pass 2: a restart at 22:00 has seen 30 minutes of candles.
  now = D0 + 22 * 60 * MIN + 30 * MIN;
  const after = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 30; m++) after.onCandle(candle(D0 + 22 * 60 * MIN + m * MIN, 50000));
  await after.tick();
  const kept = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.equal(kept.zigzagReversals, offeredBefore, "the 20-hour row stands");
  assert.equal(kept.klineCoverage, full.klineCoverage);

  // A day with no row yet is written whatever its coverage.
  now = D0 + DAY + 10 * MIN;
  after.onCandle(candle(D0 + DAY + 5 * MIN, 51000));
  await after.tick();
  const days = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 }).map((r) => r.day);
  assert.deepEqual(days, ["2026-09-14", "2026-09-15"]);
  store.close();
});

test("a row written before the coverage column existed is overwritten by any observed pass", async () => {
  const store = fresh();
  store.upsertDailyStats({
    day: "2026-09-14",
    generation: 1,
    symbol: "BTCUSDT",
    stats: {
      cycles: 0,
      grossQuote: 0,
      feeQuote: 0,
      netQuote: 0,
      medianCycleMin: null,
      medianFillLatencyMin: null,
      gateRedPct: 0,
      outOfRangePct: 0,
      inventoryPctTW: 0,
      inventoryDrawdownQuote: 0,
      zigzagReversals: 99,
      captureRatio: null,
    },
    now: 1,
  });
  assert.equal(store.dailyStatsKlineCount("2026-09-14", "live", "BTCUSDT"), null);
  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 10; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  const row = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.notEqual(row.zigzagReversals, 99);
  assert.ok(row.klineCoverage !== null);
  store.close();
});

test("review finding 1: a dropped candle does not freeze the day's row", async () => {
  const store = fresh();
  let now = D0 + 1000 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 1000; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  const before = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.equal(before.klineCount, 1000);

  // A reconnect loses minute 1000. Every later pass has a LOWER ratio than
  // before (n = T - 1), which the old ratio guard read as "worse coverage"
  // for the rest of the day. The count still grows, so the row keeps moving.
  for (let m = 1001; m < 1439; m++) job.onCandle(candle(D0 + m * MIN, 50000 + m));
  now = D0 + 1439 * MIN;
  await job.tick();
  const after = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.equal(after.klineCount, 1438, "the end-of-day pass was written");
  assert.equal(after.lastClose, 50000 + 1438);
  assert.ok((after.klineCoverage ?? 1) < 1 && (after.klineCoverage ?? 0) > 0.99);
  store.close();
});

test("review finding 5: the CLI report, the ledger and the harness write the same source tag", async () => {
  const store = fresh();
  const shadow = buildConfig({ lowerBound: 50000, upperBound: 60000, symbol: "BTCUSDT", shadowMode: true });
  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: shadow, nowFn: () => now });
  for (let m = 0; m < 10; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  assert.equal(job.source, "shadow");
  assert.equal(store.dailyStatsRows({ symbol: "BTCUSDT", source: "shadow", limit: 5 }).length, 1);
  // The CLI path, given no explicit source, lands on the SAME tag.
  const { buildDailyStats } = await import("./report.js");
  const rows = await buildDailyStats(store, shadow, {
    nowMs: now,
    maxDays: 1,
    klinesFor: () => Promise.resolve([{ openTime: D0, high: 1, low: 1, close: 1 }]),
  });
  assert.equal(rows.length, 1);
  assert.equal(store.dailyStatsRows({ symbol: "BTCUSDT", source: "shadow", limit: 5 }).length, 1);
  assert.equal(store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 }).length, 0);
  store.close();
});

test("review finding 3: a pass looks up only the window's cycles, each once", async () => {
  const store = fresh();
  const env = "testnet" as const;
  const cycle = (n: number, closedAt: number) =>
    store.recordCycle({
      symbol: "BTCUSDT",
      environment: env,
      generation: 1,
      level: n,
      qty: "0.001",
      buyClientOrderId: `g1_B_L${n}_c`,
      sellClientOrderId: `g1_S_L${n}_c`,
      buyQuote: 50,
      sellQuote: 51,
      feeQuote: 0,
      pnlQuote: 1,
      unvalued: 0,
      closedAt,
    });
  for (let n = 0; n < 40; n++) cycle(n, D0 - (10 + n) * DAY); // old history, outside any 2-day window
  cycle(100, D0 + 30 * MIN); // today
  let lookups = 0;
  const original = store.getOrder.bind(store);
  store.getOrder = (id: string) => {
    lookups += 1;
    return original(id);
  };
  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 30; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  assert.equal(lookups, 1, "one lookup for the one cycle inside the window, not 41 per day");
  store.close();
});

test("review (22) finding 1: the end-of-day mark follows disposals and imports, like the ledger", async () => {
  const store = fresh();
  const buyAt = D0 - 6 * 60 * MIN;
  store.recordPendingNew({
    clientOrderId: "g1_B_L1_d",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 1,
    price: "50000.00",
    origQty: "0.010",
    now: buyAt,
  });
  store.ackOrder("g1_B_L1_d", 1, buyAt);
  store.applyOrderState({
    clientOrderId: "g1_B_L1_d",
    status: "FILLED",
    executedQty: "0.010",
    cummulativeQuoteQty: "500",
    exchangeOrderId: 1,
    now: buyAt + MIN,
  });
  // A manual import of 0.005 at a 250 cost basis, then a re-range disposal
  // sells ALL 0.015 through disposal_orders. The grid `orders` table alone
  // still shows 0.010 held forever.
  store.recordInventoryAdjustment({
    symbol: "BTCUSDT",
    kind: "MANUAL_INVENTORY",
    qty: "0.005",
    costBasisQuote: 250,
    note: "test import",
    now: buyAt + 2 * MIN,
  });
  store.recordPendingDisposal({
    clientOrderId: "disp-1",
    planId: "rerange-1",
    symbol: "BTCUSDT",
    qty: "0.015",
    price: "51000.00",
    now: buyAt + 3 * MIN,
  });
  store.updateDisposal("disp-1", "FILLED", "0.015", buyAt + 4 * MIN, 2, "765");
  const flow = store.inventoryFlow("BTCUSDT");
  assert.deepEqual(
    flow.map((f) => [f.side, f.qtyBase]),
    [
      ["BUY", 0.01],
      ["BUY", 0.005],
      ["SELL", 0.015],
    ],
  );

  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 30; m++) job.onCandle(candle(D0 + m * MIN, 60000));
  await job.tick();
  const row = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 }).at(-1)!;
  assert.equal(
    row.inventoryMtmQuote,
    0,
    "nothing is held after the disposal: the mark is flat, not 0.010 x 60000",
  );
  store.close();
});

test("review (22) finding 3: a quiet day belongs to the generation that had armed by then", async () => {
  const store = fresh();
  const gen1At = D0 - 3 * DAY;
  const gen2At = D0 + 12 * 60 * MIN; // gen 2's first order is midday today
  const order = (id: string, generation: number, now: number) => {
    store.recordPendingNew({
      clientOrderId: id,
      symbol: "BTCUSDT",
      side: "BUY",
      generation,
      level: 1,
      price: "50000.00",
      origQty: "0.001",
      now,
    });
    store.ackOrder(id, generation, now);
    store.applyOrderState({
      clientOrderId: id,
      status: "FILLED",
      executedQty: "0.001",
      cummulativeQuoteQty: "50",
      exchangeOrderId: generation,
      now: now + MIN,
    });
  };
  order("g1_B_L1_a", 1, gen1At);
  order("g2_B_L1_a", 2, gen2At);
  store.setMeta("generation", "2");
  const now = D0 + 13 * 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  // Yesterday (quiet, gen 1 era) and today (gen 2 armed at noon).
  for (let m = 0; m < 60; m++) job.onCandle(candle(D0 - DAY + m * MIN, 50000));
  for (let m = 0; m < 60; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  const rows = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 });
  assert.deepEqual(
    rows.map((r) => [r.day, r.generation]),
    [
      ["2026-09-13", 1],
      ["2026-09-14", 2],
    ],
    "the quiet day is NOT stamped with the current generation",
  );
  store.close();
});
