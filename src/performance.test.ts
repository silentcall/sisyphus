import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  PERFORMANCE_DAYS,
  PERFORMANCE_FILLS,
  PERFORMANCE_TABLE_DAYS,
  buildPerformanceSnapshot,
  type PerformanceInputs,
} from "./performance.js";
import { MIN_OBS } from "./validation.js";
import type { DailyStatsRow } from "./state.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 8, 15, 12);

function day(n: number): string {
  return new Date(T0 - n * DAY).toISOString().slice(0, 10);
}

function row(n: number, over: Partial<DailyStatsRow> = {}): DailyStatsRow {
  return {
    day: day(n),
    generation: 1,
    source: "live",
    symbol: "BTCUSDT",
    cycles: 2,
    grossQuote: 1.1,
    feeQuote: 0.1,
    netQuote: 1,
    gateRedPct: 0,
    outOfRangePct: 0,
    inventoryPctTW: 10,
    inventoryDrawdownQuote: -5,
    zigzagReversals: 4,
    captureRatio: 0.5,
    inventoryMtmQuote: -2,
    lastClose: 100,
    klineCoverage: 1,
    klineCount: 1440,
    computedAt: T0,
    ...over,
  };
}

function inputs(over: Partial<PerformanceInputs> = {}): PerformanceInputs {
  return {
    nowMs: T0,
    symbol: "BTCUSDT",
    generation: 1,
    startedAtMs: T0 - 10 * DAY,
    entryPrice: 100,
    totalQuoteCapital: 1000,
    maxUnrealizedLossQuote: 50,
    feePctPerSide: 0.001,
    realizedAllQuote: 30,
    realizedTodayQuote: 2,
    cyclesAll: 40,
    cyclesToday: 3,
    feesAllQuote: 4,
    feesTodayQuote: 0.3,
    unrealizedQuote: -12,
    inventoryBase: 0.01,
    restingBuys: 5,
    restingSells: 2,
    rows: [row(2), row(1), row(0)],
    realizedBeforeRowsQuote: 0,
    levels: [90, 95, 100, 105, 110],
    lowerBound: 90,
    upperBound: 110,
    fills: [{ ts: T0 - 1000, side: "BUY", price: 95 }],
    ...over,
  };
}

test("the headline is Total PnL = realized + unrealized, on the whole allocation", () => {
  const s = buildPerformanceSnapshot(inputs());
  assert.equal(s.headline.totalPnlQuote, 18);
  assert.equal(s.headline.realizedNetQuote, 30);
  assert.equal(s.headline.unrealizedQuote, -12);
  assert.ok(Math.abs(s.headline.returnOnAllocationPct - 1.8) < 1e-9);
  assert.equal(s.runDays, 10);
});

test("nothing in the snapshot is annualized or projected", () => {
  const text = JSON.stringify(buildPerformanceSnapshot(inputs()));
  assert.doesNotMatch(text, /apr|annuali[sz]ed|projected|expected/i);
  const src = readFileSync("src/performance.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /\* 365|365 \*|apr\b/i, "no APR arithmetic in the builder");
});

test("7-day KPIs come from persisted rows only and refuse a ratio with nothing offered", () => {
  const s = buildPerformanceSnapshot(inputs({ rows: [row(9), row(1), row(0)] }));
  assert.equal(s.kpis.cycles7d, 4, "the 9-day-old row is outside the window");
  assert.equal(s.kpis.reversals7d, 8);
  assert.equal(s.kpis.captureRatio7d, 0.5);
  const quiet = buildPerformanceSnapshot(inputs({ rows: [row(0, { zigzagReversals: 0, cycles: 0 })] }));
  assert.equal(quiet.kpis.captureRatio7d, null);
});

test("drawdown budget used is the loss as a share of the Layer-2 limit, floored at zero", () => {
  const s = buildPerformanceSnapshot(
    inputs({ unrealizedQuote: -12, rows: [row(0, { inventoryDrawdownQuote: -30 })] }),
  );
  assert.equal(s.kpis.drawdownBudgetUsedPct, 24);
  assert.equal(s.kpis.worstDrawdownBudgetUsedPct7d, 60);
  const up = buildPerformanceSnapshot(inputs({ unrealizedQuote: 8 }));
  assert.equal(up.kpis.drawdownBudgetUsedPct, 0);
});

test("a day without a mark breaks the equity line and withholds every Section 22 figure", () => {
  const s = buildPerformanceSnapshot(inputs({ rows: [row(2), row(1, { inventoryMtmQuote: null }), row(0)] }));
  assert.equal(s.equity.ok, false);
  assert.deepEqual(s.equity.missingDays, [day(1)]);
  assert.equal(s.equity.points[1]!.equityQuote, null, "the gap is a null point, not an interpolation");
  assert.equal(s.equity.maxDrawdown, null);
  assert.equal(s.equity.totalReturnPct, null);
  assert.equal(s.equity.sharpe.value, null);
  assert.equal(s.equity.buyAndHold.ok, false);
});

test("the window's return is measured from the day before the window, not from zero", () => {
  // 31 rows: the oldest becomes the baseline for the 30-day window.
  const rows = Array.from({ length: PERFORMANCE_DAYS + 1 }, (_, i) =>
    row(PERFORMANCE_DAYS - i, { netQuote: 1 }),
  );
  const s = buildPerformanceSnapshot(inputs({ rows }));
  assert.equal(s.equity.points.length, PERFORMANCE_DAYS);
  // Equity after k rows = k*1 - 2. Baseline (row 1) = -1; last (row 31) = 29.
  assert.equal(s.equity.totalReturnPct, ((29 - -1) / 1000) * 100);
  assert.equal(
    s.equity.n,
    PERFORMANCE_DAYS,
    "the prior day's equity is the origin, so every window day counts",
  );
  // With a baseline row that has no mark, the return is unavailable — not 0.
  const noBase = buildPerformanceSnapshot(
    inputs({ rows: [row(PERFORMANCE_DAYS, { inventoryMtmQuote: null }), ...rows.slice(1)] }),
  );
  assert.equal(noBase.equity.ok, true, "the window itself is intact");
  assert.equal(noBase.equity.totalReturnPct, null);
});

test("Sharpe and Sortino are withheld below MIN_OBS and carry the disclaimer", () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(9 - i));
  const s = buildPerformanceSnapshot(inputs({ rows }));
  assert.equal(s.equity.sharpe.value, null);
  assert.match(s.equity.sharpe.note ?? "", /insufficient data \(n=10, need 30\)/);
  assert.equal(s.equity.minObs, MIN_OBS);
  assert.match(s.equity.disclaimer, /not a forecast/);
});

test("buy-and-hold needs a recorded entry price and every day's close", () => {
  const none = buildPerformanceSnapshot(inputs({ entryPrice: null }));
  assert.equal(none.equity.buyAndHold.ok, false);
  assert.match(none.equity.buyAndHold.reason ?? "", /no recorded entry price/);
  const holey = buildPerformanceSnapshot(inputs({ rows: [row(2), row(1, { lastClose: null }), row(0)] }));
  assert.equal(holey.equity.buyAndHold.ok, false);
  assert.match(holey.equity.buyAndHold.reason ?? "", /no closing price for 1 of 3/);
  const ok = buildPerformanceSnapshot(
    inputs({ rows: [row(2, { lastClose: 100 }), row(1, { lastClose: 110 }), row(0, { lastClose: 120 })] }),
  );
  assert.equal(ok.equity.buyAndHold.ok, true);
  assert.equal(ok.equity.buyAndHold.points.length, 3);
  assert.ok((ok.equity.buyAndHold.totalReturnPct ?? 0) > 0);
});

test("the table and the fills are capped, and the chart carries the grid", () => {
  const rows = Array.from({ length: 40 }, (_, i) => row(39 - i));
  const fills = Array.from({ length: 100 }, (_, i) => ({ ts: i, side: "BUY" as const, price: 1 }));
  const s = buildPerformanceSnapshot(inputs({ rows, fills }));
  assert.equal(s.days.length, PERFORMANCE_TABLE_DAYS);
  assert.equal(s.days.at(-1)!.day, day(0));
  assert.equal(s.chart.fills.length, PERFORMANCE_FILLS);
  assert.equal(s.chart.closes.length, PERFORMANCE_DAYS);
  assert.deepEqual(s.chart.levels, [90, 95, 100, 105, 110]);
});

test("the snapshot is an enumerated shape: no config or row spread reaches the wire", () => {
  const s = buildPerformanceSnapshot(inputs()) as unknown as Record<string, unknown>;
  assert.deepEqual(Object.keys(s).sort(), [
    "capturedAtMs",
    "chart",
    "days",
    "equity",
    "generation",
    "headline",
    "kpis",
    "runDays",
    "startedAtMs",
    "symbol",
    "totalQuoteCapital",
  ]);
  const text = JSON.stringify(s);
  assert.doesNotMatch(text, /apiKey|apiSecret|token|computedAt|clientOrderId/);
  const src = readFileSync("src/performance.ts", "utf8").replace(/\/\/.*$/gm, "");
  // Object spreads only ({ ...x / , ...x): an array copy is not a wire leak.
  const spreads = [...src.matchAll(/[{,]\s*\.\.\.([A-Za-z_]\w*)/g)].map((m) => m[1]);
  assert.deepEqual(
    spreads.filter((name) => name !== "baseBuyAndHold"),
    [],
    "the only spread is the builder's own enumerated benchmark base",
  );
});

test("a re-range day with two generation rows counts once, and blocks the benchmark", () => {
  const s = buildPerformanceSnapshot(
    inputs({
      rows: [
        row(2),
        row(1, { generation: 1 }),
        row(1, { generation: 2, netQuote: 5 }),
        row(0, { generation: 2 }),
      ],
    }),
  );
  assert.equal(s.equity.points.length, 3, "one point per day");
  // Cumulative realized: day2 1, day1 5 (gen 2 wins), day0 1 → 7 total; mark -2.
  assert.equal(s.equity.points.at(-1)!.equityQuote, 7 - 2);
  assert.equal(s.days.length, 3);
  assert.equal(s.equity.buyAndHold.ok, false);
  assert.match(s.equity.buyAndHold.reason ?? "", /spans generations 1, 2/);
});

test("review finding 2: a past day the process did not see out is a gap, not a point", () => {
  const s = buildPerformanceSnapshot(
    inputs({
      rows: [
        row(2),
        row(1, { klineCoverage: 0.5, klineCount: 720, lastClose: 77 }),
        row(0, { klineCoverage: 0.1 }),
      ],
    }),
  );
  assert.equal(s.equity.points[1]!.equityQuote, null, "a crash-time mark is not an end-of-day mark");
  assert.deepEqual(s.equity.missingDays, [day(1)]);
  assert.equal(s.equity.ok, false);
  assert.equal(s.days[1]!.partial, true);
  assert.equal(s.days[2]!.partial, false, "today is in progress by nature, never 'partial'");
  assert.equal(s.chart.closes[1]!.close, null, "its close is the crash-time price, not the day's");
  // A row with no coverage recorded (REST-built, or pre-column) stands.
  const legacy = buildPerformanceSnapshot(
    inputs({ rows: [row(1, { klineCoverage: null, klineCount: null }), row(0)] }),
  );
  assert.equal(legacy.equity.ok, true);
});

test("review finding 7: the curve's level against zero includes realized PnL from before the rows", () => {
  const s = buildPerformanceSnapshot(inputs({ rows: [row(1), row(0)], realizedBeforeRowsQuote: 80 }));
  // 80 carried in, +1 +1 realized, -2 mark → 80.
  assert.equal(s.equity.points.at(-1)!.equityQuote, 80);
  // No prior row: the baseline is the carried-in realized PnL, so the
  // window's return is the window's own change and not "from zero".
  assert.equal(s.equity.totalReturnPct, ((80 - 80) / 1000) * 100);
});

test("review (22) finding 2: the web curves start from their origin when the window starts at the run", () => {
  // One day: +1 realized, -2 mark, close 90 from an entry of 100.
  const s = buildPerformanceSnapshot(
    inputs({ rows: [row(0, { lastClose: 90 })], realizedBeforeRowsQuote: 0 }),
  );
  assert.equal(s.equity.n, 1, "the origin gives one observation from a single day");
  assert.ok(Math.abs((s.equity.totalReturnPct ?? 0) - -0.1) < 1e-9, "(-1 - 0) / 1000");
  assert.ok(s.equity.buyAndHold.ok);
  // From the entry (-1 fee) to 9.99 units x 90 - 1000 = -100.9: a -9.99% move.
  assert.ok(Math.abs((s.equity.buyAndHold.totalReturnPct ?? 0) - -9.99) < 1e-9);
});
