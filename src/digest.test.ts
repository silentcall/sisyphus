import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildWeeklyDigest,
  classifyHalt,
  formatWeeklyDigest,
  isReconcileFault,
  type DigestDay,
  type DigestInputs,
} from "./digest.js";
import { digestDaysFromRows, runWeeklyDigest, META_LAST_DIGEST } from "./weeklyDigest.js";
import { GridStore } from "./state.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 6, 31, 6, 0, 0);
const WEEK_START = NOW - 7 * DAY;

function day(over: Partial<DigestDay> = {}): DigestDay {
  return {
    day: "2026-07-25",
    cycles: 2,
    netQuote: 1,
    feeQuote: 0.2,
    zigzagReversals: 8,
    inventoryDrawdownQuote: -3,
    ...over,
  };
}

function inputs(over: Partial<DigestInputs> = {}): DigestInputs {
  return {
    symbol: "LINKUSDT",
    weekStartMs: WEEK_START,
    weekEndMs: NOW,
    days: [day()],
    haltEvents: [],
    reconcileEvents: [],
    totalQuoteCapital: 120,
    maxUnrealizedLossQuote: 30,
    ...over,
  };
}

// ---- halt classification ----

test("halts are bucketed by cause, and cleanup chatter is not a halt", () => {
  assert.equal(classifyHalt("market data stale for 12.4s (> 10s) — never trade blind"), "data");
  assert.equal(classifyHalt("daily realized loss -25.10 breaches maxDailyLossQuote 25"), "risk");
  assert.equal(classifyHalt("unrealized loss -30.40 on 3.10000000 base inventory breaches"), "risk");
  assert.equal(classifyHalt("price closed at 7.9, outside grid range [8.045, 8.673]"), "risk");
  assert.equal(classifyHalt("post-reconnect reconciliation found unrepairable mismatches"), "reconcile");
  assert.equal(classifyHalt("kill switch (k pressed twice)"), "manual");
  assert.equal(classifyHalt("order placement outcome unknown for g1_B_L3_a1: fetch failed"), "infra");
  assert.equal(classifyHalt("engine error: boom"), "infra");

  // The same `halt` kind carries the cancel-all follow-ups — counting them
  // would report three halts where one happened.
  assert.equal(classifyHalt("cancel-all issued (7 orders)"), null);
  assert.equal(classifyHalt("cancel-all attempt 2/3 FAILED: fetch failed — retrying"), null);
});

test("reconcile faults are failures, not routine reconcile chatter", () => {
  assert.ok(isReconcileFault("post-reconnect reconciliation failed — halting:\n..."));
  assert.ok(isReconcileFault("post-reconnect reconciliation errored: fetch failed — staying paused"));
  assert.ok(!isReconcileFault("retroactive replace-on-fill for g1_B_L3_a1 (1.20000)"));
  assert.ok(!isReconcileFault("adopted 2 orders, synced 1"));
});

// ---- the five KPIs ----

test("capture ratio is cycles over reversals, and null when nothing was offered", () => {
  const d = buildWeeklyDigest(
    inputs({
      days: [day({ cycles: 3, zigzagReversals: 10 }), day({ cycles: 1, zigzagReversals: 10 })],
    }),
  );
  assert.equal(d.cycles, 4);
  assert.equal(d.reversals, 20);
  assert.equal(d.captureRatio, 0.2);

  const quiet = buildWeeklyDigest(inputs({ days: [day({ cycles: 0, zigzagReversals: 0 })] }));
  assert.equal(
    quiet.captureRatio,
    null,
    "a market that offered nothing must not read as a 0% capture failure",
  );
});

test("net yield is scaled to 30 days on deployed capital", () => {
  const d = buildWeeklyDigest(
    inputs({ days: [day({ netQuote: 2.8 }), day({ netQuote: 2.8 })], totalQuoteCapital: 120 }),
  );
  assert.equal(d.netQuote, 5.6);
  // 5.6 / 120 = 4.667% over 7 days -> x30/7 = 20%
  assert.ok(Math.abs(d.netYieldPct30d! - 20) < 1e-9, `got ${d.netYieldPct30d}`);
});

test("drawdown utilization uses the worst single day, not the sum", () => {
  const d = buildWeeklyDigest(
    inputs({
      days: [day({ inventoryDrawdownQuote: -6 }), day({ inventoryDrawdownQuote: -18 })],
      maxUnrealizedLossQuote: 30,
    }),
  );
  assert.equal(d.worstDrawdownQuote, -18, "the limit is evaluated at a point in time, so days don't add");
  assert.equal(d.drawdownUtilizationPct, 60);
});

test("reconcile faults and halts by cause are counted over the window", () => {
  const d = buildWeeklyDigest(
    inputs({
      haltEvents: [
        { ts: WEEK_START + DAY, message: "market data stale for 12.4s (> 10s)" },
        { ts: WEEK_START + DAY + 1000, message: "cancel-all issued (7 orders)" },
        { ts: WEEK_START + 3 * DAY, message: "engine error: boom" },
        { ts: WEEK_START + 4 * DAY, message: "daily realized loss -25.10 breaches maxDailyLossQuote 25" },
      ],
      reconcileEvents: [
        { ts: WEEK_START + DAY, message: "retroactive replace-on-fill for g1_B_L3_a1 (1.2)" },
        { ts: WEEK_START + 2 * DAY, message: "post-reconnect reconciliation errored: fetch failed" },
      ],
    }),
  );
  assert.equal(d.haltTotal, 3, "the cancel-all follow-up is not a fourth halt");
  assert.deepEqual(d.halts, { risk: 1, data: 1, reconcile: 0, manual: 0, infra: 1 });
  assert.equal(d.reconcileFaults, 1);
});

// ---- formatting ----

test("the message states each KPI and what it would mean", () => {
  const text = formatWeeklyDigest(
    buildWeeklyDigest(
      inputs({
        days: [day({ cycles: 3, zigzagReversals: 10, netQuote: 1.5, inventoryDrawdownQuote: -21 })],
        haltEvents: [{ ts: NOW - DAY, message: "engine error: boom" }],
        reconcileEvents: [{ ts: NOW - DAY, message: "reconciliation failed" }],
      }),
    ),
  );
  assert.match(text, /Capture ratio: 30%/);
  assert.match(text, /Net: \+1\.50 quote/);
  assert.match(text, /Drawdown budget: 70% used.*de-risking one level/s);
  assert.match(text, /Reconcile faults: 1 — MUST be zero/);
  assert.match(text, /Halts: 1 \(infra 1\)/);
  assert.match(text, /infra halts argue for ops work/);
});

test("a clean week reads as clean, without alarming language", () => {
  const text = formatWeeklyDigest(buildWeeklyDigest(inputs()));
  assert.match(text, /Reconcile faults: 0/);
  assert.match(text, /Halts: none/);
  assert.doesNotMatch(text, /MUST be zero/);
  assert.doesNotMatch(text, /de-risking/);
});

// ---- the run: window, guard, persistence ----

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-digest-")), "test.db"));
}

test("digestDaysFromRows takes only the days inside the window", () => {
  const rows = ["2026-07-20", "2026-07-25", "2026-07-31"].map((d) => ({
    day: d,
    cycles: 1,
    netQuote: 0.5,
    feeQuote: 0.1,
    zigzagReversals: 4,
    inventoryDrawdownQuote: -1,
  }));
  const days = digestDaysFromRows(rows, WEEK_START, NOW);
  assert.deepEqual(
    days.map((d) => d.day),
    ["2026-07-25"],
    "2026-07-20 predates the window; 2026-07-31 is the current, incomplete day",
  );
});

function runDeps(store: GridStore, over: Partial<Parameters<typeof runWeeklyDigest>[0]> = {}) {
  return {
    store,
    symbol: "LINKUSDT",
    totalQuoteCapital: 120,
    maxUnrealizedLossQuote: 30,
    send: async () => true,
    out: () => {},
    now: () => NOW,
    ...over,
  };
}

function seedDay(store: GridStore, dayStr: string): void {
  store.upsertDailyStats({
    day: dayStr,
    generation: 1,
    symbol: "LINKUSDT",
    stats: {
      cycles: 2,
      grossQuote: 1.4,
      feeQuote: 0.4,
      netQuote: 1,
      medianCycleMin: 120,
      medianFillLatencyMin: 300,
      gateRedPct: 10,
      outOfRangePct: 5,
      inventoryPctTW: 40,
      inventoryDrawdownQuote: -5,
      zigzagReversals: 8,
      captureRatio: 0.25,
    },
  });
}

test("a run sends once, records the send, and refuses to send again the same week", async () => {
  const store = freshStore();
  seedDay(store, "2026-07-28");
  const sent: string[] = [];

  const first = await runWeeklyDigest(runDeps(store, { send: async (t) => (sent.push(t), true) }));
  assert.equal(first.status, "sent");
  assert.equal(sent.length, 1);
  assert.equal(store.getMeta(META_LAST_DIGEST), String(NOW));

  const second = await runWeeklyDigest(runDeps(store, { now: () => NOW + DAY }));
  assert.equal(second.status, "skipped");
  assert.match(second.status === "skipped" ? second.reason : "", /days ago/);
  assert.equal(sent.length, 1, "a second cron tick in the same week must not re-send");

  seedDay(store, "2026-08-02"); // a day inside the FOLLOWING week's window
  const later = await runWeeklyDigest(
    runDeps(store, { now: () => NOW + 7 * DAY, send: async (t) => (sent.push(t), true) }),
  );
  assert.equal(later.status, "sent", "the next week sends again");
  store.close();
});

test("--force overrides the once-a-week guard", async () => {
  const store = freshStore();
  seedDay(store, "2026-07-28");
  await runWeeklyDigest(runDeps(store));
  const forced = await runWeeklyDigest(runDeps(store, { force: true }));
  assert.equal(forced.status, "sent");
  store.close();
});

test("a failed delivery still records the attempt — no retry storm on the next tick", async () => {
  const store = freshStore();
  seedDay(store, "2026-07-28");
  const result = await runWeeklyDigest(runDeps(store, { send: async () => false }));
  assert.equal(result.status, "sent");
  assert.equal(result.status === "sent" && result.delivered, false);
  assert.equal(store.getMeta(META_LAST_DIGEST), String(NOW));
  store.close();
});

test("with no daily rows there is nothing to report and nothing is sent", async () => {
  const store = freshStore();
  let sends = 0;
  const result = await runWeeklyDigest(
    runDeps(store, {
      send: async () => {
        sends++;
        return true;
      },
    }),
  );
  assert.equal(result.status, "skipped");
  assert.equal(sends, 0);
  assert.equal(store.getMeta(META_LAST_DIGEST), undefined, "a skipped run must not consume the week");
  store.close();
});

test("halt and reconcile events are read from the window only", async () => {
  const store = freshStore();
  seedDay(store, "2026-07-28");
  store.addEvent("halt", "engine error: last month", WEEK_START - 30 * DAY);
  store.addEvent("halt", "market data stale for 12s", WEEK_START + DAY);
  store.addEvent("reconcile", "post-reconnect reconciliation failed", WEEK_START + 2 * DAY);

  const result = await runWeeklyDigest(runDeps(store));
  assert.equal(result.status, "sent");
  if (result.status !== "sent") return;
  assert.equal(result.digest.haltTotal, 1, "last month's halt is outside the window");
  assert.deepEqual(result.digest.halts.data, 1);
  assert.equal(result.digest.reconcileFaults, 1);
  store.close();
});
