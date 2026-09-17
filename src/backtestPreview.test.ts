import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BACKTEST_DEFAULT_DAYS,
  BACKTEST_MAX_DAYS,
  parseBacktestRequest,
  summarizeBacktestRun,
} from "./backtestPreview.js";
import type { BacktestRun } from "./backtest.js";

test("24.2: a backtest request takes only grid fields and a bounded window", () => {
  const ok = parseBacktestRequest({ lowerBound: 1, upperBound: 2, numGrids: 8 });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.overrides, { lowerBound: 1, upperBound: 2, numGrids: 8 });
    assert.equal(ok.days, BACKTEST_DEFAULT_DAYS);
  }
  const bad = parseBacktestRequest({ symbol: "ETHUSDT", lowerBound: "1", days: BACKTEST_MAX_DAYS + 1 });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => /symbol cannot be backtested/.test(e)), "symbol is fixed");
    assert.ok(bad.errors.some((e) => /lowerBound must be a number/.test(e)));
    assert.ok(bad.errors.some((e) => /days must be/.test(e)));
  }
  assert.equal(parseBacktestRequest({ useTestnet: false }).ok, false, "the market is never switched");
  assert.equal(parseBacktestRequest({ days: 2.5 }).ok, false);
});

test("24.2: the summary sums fees, takes the worst drawdown, and averages time out of range", () => {
  const day = (fee: number, dd: number, oor: number, gate: number) => ({
    day: "2026-09-01",
    generation: 1,
    stats: { feeQuote: fee, inventoryDrawdownQuote: dd, outOfRangePct: oor, gateRedPct: gate },
  });
  const run = {
    label: "web-preview",
    symbol: "BTCUSDT",
    config: {},
    rows: [day(0.1, -2, 0, 10), day(0.2, -5, 50, 30)],
    cycles: 9,
    netQuote: 1.25,
    halted: true,
    haltReason: "daily loss",
  } as unknown as BacktestRun;
  const s = summarizeBacktestRun(run);
  assert.equal(s.days, 2);
  assert.equal(s.cycles, 9);
  assert.ok(Math.abs(s.feeQuote - 0.3) < 1e-12);
  assert.equal(s.worstDrawdownQuote, -5);
  assert.equal(s.outOfRangePct, 25);
  assert.equal(s.gateRedPct, 20);
  assert.equal(s.halted, true);
  assert.deepEqual(Object.keys(s).sort(), [
    "cycles",
    "days",
    "feeQuote",
    "gateRedPct",
    "haltReason",
    "halted",
    "netQuote",
    "outOfRangePct",
    "worstDrawdownQuote",
  ]);
  assert.equal(summarizeBacktestRun({ ...run, rows: [] }).worstDrawdownQuote, 0);
});
