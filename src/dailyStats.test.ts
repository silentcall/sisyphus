import { test } from "node:test";
import assert from "node:assert/strict";

import { computeDailyStats, type DayKline, type DayFill } from "./dailyStats.js";
import { zigzagReversals } from "./scanner.js";

const H = 3_600_000;
const D = Date.UTC(2026, 6, 18);

/** 24 hourly klines: 100 (h0-5), 103 (h6-11), 100 (h12-17), 110 (h18-23);
 *  h2 dips to a low of 99 while inventory is held. */
function dayKlines(): DayKline[] {
  const closes = [
    ...Array<number>(6).fill(100),
    ...Array<number>(6).fill(103),
    ...Array<number>(6).fill(100),
    ...Array<number>(6).fill(110),
  ];
  return closes.map((c, h) => ({
    openTime: D + h * H,
    high: c,
    low: h === 2 ? 99 : c,
    close: c,
  }));
}

const FILLS: DayFill[] = [
  { ts: D + 1 * H, side: "BUY", qtyBase: 1, quote: 100, createdAt: D + 0.5 * H },
  { ts: D + 13 * H, side: "SELL", qtyBase: 1, quote: 103 },
];

test("computeDailyStats: full synthetic day, every metric", () => {
  const stats = computeDailyStats({
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [
      { closedAt: D + 13 * H, pnlQuote: 2.9, feeQuote: 0.1, buyCreatedAt: D + 0.5 * H },
      { closedAt: D + 20 * H, pnlQuote: 1.0, feeQuote: 0, buyCreatedAt: null },
      { closedAt: D - 1 * H, pnlQuote: 9.9, feeQuote: 0, buyCreatedAt: null }, // previous day: excluded
    ],
    fills: FILLS,
    gateTransitions: [
      { ts: D - 1 * H, red: false },
      { ts: D, red: true },
      { ts: D + 6 * H, red: false },
    ],
    klines: dayKlines(),
    stepFraction: 0.02,
    lowerBound: 95,
    upperBound: 105,
    totalQuoteCapital: 1000,
  });

  assert.equal(stats.cycles, 2);
  assert.ok(Math.abs(stats.grossQuote - 4.0) < 1e-9);
  assert.ok(Math.abs(stats.feeQuote - 0.1) < 1e-9);
  assert.ok(Math.abs(stats.netQuote - 3.9) < 1e-9);
  assert.equal(stats.medianCycleMin, 750, "13h close minus 0.5h buy creation");
  assert.equal(stats.medianFillLatencyMin, 30, "buy rested 30 minutes before filling");
  assert.ok(Math.abs(stats.gateRedPct - 25) < 1e-9, "red for 6 of 24 hours");
  assert.equal(stats.outOfRangePct, 25, "the 110 closes sit above upperBound");
  assert.equal(stats.inventoryPctTW, 5, "100 cost held 12 of 24 klines on 1000 capital");
  assert.equal(stats.inventoryDrawdownQuote, -1, "h2 low of 99 against cost 100");

  const z = zigzagReversals(
    dayKlines().map((k) => k.close),
    0.02,
  );
  assert.ok(z > 0, "the synthetic day oscillates: reversals must be offered");
  assert.equal(stats.zigzagReversals, z, "Z computed on the day's closes at OUR step");
  assert.equal(stats.captureRatio, 2 / z);
});

test("computeDailyStats: dead-quiet day -> zero reversals, null capture, not 0/0 = NaN", () => {
  const flat: DayKline[] = Array.from({ length: 10 }, (_, h) => ({
    openTime: D + h * H,
    high: 100,
    low: 100,
    close: 100,
  }));
  const stats = computeDailyStats({
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [],
    fills: [],
    gateTransitions: [],
    klines: flat,
    stepFraction: 0.02,
    lowerBound: 95,
    upperBound: 105,
    totalQuoteCapital: 1000,
  });
  assert.equal(stats.zigzagReversals, 0);
  assert.equal(stats.captureRatio, null, "no reversals offered: capture is undefined, not zero");
  assert.equal(stats.cycles, 0);
  assert.equal(stats.inventoryPctTW, 0);
  assert.equal(stats.inventoryDrawdownQuote, 0);
});

test("computeDailyStats: overnight inventory carried into the day counts from kline 0", () => {
  const yesterdayBuy: DayFill[] = [{ ts: D - 5 * H, side: "BUY", qtyBase: 2, quote: 200 }];
  const flat: DayKline[] = Array.from({ length: 4 }, (_, h) => ({
    openTime: D + h * H,
    high: 100,
    low: 98,
    close: 100,
  }));
  const stats = computeDailyStats({
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [],
    fills: yesterdayBuy,
    gateTransitions: [],
    klines: flat,
    stepFraction: 0.02,
    lowerBound: 95,
    upperBound: 105,
    totalQuoteCapital: 1000,
  });
  assert.equal(stats.inventoryPctTW, 20, "200 cost held through all 4 klines on 1000 capital");
  assert.equal(stats.inventoryDrawdownQuote, 2 * 98 - 200, "marked against the day's low");
});

test("end-of-day mark is the inventory held at the close, marked at that close", () => {
  const klines = dayKlines();
  // Buy 1 base at 100 early; still held at day end, when the close is 110.
  const fills: DayFill[] = [{ ts: D + H, side: "BUY", qtyBase: 1, quote: 100, createdAt: D }];
  const s = computeDailyStats({
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [],
    fills,
    gateTransitions: [],
    klines,
    stepFraction: 0.01,
    lowerBound: 90,
    upperBound: 120,
    totalQuoteCapital: 1000,
  });
  assert.equal(s.inventoryMtmQuote, 10); // 1 x 110 - 100
  // The intraday drawdown metric is a DIFFERENT reading: worst mark, not last.
  assert.equal(s.inventoryDrawdownQuote, -1); // the h2 low of 99
});

test("a flat book at the close marks at zero, but no klines marks as null", () => {
  const base = {
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [],
    gateTransitions: [],
    stepFraction: 0.01,
    lowerBound: 90,
    upperBound: 120,
    totalQuoteCapital: 1000,
  };
  const roundTrip: DayFill[] = [
    { ts: D + H, side: "BUY", qtyBase: 1, quote: 100, createdAt: D },
    { ts: D + 2 * H, side: "SELL", qtyBase: 1, quote: 103 },
  ];
  assert.equal(computeDailyStats({ ...base, fills: roundTrip, klines: dayKlines() }).inventoryMtmQuote, 0);

  // No klines means no mark price. That is "cannot compute", and it must NOT
  // be reported as a flat zero (22.1).
  assert.equal(computeDailyStats({ ...base, fills: roundTrip, klines: [] }).inventoryMtmQuote, null);
});

test("inventory bought after the last kline still counts against the day's close", () => {
  const klines = dayKlines();
  const late: DayFill[] = [{ ts: D + 23.5 * H, side: "BUY", qtyBase: 2, quote: 220, createdAt: D + 23 * H }];
  const s = computeDailyStats({
    dayStartMs: D,
    dayEndMs: D + 24 * H,
    cycles: [],
    fills: late,
    gateTransitions: [],
    klines,
    stepFraction: 0.01,
    lowerBound: 90,
    upperBound: 120,
    totalQuoteCapital: 1000,
  });
  assert.equal(s.inventoryMtmQuote, 0); // 2 x 110 - 220
});
