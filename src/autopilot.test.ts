import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateRotationRules,
  evaluateRerangeRules,
  stageBEventCount,
  firstScanDelayMs,
  AutopilotScheduler,
  type RuleInputs,
  type RerangeInputs,
  type RerangeConfig,
  type RuleConfig,
  type ScanOutcome,
  type AutopilotRotationRequest,
} from "./autopilot.js";
import { unhealthyStreakMs } from "./scan.js";
import type { DerivedRange } from "./scanner.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const CFG: RuleConfig = {
  unhealthyPersistHours: 24,
  minScoreImprovement: 2.0,
  dwellDays: 5,
  maxRotationsPer30d: 2,
  maxRotateInventoryQuote: 5,
};

const PASSING: RuleInputs = {
  unhealthy: true,
  streakMs: 30 * HOUR,
  bestSymbol: "SOLUSDT",
  bestScore: 40,
  incumbentScore: 3,
  lastRotationAtMs: null,
  rotations30d: 0,
  inventoryCostQuote: 0,
  haltedNow: false,
  pendingPairCount: 0,
  nowMs: Date.parse("2026-07-18T00:00:00Z"),
};

function failing(rules: ReturnType<typeof evaluateRotationRules>): string[] {
  return rules.filter((r) => !r.ok).map((r) => r.name);
}

test("R1-R6 all pass on a persistent dead incumbent with a clear candidate", () => {
  assert.deepEqual(failing(evaluateRotationRules(PASSING, CFG)), []);
});

test("R2 floors a dead incumbent at 1.0 rev/day — never rotate merely away from nothing", () => {
  const dead = { ...PASSING, incumbentScore: 0 };
  assert.deepEqual(failing(evaluateRotationRules({ ...dead, bestScore: 1.9 }, CFG)), ["R2 improvement"]);
  assert.deepEqual(failing(evaluateRotationRules({ ...dead, bestScore: 2.0 }, CFG)), []);
});

test("anti-churn: 18h-unhealthy / 6h-healthy flapping NEVER satisfies R1, over 30 simulated days", () => {
  // Scans every 6h like Stage B; health flaps in 24h cycles: three scans per
  // cycle see unhealthy, the fourth sees healthy and resets the streak, so the
  // observed streak peaks at 12h — always under unhealthyPersistHours (24).
  // R1 is defined over persisted scans (spec 11.6 "evaluated on persisted
  // state"), so the flap must be one the 6h sampler can observe: a healthy
  // window shorter than the scan interval can alias into a continuous streak.
  const scans: { ts: number; symbol: string; unhealthy: boolean }[] = [];
  const t0 = Date.parse("2026-06-01T00:00:00Z");
  for (let ts = t0; ts <= t0 + 30 * DAY; ts += 6 * HOUR) {
    scans.push({ ts, symbol: "LINKUSDT", unhealthy: (ts - t0) % (24 * HOUR) < 18 * HOUR });
  }
  for (let i = 4; i < scans.length; i++) {
    const now = scans[i]!.ts;
    const streakMs = unhealthyStreakMs(scans.slice(0, i + 1), "LINKUSDT", now, 9 * HOUR);
    const rules = evaluateRotationRules(
      { ...PASSING, unhealthy: scans[i]!.unhealthy, streakMs, nowMs: now },
      CFG,
    );
    assert.equal(rules[0]!.ok, false, `R1 must fail at scan ${i} (streak ${streakMs / HOUR}h)`);
  }
});

test("R3 dwell and R4 budget block with clock control", () => {
  const now = PASSING.nowMs;
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, lastRotationAtMs: now - 4.9 * DAY }, CFG)), [
    "R3 dwell",
  ]);
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, lastRotationAtMs: now - 5 * DAY }, CFG)), []);
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, rotations30d: 2 }, CFG)), ["R4 budget"]);
});

test("R5 inventory and R6 halt/pending block", () => {
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, inventoryCostQuote: 5.01 }, CFG)), [
    "R5 inventory",
  ]);
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, haltedNow: true }, CFG)), ["R6 sane state"]);
  assert.deepEqual(failing(evaluateRotationRules({ ...PASSING, pendingPairCount: 1 }, CFG)), [
    "R6 sane state",
  ]);
});

// ---------------------------------------------------------------------------
// 13.3 RERANGE checklist
// ---------------------------------------------------------------------------

const RR_CFG: RerangeConfig = {
  unhealthyOutOfRangePct: 33,
  emaSlopeMaxPct: 0.8,
  rerangeDwellHours: 48,
  maxRerangesPer30d: 4,
  rerangeMaxUnrealizedPct: 40,
  maxUnrealizedLossQuote: 30,
};

const RR_PASSING: RerangeInputs = {
  outOfRangePct24h: 60,
  trendSlopePctPerHour: 0.2,
  lastRerangeAtMs: null,
  reranges30d: 0,
  inventoryCostQuote: 0,
  inventoryBase: 0,
  targetUpperBound: 9,
  unrealizedPnlQuote: 0,
  haltedNow: false,
  pendingPairCount: 0,
  nowMs: Date.parse("2026-07-19T00:00:00Z"),
};

function rrFailing(rules: ReturnType<typeof evaluateRerangeRules>): string[] {
  return rules.filter((r) => !r.ok).map((r) => r.name);
}

test("RERANGE: all rules pass on a drifted range in a calm market", () => {
  assert.deepEqual(rrFailing(evaluateRerangeRules(RR_PASSING, RR_CFG)), []);
});

test("RERANGE: each rule blocks independently", () => {
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, outOfRangePct24h: 20 }, RR_CFG)), [
    "RR1 out-of-range",
  ]);
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, trendSlopePctPerHour: 1.5 }, RR_CFG)), [
    "RR2 trend green",
  ]);
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, trendSlopePctPerHour: -1.5 }, RR_CFG)),
    ["RR2 trend green"],
    "downtrends block too",
  );
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, lastRerangeAtMs: RR_PASSING.nowMs - 47 * HOUR }, RR_CFG)),
    ["RR3 dwell"],
  );
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, lastRerangeAtMs: RR_PASSING.nowMs - 48 * HOUR }, RR_CFG)),
    [],
  );
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, reranges30d: 4 }, RR_CFG)), [
    "RR4 budget",
  ]);
  // Holding inventory is fine as long as the new range can sell it: 100 quote
  // over 12 base is a cost of 8.33, under the 9 top.
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, inventoryCostQuote: 100, inventoryBase: 12 }, RR_CFG)),
    [],
  );
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, haltedNow: true }, RR_CFG)), [
    "RR6 not near halt",
  ]);
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, pendingPairCount: 1 }, RR_CFG)), [
    "RR6 not near halt",
  ]);
});

test("RR5: re-ranging is allowed while holding inventory the new range can still sell", () => {
  // The rule this replaced borrowed R5's flat maxRotateInventoryQuote (5).
  // Rotating strands inventory in an abandoned asset, so a tight cap is right
  // there; re-ranging KEEPS the asset, and re-centring is how held inventory
  // becomes sellable again. With quotePerOrder 50 the old cap meant a single
  // unsold buy blocked every re-range permanently.
  const held = { inventoryCostQuote: 400, inventoryBase: 50 }; // avg cost 8.00

  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, ...held, targetUpperBound: 8.5 }, RR_CFG)),
    [],
    "a range topping out above cost can exit the position",
  );
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, ...held, targetUpperBound: 8.0 }, RR_CFG)),
    [],
    "exactly at cost is still exitable",
  );
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, ...held, targetUpperBound: 7.99 }, RR_CFG)),
    ["RR5 inventory exitable"],
    "below cost the new grid could never sell what is held — that is locking it in",
  );

  // Flat: any range is exitable, including one that could not sell anything.
  assert.deepEqual(
    rrFailing(
      evaluateRerangeRules(
        { ...RR_PASSING, inventoryCostQuote: 0, inventoryBase: 0, targetUpperBound: 0.01 },
        RR_CFG,
      ),
    ),
    [],
  );

  // The real stranded run: 40.95 LINK at 8.5420, re-ranging around spot 8.13
  // would top out near 8.45. RR5 correctly refuses — no rule change rescues
  // that position, and pretending otherwise would just lock the loss in.
  const stranded = rrFailing(
    evaluateRerangeRules(
      { ...RR_PASSING, inventoryCostQuote: 349.79, inventoryBase: 40.95, targetUpperBound: 8.45 },
      RR_CFG,
    ),
  );
  assert.ok(stranded.includes("RR5 inventory exitable"), stranded.join("|"));
});

test("RERANGE: near-halt unrealized loss blocks — a drifted range with heavy inventory is a trend symptom", () => {
  // 40% of maxUnrealizedLossQuote 30 = -12. At or beyond blocks; above passes.
  assert.deepEqual(rrFailing(evaluateRerangeRules({ ...RR_PASSING, unrealizedPnlQuote: -12 }, RR_CFG)), [
    "RR6 not near halt",
  ]);
  assert.deepEqual(
    rrFailing(evaluateRerangeRules({ ...RR_PASSING, unrealizedPnlQuote: -11.99 }, RR_CFG)),
    [],
  );
  const blocked = evaluateRerangeRules({ ...RR_PASSING, unrealizedPnlQuote: -20 }, RR_CFG);
  assert.ok(blocked.find((r) => r.name === "RR6 not near halt")!.detail.includes("TREND symptom"));
});

test("stageBEventCount (issue #4): manual events never consume a Stage B budget", () => {
  const now = Date.parse("2026-07-19T00:00:00Z");
  const events = [
    { ts: now - 1000, message: "[stage_b] rotated AVAXUSDT -> SOLUSDT [72, 79] (scan ...)" },
    { ts: now - 2000, message: "[manual] rotated SOLUSDT -> LINKUSDT [8, 9] (scan ...)" },
    { ts: now - 3000, message: "rotated ETHUSDT -> AVAXUSDT [6, 7] (scan ...)" }, // legacy untagged = manual
    { ts: now - 40 * DAY, message: "[stage_b] rotated X -> Y [1, 2] (scan ...)" }, // outside window
  ];
  assert.equal(stageBEventCount(events, now - 30 * DAY), 1);
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

const RANGE: DerivedRange = { lowerBound: 100, upperBound: 140, stepPctAtTop: 1.2 } as DerivedRange;

function outcome(over: Partial<ScanOutcome> & { inputs?: Partial<RuleInputs> }): ScanOutcome {
  const { inputs: inputsOver, ...rest } = over;
  const inputs = { ...PASSING, ...inputsOver };
  return {
    ts: inputs.nowMs,
    rules: evaluateRotationRules(inputs, CFG),
    best: { symbol: "SOLUSDT", score: 40, range: RANGE },
    unhealthy: inputs.unhealthy,
    streakMs: inputs.streakMs,
    rerange: null,
    ...rest,
  };
}

function scheduler(
  nextOutcome: () => ScanOutcome | Promise<ScanOutcome>,
  nowFn: () => number,
  refuse: (req: AutopilotRotationRequest) => string | null = () => null,
) {
  const rotations: AutopilotRotationRequest[] = [];
  const alerts: string[] = [];
  const events: string[] = [];
  const meta = new Map<string, string>();
  const s = new AutopilotScheduler({
    config: { symbol: "LINKUSDT", scanIntervalHours: 6, escalateAfterHours: 72, ...CFG },
    lastScanTs: () => null,
    scan: async () => nextOutcome(),
    requestRotation: (req) => {
      rotations.push(req);
      return refuse(req);
    },
    alert: (t) => alerts.push(t),
    onEvent: (kind, m) => events.push(`${kind}: ${m}`),
    getMeta: (k) => meta.get(k),
    setMeta: (k, v) => void meta.set(k, v),
    nowFn,
  });
  return { s, rotations, alerts, events };
}

test("scheduler: all rules pass -> one rotation request with the scan's range and snapshot", async () => {
  const { s, rotations, events } = scheduler(
    () => outcome({}),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.deepEqual(rotations, [
    { kind: "rotate", toSymbol: "SOLUSDT", lowerBound: 100, upperBound: 140, scanTs: PASSING.nowMs },
  ]);
  assert.ok(
    events.some((e) => e.includes("ROTATE to SOLUSDT")),
    events.join("|"),
  );
});

test("scheduler: every stay is logged with its snapshot id and blockers", async () => {
  const { s, rotations, events } = scheduler(
    () => outcome({ inputs: { unhealthy: false, streakMs: 0 } }),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.equal(rotations.length, 0);
  const stay = events.find((e) => e.includes("stay on LINKUSDT"));
  assert.ok(stay !== undefined, events.join("|"));
  assert.ok(stay.includes("R1 persistence"), stay);
  assert.ok(stay.includes(new Date(PASSING.nowMs).toISOString()), "snapshot id must be in the decision log");
});

test("scheduler (13.3): rotation says stay but the rerange checklist passes -> RERANGE request, same symbol", async () => {
  const rerangeRange: DerivedRange = { lowerBound: 90, upperBound: 120, stepPctAtTop: 1.1 } as DerivedRange;
  const { s, rotations, events } = scheduler(
    () =>
      outcome({
        inputs: { unhealthy: false, streakMs: 0 }, // R1 fails -> no rotation
        rerange: { rules: evaluateRerangeRules(RR_PASSING, RR_CFG), range: rerangeRange },
      }),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.deepEqual(rotations, [
    { kind: "rerange", toSymbol: "LINKUSDT", lowerBound: 90, upperBound: 120, scanTs: PASSING.nowMs },
  ]);
  assert.ok(
    events.some((e) => e.includes("RERANGE LINKUSDT")),
    events.join("|"),
  );
});

test("review: a RERANGE the host refuses (range would not start) is logged and shown, never retried in the tick", async () => {
  const rerangeRange: DerivedRange = { lowerBound: 90, upperBound: 120, stepPctAtTop: 1.1 } as DerivedRange;
  const { s, rotations, events, alerts } = scheduler(
    () =>
      outcome({
        inputs: { unhealthy: false, streakMs: 0 },
        rerange: { rules: evaluateRerangeRules(RR_PASSING, RR_CFG), range: rerangeRange },
      }),
    () => PASSING.nowMs,
    () => "price 121 is outside the range",
  );
  await s.tick();
  assert.equal(rotations.length, 1, "asked once; the next scan decides afresh");
  assert.ok(
    events.some((e) =>
      e.includes("RERANGE refused before stopping anything: price 121 is outside the range"),
    ),
    events.join("|"),
  );
  assert.match(s.statusLine() ?? "", /last: RERANGE refused/);
  assert.deepEqual(alerts, [
    "AUTOPILOT: re-range of LINKUSDT refused, nothing was cancelled — price 121 is outside the range",
  ]);
});

test("scheduler (13.3): rotation beats rerange when BOTH pass — a better pair beats a better range", async () => {
  const rerangeRange: DerivedRange = { lowerBound: 90, upperBound: 120, stepPctAtTop: 1.1 } as DerivedRange;
  const { s, rotations } = scheduler(
    () => outcome({ rerange: { rules: evaluateRerangeRules(RR_PASSING, RR_CFG), range: rerangeRange } }),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.equal(rotations.length, 1);
  assert.equal(rotations[0]!.kind, "rotate");
  assert.equal(rotations[0]!.toSymbol, "SOLUSDT");
});

test("scheduler (13.3): a blocked rerange stays put and logs the blockers", async () => {
  const rerangeRange: DerivedRange = { lowerBound: 90, upperBound: 120, stepPctAtTop: 1.1 } as DerivedRange;
  const { s, rotations, events } = scheduler(
    () =>
      outcome({
        inputs: { unhealthy: false, streakMs: 0 },
        rerange: {
          rules: evaluateRerangeRules({ ...RR_PASSING, trendSlopePctPerHour: 2.0 }, RR_CFG), // trending: RR2 blocks
          range: rerangeRange,
        },
      }),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.equal(rotations.length, 0, "never re-range into a trend");
  assert.ok(
    events.some((e) => e.includes("stay on LINKUSDT")),
    events.join("|"),
  );
});

test("scheduler: escalation alerts once per 24h while R1 held >= 72h but blocked", async () => {
  let now = PASSING.nowMs;
  const { s, rotations, alerts } = scheduler(
    () => outcome({ inputs: { streakMs: 80 * HOUR, inventoryCostQuote: 9.98 } }),
    () => now,
  );
  await s.tick();
  assert.equal(rotations.length, 0);
  assert.equal(alerts.length, 1, "first blocked tick past escalateAfterHours must alert");
  assert.ok(alerts[0]!.includes("R5 inventory"), alerts[0]);

  await s.tick(); // same day: silent
  now += 6 * HOUR;
  await s.tick();
  assert.equal(alerts.length, 1, "escalation is one alert per 24h, not per scan");

  now += 19 * HOUR; // 25h after the first alert
  await s.tick();
  assert.equal(alerts.length, 2, "a fresh 24h window re-alerts");
});

test("scheduler: no escalation before escalateAfterHours, even when blocked", async () => {
  const { s, alerts } = scheduler(
    () => outcome({ inputs: { streakMs: 30 * HOUR, inventoryCostQuote: 9.98 } }),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.equal(alerts.length, 0);
});

test("firstScanDelayMs: honors persisted scans so restarts never push scans forever", () => {
  const interval = 6 * HOUR;
  const now = Date.parse("2026-07-18T12:00:00Z");
  assert.equal(firstScanDelayMs(interval, null, now), interval, "fresh install waits a full interval");
  assert.equal(firstScanDelayMs(interval, now - 2 * HOUR, now), 4 * HOUR, "recent scan: wait the remainder");
  assert.equal(firstScanDelayMs(interval, now - 7 * HOUR, now), 0, "overdue scan runs immediately");
  assert.equal(firstScanDelayMs(interval, now + HOUR, now), interval, "a future ts (clock skew) is clamped");
});

test("scheduler: statusLine shows the next scan and the last decision", async () => {
  const { s } = scheduler(
    () => outcome({ inputs: { unhealthy: false, streakMs: 0 } }),
    () => PASSING.nowMs,
  );
  assert.equal(s.statusLine(), null, "no line before start()");
  await s.tick();
  const line = s.statusLine();
  assert.ok(line !== null && line.includes("next scan"), String(line));
  assert.ok(line.includes("stay (R1)"), line);
});

test("scheduler: start() runs an overdue first scan immediately, then keeps the cadence", async (t) => {
  const rotations: AutopilotRotationRequest[] = [];
  const events: string[] = [];
  const meta = new Map<string, string>();
  const intervalHours = 0.002; // 7.2s — real timers; "immediate" must beat this by a mile
  const s = new AutopilotScheduler({
    config: { symbol: "LINKUSDT", scanIntervalHours: intervalHours, escalateAfterHours: 72, ...CFG },
    lastScanTs: () => Date.now() - 60 * 60_000, // last persisted scan long overdue
    scan: async () => outcome({}),
    requestRotation: (req) => {
      rotations.push(req);
      return null;
    },
    alert: () => {},
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    getMeta: (k) => meta.get(k),
    setMeta: (k, v) => void meta.set(k, v),
  });
  s.start();
  t.after(() => s.stop());
  const t0 = Date.now();
  while (rotations.length === 0) {
    if (Date.now() - t0 > 3_000) assert.fail(`no scan ran: ${events.join("|")}`);
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.ok(Date.now() - t0 < 3_000, "an overdue scan fires immediately, not one 7.2s interval later");
  assert.ok(
    events.some((e) => e.includes("first scan")),
    events.join("|"),
  );
});

test("scheduler: a failed scan is logged and the engine keeps running", async () => {
  const { s, rotations, events } = scheduler(
    () => Promise.reject(new Error("HTTP 451")),
    () => PASSING.nowMs,
  );
  await s.tick();
  assert.equal(rotations.length, 0);
  assert.ok(
    events.some((e) => e.includes("scan failed: HTTP 451")),
    events.join("|"),
  );
});
