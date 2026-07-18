import { test } from "node:test";
import assert from "node:assert/strict";

import {
  sMinFraction, sMinForSymbol, zigzagReversals, liveness, opportunityScore, scoreImprovementRatio,
  eligibilityReasons, deriveRange,
} from "./scanner.js";
import { CONFIG_DEFAULTS } from "./config.js";

const feeCfg = { minSpacingFeeMultiple: 4, feePctPerSide: 0.001, minStepAbsPct: 0.15 }; // sMin = 0.8%

test("sMinFraction: 4 x round-trip 0.2% = 0.8%", () => {
  assert.equal(sMinFraction(feeCfg), 0.008);
});

test("sMin (13.1): zero fees collapse to the absolute floor, never to zero", () => {
  assert.equal(sMinFraction({ minSpacingFeeMultiple: 4, feePctPerSide: 0, minStepAbsPct: 0.15 }), 0.0015);
  assert.equal(sMinFraction({ minSpacingFeeMultiple: 4, feePctPerSide: 0.00075, minStepAbsPct: 0.15 }), 0.006);
});

test("sMinForSymbol (13.1): a fee override changes the viable step for THAT symbol only", () => {
  const cfg = { minSpacingFeeMultiple: 4, feePctPerSide: 0.001, minStepAbsPct: 0.15, feeOverridesBySymbol: { AAAFDUSD: 0 } };
  assert.equal(sMinForSymbol(cfg, "AAAFDUSD"), 0.0015, "0-fee promo pair: absolute floor");
  assert.equal(sMinForSymbol(cfg, "LINKUSDT"), 0.008, "everyone else keeps the fee-derived sMin");
});

test("zigzag: monotone trend has zero reversals regardless of size", () => {
  const up = Array.from({ length: 500 }, (_, i) => 100 * (1 + i * 0.001));
  assert.equal(zigzagReversals(up, 0.008), 0);
  assert.equal(zigzagReversals(up.slice().reverse(), 0.008), 0);
});

test("zigzag: triangle wave counts one reversal per direction change after the first leg", () => {
  // 100 -> 102 -> 100 -> 102 -> 100: legs up/down/up/down; reversals after a
  // completed prior leg: down@102, up@100, down@102 = 3.
  const wave = [100, 101, 102, 101, 100, 101, 102, 101, 100];
  assert.equal(zigzagReversals(wave, 0.008), 3);
});

test("zigzag: moves below the step never count; gap opens do", () => {
  const noise = [100, 100.2, 99.9, 100.3, 100.0, 100.4]; // all < 0.8% swings
  assert.equal(zigzagReversals(noise, 0.008), 0);
  const gap = [100, 110, 100, 110]; // 10% gap jumps: up, down(rev), up(rev)
  assert.equal(zigzagReversals(gap, 0.008), 2);
});

test("liveness: flat book 0, fully active 1", () => {
  assert.equal(liveness([5, 5, 5, 5]), 0);
  assert.equal(liveness([5, 6, 5, 6]), 1);
  assert.equal(liveness([5, 5, 6, 6, 7]), 0.5, "2 of 4 transitions moved");
});

test("opportunityScore scales reversals to per-day and multiplies by liveness", () => {
  // 720 candles = 12 h of ~1.2% triangle waves, period 120 min: 6 full
  // oscillations = ~11 reversals -> ~22/day; monotone segments -> liveness ~1.
  const closes: number[] = [];
  for (let i = 0; i < 720; i++) closes.push(i % 120 < 60 ? 100 + (i % 60) * 0.02 : 101.2 - (i % 60) * 0.02);
  const s = opportunityScore(closes, 0.008);
  assert.ok(s.revPerDay > 16 && s.revPerDay < 28, `revPerDay ${s.revPerDay}`);
  assert.ok(s.score > 0);
});

test("R2 ratio floors the incumbent at 1.0/day — dead incumbent still needs evidence", () => {
  assert.equal(scoreImprovementRatio(3, 0), 3, "0 floored to 1");
  assert.equal(scoreImprovementRatio(3, 0.4), 3, "0.4 floored to 1");
  assert.equal(scoreImprovementRatio(6, 3), 2, "above the floor uses the real score");
});

test("eligibility: each floor produces a named reason; clean symbol passes", () => {
  const base = {
    symbol: "SOLUSDT", status: "TRADING", quoteAsset: "USDT", baseAsset: "SOL",
    quoteVolume24h: 50_000_000, minNotional: 5, livenessValue: 0.8,
  };
  const cfg = { ...CONFIG_DEFAULTS, useTestnet: false, quotePerOrder: 10 };
  assert.deepEqual(eligibilityReasons(base, cfg, "USDT"), []);
  assert.match(eligibilityReasons({ ...base, baseAsset: "WBTC" }, cfg, "USDT")[0]!, /excluded/);
  assert.match(eligibilityReasons({ ...base, status: "BREAK" }, cfg, "USDT")[0]!, /status/);
  assert.match(eligibilityReasons({ ...base, quoteVolume24h: 1000 }, cfg, "USDT")[0]!, /volume/);
  assert.match(eligibilityReasons({ ...base, minNotional: 10 }, cfg, "USDT")[0]!, /minNotional/);
  // Testnet: volume ignored, liveness floor applies instead.
  const tn = { ...cfg, useTestnet: true };
  assert.deepEqual(eligibilityReasons({ ...base, quoteVolume24h: 0 }, tn, "USDT"), []);
  assert.match(eligibilityReasons({ ...base, livenessValue: 0.3 }, tn, "USDT")[0]!, /liveness/);
});

test("deriveRange: property test across price magnitudes — always valid or null", () => {
  const cases = [
    { mid: 0.0000028, tick: "0.00000001" },
    { mid: 0.07, tick: "0.00001" },
    { mid: 6.43, tick: "0.001" },
    { mid: 1797, tick: "0.01" },
    { mid: 64000, tick: "0.01" },
    { mid: 98765, tick: "0.10" },
  ];
  for (const c of cases) {
    for (const rangePct of [0.005, 0.03, 0.12]) {
      const r = deriveRange(
        { mid: c.mid, high24h: c.mid * (1 + rangePct / 2), low24h: c.mid * (1 - rangePct / 2) },
        { numGrids: 10, ...feeCfg },
        { tickSize: c.tick },
      );
      assert.ok(r !== null, `mid ${c.mid} range ${rangePct} must derive`);
      const step = (r.upperBound - r.lowerBound) / 10;
      assert.ok(r.stepPctAtTop >= 0.8, `fee floor at mid ${c.mid}: ${r.stepPctAtTop}`);
      assert.ok(c.mid >= r.lowerBound + step && c.mid <= r.upperBound - step, `margin at mid ${c.mid}`);
      // tick alignment
      const decs = (c.tick.split(".")[1] ?? "").replace(/0+$/, "").length;
      assert.equal(r.lowerBound, Number(r.lowerBound.toFixed(decs)), `lower tick-aligned at ${c.mid}`);
      assert.equal(r.upperBound, Number(r.upperBound.toFixed(decs)), `upper tick-aligned at ${c.mid}`);
    }
  }
});

test("deriveRange: wide 24h ranges widen the step beyond the fee floor", () => {
  const r = deriveRange(
    { mid: 100, high24h: 110, low24h: 90 }, // 20% range -> step 2%/level
    { numGrids: 10, ...feeCfg },
    { tickSize: "0.01" },
  );
  assert.ok(r !== null);
  assert.ok(r.stepPctAtTop > 1.7, `step widened: ${r.stepPctAtTop}%`);
});

test("deriveRange: garbage inputs are null, never a bad range", () => {
  const g = { numGrids: 10, ...feeCfg };
  assert.equal(deriveRange({ mid: 0, high24h: 1, low24h: 1 }, g, { tickSize: "0.01" }), null);
  assert.equal(deriveRange({ mid: 5, high24h: 1, low24h: 2 }, g, { tickSize: "0.01" }), null);
});
