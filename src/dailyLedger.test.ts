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
  assert.equal(store.dailyStatsCoverage("2026-09-14", "live", "BTCUSDT"), null);
  const now = D0 + 60 * MIN;
  const job = new DailyLedgerJob({ store, config: CONFIG, nowFn: () => now });
  for (let m = 0; m < 10; m++) job.onCandle(candle(D0 + m * MIN, 50000));
  await job.tick();
  const row = store.dailyStatsRows({ symbol: "BTCUSDT", source: "live", limit: 5 })[0]!;
  assert.notEqual(row.zigzagReversals, 99);
  assert.ok(row.klineCoverage !== null);
  store.close();
});
