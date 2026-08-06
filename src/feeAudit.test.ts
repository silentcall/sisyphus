import { test } from "node:test";
import assert from "node:assert/strict";

import { auditFees, formatFeeAudit, makerRejectStats, MIN_FEE_SAMPLE, type FeeAudit } from "./feeAudit.js";
import type { CycleRow } from "./state.js";

/** A closed cycle: 10 quote in, 10.1 quote out, with the fee stated. */
function cycle(feeQuote: number, buyQuote = 10, sellQuote = 10.1): CycleRow {
  return {
    id: 1,
    symbol: "LINKUSDT",
    environment: "live",
    generation: 1,
    level: 3,
    qty: "1.2",
    buyClientOrderId: "b",
    sellClientOrderId: "s",
    buyQuote,
    sellQuote,
    feeQuote,
    pnlQuote: sellQuote - buyQuote - feeQuote,
    closedAt: 0,
  };
}

/** n cycles each charged `rate` per side on both legs. */
function atRate(n: number, rate: number): CycleRow[] {
  const notional = 10 + 10.1;
  return Array.from({ length: n }, () => cycle(notional * rate));
}

test("testnet's zero commission is reported as no data, never as a saving", () => {
  // The trap: dividing zero fees by real notional gives 0%, which a naive
  // check reads as "fees collapsed" and reports as a spectacular improvement
  // on the configured rate. Every testnet run would say it.
  const audit = auditFees(atRate(0, 0).concat(Array.from({ length: 40 }, () => cycle(0))), 0.00075);
  assert.equal(audit.status, "no-fee-data");
  assert.equal(audit.measuredPerSide, null, "no fee data is not a measurement of zero");
  assert.equal(audit.sampleCycles, 0);
  assert.equal(audit.totalCycles, 40, "the cycles still happened; only the fees are absent");
  assert.match(audit.message, /unverified assumption/);
  assert.match(audit.message, /only becomes meaningful on live/);
});

test("a small live sample is withheld rather than trusted", () => {
  const audit = auditFees(atRate(3, 0.001), 0.00075);
  assert.equal(audit.status, "insufficient");
  assert.equal(audit.sampleCycles, 3);
  assert.match(audit.message, new RegExp(`3 of ${MIN_FEE_SAMPLE}`));
  // The measurement is still exposed, just not acted on.
  assert.ok(audit.measuredPerSide !== null);
  assert.ok(Math.abs(audit.measuredPerSide - 0.001) < 1e-12);
});

test("the configured rate matching reality is reported ok", () => {
  const audit = auditFees(atRate(MIN_FEE_SAMPLE, 0.00075), 0.00075);
  assert.equal(audit.status, "ok");
  assert.ok(Math.abs((audit.measuredPerSide ?? 0) - 0.00075) < 1e-12);
});

test("an understated fee is drift, and says what it invalidates", () => {
  // The real case this exists for: the config assumes the BNB discount at
  // 0.075% but the account is actually paying the standard 0.1%.
  const audit = auditFees(atRate(MIN_FEE_SAMPLE, 0.001), 0.00075);
  assert.equal(audit.status, "drift");
  assert.match(audit.message, /0\.1000%\/side but feePctPerSide is 0\.0750%/);
  assert.match(audit.message, /33% higher than assumed/);
  assert.match(audit.message, /step floor/, "the operator is told what the wrong number corrupts");
  assert.match(formatFeeAudit(audit, makerRejectStats([])), /WARNING/);
});

test("paying LESS than configured is not drift", () => {
  // Over-stating fees keeps the step floor conservative: it costs opportunity,
  // never solvency, so it must not raise an alarm the operator learns to ignore.
  const audit = auditFees(atRate(MIN_FEE_SAMPLE, 0.0005), 0.001);
  assert.equal(audit.status, "ok");
});

test("cycles with no notional or broken numbers cannot skew the rate", () => {
  const rows = [
    ...atRate(MIN_FEE_SAMPLE, 0.00075),
    cycle(5, 0, 0), // fee with no notional: division would be Infinity
    cycle(Number.NaN),
    { ...cycle(1), buyQuote: Number.NaN },
  ];
  const audit = auditFees(rows, 0.00075);
  assert.equal(audit.status, "ok");
  assert.equal(audit.sampleCycles, MIN_FEE_SAMPLE, "only well-formed cycles count");
  assert.ok(Number.isFinite(audit.measuredPerSide ?? Number.NaN));
});

test("maker rejections are counted as a share of placement attempts", () => {
  const counts = [
    { symbol: "LINKUSDT", status: "FILLED", n: 13 },
    { symbol: "LINKUSDT", status: "NEW", n: 5 },
    { symbol: "LINKUSDT", status: "REJECTED", n: 2 },
    // Never acknowledged by the exchange, so not an attempt with an outcome.
    { symbol: "LINKUSDT", status: "PENDING_NEW", n: 3 },
    { symbol: "ADAUSDT", status: "REJECTED", n: 99 },
  ];
  const all = makerRejectStats(counts);
  assert.equal(all.rejected, 101);

  const link = makerRejectStats(counts, "LINKUSDT");
  assert.equal(link.rejected, 2);
  assert.equal(link.accepted, 18, "PENDING_NEW is excluded from the denominator");
  assert.ok(Math.abs(link.rate - 2 / 20) < 1e-12);

  assert.deepEqual(makerRejectStats([]), { rejected: 0, accepted: 0, rate: 0 });
});

test("the report block stays silent about placement when nothing was placed", () => {
  const audit: FeeAudit = auditFees([], 0.00075);
  const text = formatFeeAudit(audit, makerRejectStats([]));
  assert.doesNotMatch(text, /maker placement/);
  assert.match(text, /Fee reality/);
});
