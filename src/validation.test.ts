import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DISCLAIMER,
  MIN_OBS,
  buildEquityCurve,
  buyAndHoldCurve,
  dailyReturns,
  decayPct,
  maxDrawdown,
  riskAdjusted,
  sharpe,
  sortino,
  splitFolds,
  stabilityVerdict,
  type DayEquityInput,
  type EquityPoint,
} from "./validation.js";

function day(n: number): string {
  return new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
}

function points(equities: number[]): EquityPoint[] {
  return equities.map((e, i) => ({ day: day(i), equityQuote: e }));
}

function days(rows: { net: number; mtm: number | null }[]): DayEquityInput[] {
  return rows.map((r, i) => ({ day: day(i), netQuote: r.net, inventoryMtmQuote: r.mtm }));
}

// ---- 22.0: equity, not realized PnL ----------------------------------------

test("equity curve is cumulative realized PnL plus the day's unrealized mark", () => {
  const curve = buildEquityCurve(
    days([
      { net: 10, mtm: -100 },
      { net: 10, mtm: -250 },
      { net: 10, mtm: 0 },
    ]),
  );
  assert.equal(curve.ok, true);
  assert.ok(curve.ok);
  assert.deepEqual(
    curve.points.map((p) => p.equityQuote),
    [-90, -230, 30],
  );
});

test("the realized-PnL-only series would have hidden the whole drawdown", () => {
  // Same days as above. Realized alone is monotonically +10/day: no drawdown
  // at all, which is exactly the fiction 22.0 exists to prevent.
  const rows = days([
    { net: 10, mtm: -100 },
    { net: 10, mtm: -250 },
    { net: 10, mtm: 0 },
  ]);
  const realizedOnly = maxDrawdown(points(rows.map((_, i) => (i + 1) * 10)), 1000);
  assert.equal(realizedOnly.quote, 0);

  const curve = buildEquityCurve(rows);
  assert.ok(curve.ok);
  const honest = maxDrawdown(curve.points, 1000);
  assert.equal(honest.quote, 140); // -90 -> -230
  assert.equal(honest.troughDay, day(1));
});

test("a day with no mark refuses the window and names the days", () => {
  const curve = buildEquityCurve(
    days([
      { net: 5, mtm: -10 },
      { net: 5, mtm: null },
      { net: 5, mtm: -10 },
    ]),
  );
  assert.equal(curve.ok, false);
  assert.ok(!curve.ok);
  assert.deepEqual(curve.missingDays, [day(1)]);
  assert.match(curve.reason, /1 of 3/);
});

test("days are ordered by date before accumulating", () => {
  const out = buildEquityCurve([
    { day: day(2), netQuote: 3, inventoryMtmQuote: 0 },
    { day: day(0), netQuote: 1, inventoryMtmQuote: 0 },
    { day: day(1), netQuote: 2, inventoryMtmQuote: 0 },
  ]);
  assert.ok(out.ok);
  assert.deepEqual(
    out.points.map((p) => p.equityQuote),
    [1, 3, 6],
  );
});

// ---- returns and drawdown --------------------------------------------------

test("returns are a fraction of total capital, not of deployed capital", () => {
  const r = dailyReturns(points([0, 10, 20]), 1000);
  assert.deepEqual(r, [0.01, 0.01]);
});

test("drawdown reports peak, trough, and days to recovery", () => {
  const d = maxDrawdown(points([100, 80, 60, 90, 100, 120]), 1000);
  assert.equal(d.quote, 40);
  assert.equal(d.pct, 4);
  assert.equal(d.peakDay, day(0));
  assert.equal(d.troughDay, day(2));
  assert.equal(d.daysToRecovery, 2); // index 2 -> index 4 regains 100
});

test("a drawdown that never recovers reports null, not a number", () => {
  const d = maxDrawdown(points([100, 50, 60, 70]), 1000);
  assert.equal(d.quote, 50);
  assert.equal(d.daysToRecovery, null);
});

test("a monotonically rising curve has no drawdown", () => {
  assert.equal(maxDrawdown(points([1, 2, 3]), 100).quote, 0);
});

// ---- 22.5: sample-size honesty ---------------------------------------------

test("Sharpe and Sortino refuse to print below MIN_OBS", () => {
  const short = Array.from({ length: MIN_OBS - 1 }, (_, i) => (i % 2 === 0 ? 0.01 : -0.005));
  const s = sharpe(short);
  assert.equal(s.value, null);
  assert.equal(s.note, `insufficient data (n=${MIN_OBS - 1}, need ${MIN_OBS})`);
  assert.equal(sortino(short).value, null);
});

test("MIN_OBS is the boundary, not one past it", () => {
  const ok = Array.from({ length: MIN_OBS }, (_, i) => (i % 2 === 0 ? 0.01 : -0.005));
  assert.notEqual(sharpe(ok).value, null);
});

test("no losing day yields null Sortino, never Infinity", () => {
  const allUp = Array.from({ length: MIN_OBS }, () => 0.01);
  const so = sortino(allUp);
  assert.equal(so.value, null);
  assert.match(so.note ?? "", /no downside observed in 30/);
  // ...and Sharpe is also unavailable here, because a constant series has no
  // variation to divide by. Floating point does NOT give exactly 0 for the
  // stdev of 30 identical terms — without the noise guard this printed a
  // Sharpe of 5.4e16.
  const sh = sharpe(allUp);
  assert.equal(sh.value, null);
  assert.match(sh.note ?? "", /no variation in 30/);
});

test("Sortino divides downside deviation by ALL observations, not just losers", () => {
  // 30 days: 29 at +1%, one at -1%. Dividing by the count of losers (1) gives
  // a downside deviation of 0.01; the standard definition divides by n, giving
  // 0.01/sqrt(30) — a SMALLER denominator and therefore a LARGER ratio.
  const rs = [...Array.from({ length: MIN_OBS - 1 }, () => 0.01), -0.01];
  const m = rs.reduce((s, x) => s + x, 0) / rs.length;
  const expectedDownside = Math.sqrt(0.01 ** 2 / MIN_OBS);
  const expected = (m / expectedDownside) * Math.sqrt(365);
  const got = sortino(rs).value;
  assert.ok(got !== null);
  assert.ok(Math.abs(got - expected) < 1e-9, `${got} vs ${expected}`);
  // Prove we are not printing the count-of-losers variant, which divides by 1
  // here and lands a factor of sqrt(30) lower.
  const countOfLosersVariant = (m / 0.01) * Math.sqrt(365);
  assert.ok(got > countOfLosersVariant * 5, `${got} vs ${countOfLosersVariant}`);
});

test("Sharpe annualizes by sqrt(365), not sqrt(252)", () => {
  const rs = Array.from({ length: MIN_OBS }, (_, i) => (i % 3 === 0 ? 0.02 : -0.005));
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((s, x) => s + (x - mean) ** 2, 0) / (rs.length - 1));
  const got = sharpe(rs).value;
  assert.ok(got !== null);
  assert.ok(Math.abs(got - (mean / sd) * Math.sqrt(365)) < 1e-9);
});

test("the disclaimer names the optimistic-fill and no-commission caveats", () => {
  assert.match(DISCLAIMER, /optimistic/);
  assert.match(DISCLAIMER, /no commission/);
  assert.match(DISCLAIMER, /not a forecast/);
});

test("riskAdjusted reports n as the number of RETURNS, one fewer than points", () => {
  const ra = riskAdjusted(points(Array.from({ length: MIN_OBS + 1 }, (_, i) => i)), 1000);
  assert.equal(ra.n, MIN_OBS);
  assert.equal(ra.totalReturnPct, (MIN_OBS / 1000) * 100);
});

// ---- 22.3: buy-and-hold ----------------------------------------------------

test("buy-and-hold deploys the whole allocation at the entry price, one fee", () => {
  const bh = buyAndHoldCurve({
    entryPrice: 100,
    closes: [
      { day: day(0), close: 100 },
      { day: day(1), close: 110 },
    ],
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(bh.ok);
  // 999 quote buys 9.99 units; at 100 that is 999 (the fee is the -1).
  assert.ok(Math.abs(bh.points[0]!.equityQuote - -1) < 1e-9);
  assert.ok(Math.abs(bh.points[1]!.equityQuote - 98.9) < 1e-9);
});

test("a missing entry price is not computable — never guessed, never zero", () => {
  const bh = buyAndHoldCurve({
    entryPrice: null,
    closes: [{ day: day(0), close: 100 }],
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.equal(bh.ok, false);
  assert.ok(!bh.ok);
  assert.match(bh.reason, /not computable/);
});

test("a non-positive entry price is refused the same way", () => {
  const bh = buyAndHoldCurve({
    entryPrice: 0,
    closes: [{ day: day(0), close: 100 }],
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.equal(bh.ok, false);
});

// ---- 22.4: walk-forward ----------------------------------------------------

test("folds are contiguous, cover every day, and split in half", () => {
  const folds = splitFolds(11, 4);
  assert.equal(folds.length, 4);
  assert.equal(folds[0]!.start, 0);
  assert.equal(folds.at(-1)!.end, 11);
  for (let i = 1; i < folds.length; i++) assert.equal(folds[i]!.start, folds[i - 1]!.end);
  for (const f of folds) {
    assert.ok(f.isEnd > f.start, "in-sample half is non-empty");
    assert.ok(f.isEnd < f.end, "out-of-sample half is non-empty");
  }
});

test("too few days for the requested folds yields no folds at all", () => {
  assert.deepEqual(splitFolds(7, 4), []);
  assert.deepEqual(splitFolds(100, 0), []);
});

test("a winner that changes every fold is called noise, in words", () => {
  assert.match(stabilityVerdict(["a", "b", "c", "d"]), /fitting noise/);
  assert.match(stabilityVerdict(["a", "a", "a"]), /stable/);
  assert.match(stabilityVerdict(["a", "a", "b", "c"]), /unstable/);
  assert.match(stabilityVerdict([]), /nothing to conclude/);
});

test("decay is relative to the in-sample magnitude and null when undefined", () => {
  assert.equal(decayPct(2, 1), -50);
  assert.equal(decayPct(-2, -1), 50);
  assert.equal(decayPct(0, 1), null);
});

test("review (22) finding 2: with a known origin the first day's own move counts", () => {
  // Day 1 nets +50 with a flat book, then nothing. From a known origin of 0
  // that is a +5% return on 1000; from the first point alone it is 0%.
  const pts = points([50, 50, 50, 50]);
  assert.equal(riskAdjusted(pts, 1000).totalReturnPct, 0);
  const withOrigin = riskAdjusted(pts, 1000, 0, 0);
  assert.equal(withOrigin.totalReturnPct, 5);
  assert.equal(withOrigin.n, 4, "the origin adds one observation");
  // A drawdown from the origin is seen too.
  const dd = riskAdjusted(points([-30, -10, 0]), 1000, 0, 0).drawdown;
  assert.equal(dd.quote, 30);
  assert.equal(dd.peakDay, "window start");
});

test("the entry fee is a fraction of the allocation, as config.feePctPerSide is", () => {
  // Ultrareview 2026-09-15: /100 credited a $0.0075 fee on $1000 at 0.00075.
  const bh = buyAndHoldCurve({
    entryPrice: 100,
    closes: [{ day: day(0), close: 100 }],
    totalQuoteCapital: 1000,
    feePctPerSide: 0.00075,
  });
  assert.ok(bh.ok);
  assert.ok(Math.abs(bh.originEquityQuote - -0.75) < 1e-9, `${bh.originEquityQuote}`);
});

test("review (22) finding 2: the benchmark exposes its entry so the fee and day one count", () => {
  const bh = buyAndHoldCurve({
    entryPrice: 100,
    closes: [{ day: day(0), close: 90 }],
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(bh.ok);
  assert.ok(Math.abs(bh.originEquityQuote - -1) < 1e-9, "at entry the equity is exactly minus the fee");
  assert.equal(riskAdjusted(bh.points, 1000).totalReturnPct, 0, "first-point baseline hides the 10% drop");
  const fromEntry = riskAdjusted(bh.points, 1000, 0, bh.originEquityQuote).totalReturnPct;
  assert.ok(Math.abs(fromEntry - -9.99) < 1e-9, `${fromEntry}`);
});
