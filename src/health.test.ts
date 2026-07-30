import { test } from "node:test";
import assert from "node:assert/strict";

import {
  outOfRangePct,
  gateRedPct,
  evaluateHealth,
  emaSlopePctPerHour,
  type HealthInputs,
} from "./health.js";

const HOUR = 3_600_000;

const cfg = {
  unhealthyOutOfRangePct: 33,
  starvationCyclesPerDay: 0.5,
  unhealthyGateRedPct: 50,
  nearHaltUnrealizedPct: 60,
  maxUnrealizedLossQuote: 30,
};

function healthy(now: number): HealthInputs {
  return {
    closes24h: Array.from({ length: 1440 }, () => 6.4),
    lowerBound: 6.1,
    upperBound: 6.66,
    cyclesLast72h: 6,
    tenureHours: 100,
    gateRedPct24h: 5,
    unrealizedPnlQuote: -1,
    nearHaltSinceMs: null,
    nowMs: now,
  };
}

test("emaSlopePctPerHour (13.3): flat market ~0, steady trend exceeds the gate threshold, short series is 0", () => {
  const flat = Array<number>(300).fill(100);
  assert.equal(emaSlopePctPerHour(flat, 200), 0);

  // Steady +2%/h drift over 5 hours of 1m closes: EMA lags but the slope over
  // the last hour must land well above a 0.8%/h gate.
  const trend = Array.from({ length: 300 }, (_, i) => 100 * (1 + (i * 0.02) / 60));
  const slope = emaSlopePctPerHour(trend, 200);
  assert.ok(slope > 0.8, `slope ${slope} must exceed the 0.8%/h gate`);

  const down = emaSlopePctPerHour(trend.slice().reverse(), 200);
  assert.ok(down < -0.8, `downtrend slope ${down} must be symmetric`);

  assert.equal(
    emaSlopePctPerHour(trend.slice(0, 100), 200),
    0,
    "shorter than emaPeriod+60: no verdict, returns 0",
  );
});

test("outOfRangePct counts closes strictly outside the bounds", () => {
  assert.equal(outOfRangePct([1, 2, 3, 4], 2, 3), 50);
  assert.equal(outOfRangePct([2, 3], 2, 3), 0, "bounds inclusive");
  assert.equal(outOfRangePct([], 2, 3), 0);
});

test("gateRedPct integrates red time from transitions, seeding from before the window", () => {
  const w0 = 0;
  const now = 24 * HOUR;
  // red from before the window until hour 6, then green.
  assert.equal(
    gateRedPct(
      [
        { ts: -HOUR, red: true },
        { ts: 6 * HOUR, red: false },
      ],
      w0,
      now,
    ),
    25,
  );
  // no transitions -> unknown initial state counts green.
  assert.equal(gateRedPct([], w0, now), 0);
  // red for the last 6h, still red now.
  assert.equal(gateRedPct([{ ts: 18 * HOUR, red: true }], w0, now), 25);
  // rapid flapping: 1h red pulses at 0-1h and 2-3h.
  assert.equal(
    gateRedPct(
      [
        { ts: 0, red: true },
        { ts: HOUR, red: false },
        { ts: 2 * HOUR, red: true },
        { ts: 3 * HOUR, red: false },
      ],
      w0,
      now,
    ),
    (2 / 24) * 100,
  );
});

test("healthy pair: no reasons, not near halt", () => {
  const v = evaluateHealth(healthy(1000 * HOUR), cfg);
  assert.deepEqual(v, { unhealthy: false, reasons: [], nearHaltNow: false });
});

test("H1 fires above 33% out of range", () => {
  const now = 1000 * HOUR;
  const closes = [...Array.from({ length: 60 }, () => 6.7), ...Array.from({ length: 100 }, () => 6.4)];
  const v = evaluateHealth({ ...healthy(now), closes24h: closes }, cfg);
  assert.equal(v.unhealthy, true);
  assert.match(v.reasons[0]!, /^H1 out of range 38%/);
});

test("H2 starvation respects the 72h tenure protection", () => {
  const now = 1000 * HOUR;
  const starved = { ...healthy(now), cyclesLast72h: 1 }; // 0.33/day < 0.5
  assert.match(evaluateHealth(starved, cfg).reasons[0]!, /^H2 starvation: 0\.33/);
  const fresh = { ...starved, tenureHours: 24 };
  assert.equal(evaluateHealth(fresh, cfg).unhealthy, false, "fresh deployments are not judged");
});

test("H3 fires above 50% gate red", () => {
  const v = evaluateHealth({ ...healthy(1000 * HOUR), gateRedPct24h: 61 }, cfg);
  assert.match(v.reasons[0]!, /^H3 gate red 61%/);
});

test("H4 requires the near-halt loss to be sustained 12h, not just touched", () => {
  const now = 1000 * HOUR;
  // -18 = exactly 60% of the -30 halt.
  const touching = { ...healthy(now), unrealizedPnlQuote: -18, nearHaltSinceMs: now - 1 * HOUR };
  const t = evaluateHealth(touching, cfg);
  assert.equal(t.unhealthy, false, "1h at the line is not sustained");
  assert.equal(t.nearHaltNow, true, "caller keeps the first-seen marker alive");

  const sustained = { ...touching, nearHaltSinceMs: now - 13 * HOUR };
  const s = evaluateHealth(sustained, cfg);
  assert.match(s.reasons[0]!, /^H4 near-halt/);

  // marker present but loss recovered -> healthy, and caller should clear it.
  const recovered = { ...healthy(now), unrealizedPnlQuote: -5, nearHaltSinceMs: now - 20 * HOUR };
  const r = evaluateHealth(recovered, cfg);
  assert.equal(r.unhealthy, false);
  assert.equal(r.nearHaltNow, false);
});

test("multiple rules can fire together, each with its own line", () => {
  const now = 1000 * HOUR;
  const v = evaluateHealth(
    {
      ...healthy(now),
      closes24h: Array.from({ length: 100 }, () => 7.0),
      cyclesLast72h: 0,
      gateRedPct24h: 90,
    },
    cfg,
  );
  assert.equal(v.reasons.length, 3);
  assert.deepEqual(
    v.reasons.map((r) => r.slice(0, 2)),
    ["H1", "H2", "H3"],
  );
});
