// Autopilot scanner (BUILD_SPEC.md Section 11, steps 11.2-11.4): universe
// eligibility floors, zigzag opportunity score, deterministic range derivation.
// Everything here is pure — the scan CLI feeds it market data and persists
// snapshots so every decision can be replayed byte-for-byte (11.2).

import { decimalsOf, floorToStep, type SymbolFilters } from "./exchangeFilters.js";
import type { GridBotConfig } from "./config.js";

// ---------------------------------------------------------------------------
// 11.2 — metric definitions
// ---------------------------------------------------------------------------

/** Fee-viable minimum grid step as a fraction (e.g. 0.008 = 0.8%), floored by
 *  minStepAbsPct (13.1) so zero-fee symbols still respect spread/tick noise. */
export function sMinFraction(
  cfg: Pick<GridBotConfig, "minSpacingFeeMultiple" | "feePctPerSide" | "minStepAbsPct">,
): number {
  return Math.max(cfg.minSpacingFeeMultiple * 2 * cfg.feePctPerSide, cfg.minStepAbsPct / 100);
}

/** Per-symbol sMin (13.1): a fee override changes the viable step, so a 0-fee
 *  pair with modest oscillation can legitimately outrank a fee-paying one. */
export function sMinForSymbol(
  cfg: Pick<
    GridBotConfig,
    "minSpacingFeeMultiple" | "feePctPerSide" | "minStepAbsPct" | "feeOverridesBySymbol"
  >,
  symbol: string,
): number {
  const fee = cfg.feeOverridesBySymbol[symbol] ?? cfg.feePctPerSide;
  return Math.max(cfg.minSpacingFeeMultiple * 2 * fee, cfg.minStepAbsPct / 100);
}

/**
 * Zigzag reversal count at step fraction `s` (11.2): walk closes with an
 * anchor and a direction; a move >= s against the direction ends the leg
 * (count one reversal if a prior leg existed, flip, re-anchor); a move
 * extending the direction re-anchors without counting.
 */
export function zigzagReversals(closes: readonly number[], s: number): number {
  if (closes.length === 0) return 0;
  let reversals = 0;
  let anchor = closes[0]!;
  let dir = 0; // +1 rising leg, -1 falling leg, 0 no leg yet
  // Before the first leg exists, track BOTH extremes — a single moving anchor
  // would follow price both ways and the threshold could never accumulate.
  let hi = closes[0]!;
  let lo = closes[0]!;
  for (const c of closes) {
    if (dir === 0) {
      if (c > hi) hi = c;
      if (c < lo) lo = c;
      if ((c - lo) / lo >= s) {
        dir = 1;
        anchor = c;
      } else if ((c - hi) / hi <= -s) {
        dir = -1;
        anchor = c;
      }
      continue;
    }
    const move = (c - anchor) / anchor;
    if (dir === 1 && move <= -s) {
      reversals++;
      dir = -1;
      anchor = c;
    } else if (dir === -1 && move >= s) {
      reversals++;
      dir = 1;
      anchor = c;
    } else if ((dir === 1 && c > anchor) || (dir === -1 && c < anchor)) {
      anchor = c;
    }
  }
  return reversals;
}

/** Fraction of candles whose close differs from the previous close (dead-book tell). */
export function liveness(closes: readonly number[]): number {
  if (closes.length < 2) return 0;
  let moved = 0;
  for (let i = 1; i < closes.length; i++) if (closes[i] !== closes[i - 1]) moved++;
  return moved / (closes.length - 1);
}

export interface OpportunityScore {
  revPerDay: number;
  liveness: number;
  /** revPerDay x liveness — 11.2. Ties break on spread then volume at the caller. */
  score: number;
}

export function opportunityScore(closes: readonly number[], sMin: number): OpportunityScore {
  const hours = closes.length / 60;
  const live = liveness(closes);
  const revPerDay = hours > 0 ? (zigzagReversals(closes, sMin) / hours) * 24 : 0;
  return { revPerDay, liveness: live, score: revPerDay * live };
}

/** R2's denominator floor: a dead incumbent still demands real candidate evidence. */
export function scoreImprovementRatio(candidateScore: number, incumbentScore: number): number {
  return candidateScore / Math.max(incumbentScore, 1.0);
}

// ---------------------------------------------------------------------------
// 11.3 — eligibility floors (reasons, not scores)
// ---------------------------------------------------------------------------

export interface EligibilityInput {
  symbol: string;
  status: string;
  quoteAsset: string;
  baseAsset: string;
  /** 24h quote volume; meaningless on testnet (liveness substitutes). */
  quoteVolume24h: number;
  minNotional: number;
  livenessValue: number;
}

/** Empty array = eligible. Each failed floor yields one recorded reason. */
export function eligibilityReasons(
  s: EligibilityInput,
  cfg: Pick<GridBotConfig, "useTestnet" | "quotePerOrder" | "minQuoteVolume24h" | "excludedBases">,
  quoteAsset: string,
): string[] {
  const reasons: string[] = [];
  if (s.quoteAsset !== quoteAsset) reasons.push(`quote asset ${s.quoteAsset} != ${quoteAsset}`);
  if (s.status !== "TRADING") reasons.push(`status ${s.status}`);
  if (cfg.excludedBases.includes(s.baseAsset))
    reasons.push(`base ${s.baseAsset} is excluded (pegged/wrapped)`);
  if (cfg.useTestnet) {
    if (s.livenessValue < 0.5) reasons.push(`testnet liveness ${(s.livenessValue * 100).toFixed(0)}% < 50%`);
  } else if (s.quoteVolume24h < cfg.minQuoteVolume24h) {
    reasons.push(`24h quote volume ${Math.round(s.quoteVolume24h)} < ${cfg.minQuoteVolume24h}`);
  }
  if (cfg.quotePerOrder < 1.5 * s.minNotional) {
    reasons.push(`quotePerOrder ${cfg.quotePerOrder} < 1.5x minNotional ${s.minNotional}`);
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// 13.2 — optimal step derivation (replaces the 24h high-low heuristic)
// ---------------------------------------------------------------------------

/** Candidate step multiples of sMin, fixed in the spec — no fitting. */
export const STEP_MULTIPLES = [1.0, 1.25, 1.5, 2.0, 2.5, 3.0] as const;

export interface StepCandidate {
  multiple: number;
  stepFraction: number;
  reversals: number;
  /** Z(s) x (s - roundTripFee): expected net capture per unit capital. */
  netCapture: number;
}

export interface OptimalStep {
  stepFraction: number;
  multiple: number;
  netCapture: number;
  /** Every candidate evaluated, for the snapshot (replayable byte-for-byte). */
  candidates: StepCandidate[];
}

/**
 * s* = argmax Z(s) x (s - roundTripFee) over the fixed multiples of sMin —
 * measured expected net capture, no prediction. Ties (including the all-zero
 * dead market) resolve to the SMALLEST step: more, smaller cycles at equal
 * net keeps inventory hold times short.
 */
export function optimalStep(
  closes: readonly number[],
  sMin: number,
  roundTripFeeFraction: number,
): OptimalStep {
  const candidates: StepCandidate[] = STEP_MULTIPLES.map((multiple) => {
    const stepFraction = sMin * multiple;
    const reversals = zigzagReversals(closes, stepFraction);
    return {
      multiple,
      stepFraction,
      reversals,
      netCapture: reversals * (stepFraction - roundTripFeeFraction),
    };
  });
  let best = candidates[0]!;
  for (const c of candidates) {
    if (c.netCapture > best.netCapture) best = c;
  }
  return {
    stepFraction: best.stepFraction,
    multiple: best.multiple,
    netCapture: best.netCapture,
    candidates,
  };
}

// ---------------------------------------------------------------------------
// 11.4 — deterministic range derivation
// ---------------------------------------------------------------------------

export interface DerivedRange {
  lowerBound: number;
  upperBound: number;
  /** Step as % of the upper bound (the worst level) — must clear sMin. */
  stepPctAtTop: number;
}

function ceilToTick(value: number, tickSize: string): number {
  const decimals = decimalsOf(tickSize);
  const tick = Number(tickSize);
  return Number((Math.ceil(value / tick - 1e-9) * tick).toFixed(decimals));
}

function floorToTick(value: number, tickSize: string): number {
  return Number(floorToStep(value, tickSize));
}

/**
 * stepPct = max(sMin x 1.05, 24h range / mid / numGrids); bounds = mid -/+
 * stepPct x numGrids/2, lower floored / upper ceiled to tick. One widen-retry
 * for rounding artifacts; null = no valid range exists (symbol ineligible).
 */
export function deriveRange(
  p: { mid: number; high24h: number; low24h: number },
  cfg: Pick<GridBotConfig, "numGrids" | "minSpacingFeeMultiple" | "feePctPerSide" | "minStepAbsPct">,
  filters: Pick<SymbolFilters, "tickSize">,
  /** Per-symbol sMin override (13.1); default derives from cfg. */
  sMinOverride?: number,
  /** 13.2: measured optimal step s*; replaces the 24h high-low heuristic. */
  stepFractionOverride?: number,
): DerivedRange | null {
  if (!(p.mid > 0) || !(p.high24h >= p.low24h)) return null;
  const sMin = sMinOverride ?? sMinFraction(cfg);
  const stepPct = Math.max(
    sMin * 1.05,
    stepFractionOverride ?? (p.high24h - p.low24h) / p.mid / cfg.numGrids,
  );
  const half = stepPct * (cfg.numGrids / 2);

  for (let widen = 0; widen <= 1; widen++) {
    const factor = 1 + widen * stepPct;
    const lower = floorToTick(p.mid * (1 - half * factor), filters.tickSize);
    const upper = ceilToTick(p.mid * (1 + half * factor), filters.tickSize);
    if (!(lower > 0) || upper <= lower) continue;
    const step = (upper - lower) / cfg.numGrids;
    const stepPctAtTop = step / upper;
    const marginOk = p.mid >= lower + step && p.mid <= upper - step;
    if (stepPctAtTop >= sMin && marginOk) {
      return { lowerBound: lower, upperBound: upper, stepPctAtTop: stepPctAtTop * 100 };
    }
  }
  return null;
}
