// Historical evidence and disclaimed extrapolation (BUILD_SPEC.md 20.3).
//
// Reads what backtest.ts's replay already produced (the same daily_stats rows,
// via report.ts's buildDailyStats) and summarises it. It adds exactly ONE
// derived number: (net PnL / days observed) x 30.
//
// 20.3 is explicit that this figure and its disclaimer are NOT separable —
// printing the number alone crosses back into 18.5's locked non-goal ("no
// yield targets or income promises... measured results only"). That is why the
// projection is not returned as a formatted line on its own: `projectionLines`
// is the only place it is rendered, and it always emits the disclaimer with
// it. A change that prints the figure elsewhere must be reverted, not
// iterated on.

export interface EvidenceDay {
  day: string;
  cycles: number;
  netQuote: number;
  captureRatio: number | null;
  inventoryDrawdownQuote: number;
  zigzagReversals: number;
}

export interface EvidenceInput {
  /** Variant label from the lab matrix, e.g. "base" or "tight-bnb". */
  label: string;
  symbol: string;
  days: readonly EvidenceDay[];
  totalQuoteCapital: number;
  quotePerOrder: number;
  halted?: boolean;
  haltReason?: string | null;
}

export interface CandidateEvidence {
  label: string;
  symbol: string;
  daysObserved: number;
  cycles: number;
  netQuote: number;
  /** Mean over the days that offered any reversals; null when none did. */
  meanCapture: number | null;
  /** Worst SINGLE day — the Layer-2 limit is evaluated at a point in time. */
  worstDrawdownQuote: number;
  totalQuoteCapital: number;
  quotePerOrder: number;
  halted: boolean;
  haltReason: string | null;
  /** (net / daysObserved) x 30, or null when the window is too short to
   *  divide by. Never rendered without the disclaimer — see projectionLines. */
  projected30dQuote: number | null;
}

/** Below this, (net/days)x30 multiplies one lucky or unlucky session by 30 and
 *  calls it a month. Refuse rather than print a number nobody should use. */
export const MIN_EVIDENCE_DAYS = 7;

export function buildEvidence(input: EvidenceInput): CandidateEvidence {
  const days = input.days;
  const cycles = days.reduce((s, d) => s + d.cycles, 0);
  const netQuote = days.reduce((s, d) => s + d.netQuote, 0);
  const captures = days.map((d) => d.captureRatio).filter((c): c is number => c !== null);
  const meanCapture = captures.length > 0 ? captures.reduce((s, c) => s + c, 0) / captures.length : null;
  const worstDrawdownQuote = Math.min(0, ...days.map((d) => d.inventoryDrawdownQuote));
  return {
    label: input.label,
    symbol: input.symbol,
    daysObserved: days.length,
    cycles,
    netQuote,
    meanCapture,
    worstDrawdownQuote,
    totalQuoteCapital: input.totalQuoteCapital,
    quotePerOrder: input.quotePerOrder,
    halted: input.halted ?? false,
    haltReason: input.haltReason ?? null,
    projected30dQuote: days.length >= MIN_EVIDENCE_DAYS ? (netQuote / days.length) * 30 : null,
  };
}

/** Fixed text from 20.3, quoted rather than paraphrased. */
export const EXTRAPOLATION_DISCLAIMER: readonly string[] = Object.freeze([
  "historical performance only — not a forecast; ignores regime changes and trending",
  "markets; grid bots lose money in strong trends (Section 1).",
]);

/**
 * The ONLY renderer of the 30-day figure. The disclaimer is appended here, in
 * the same returned block, so the two cannot be separated by a caller that
 * takes just the first line.
 */
export function projectionLines(e: CandidateEvidence): string[] {
  if (e.projected30dQuote === null) {
    return [
      `  no 30-day projection: ${e.daysObserved} day(s) observed, minimum ${MIN_EVIDENCE_DAYS} —` +
        ` scaling a shorter window up to a month says more about the window than the strategy`,
    ];
  }
  const sign = e.projected30dQuote >= 0 ? "+" : "";
  return [
    `  if the last ${e.daysObserved} days' rate continued, this would net approximately` +
      ` ${sign}${e.projected30dQuote.toFixed(2)} quote over 30 days` +
      (e.halted ? " — but the run ended HALTED, so that rate did not in fact continue" : ""),
    ...EXTRAPOLATION_DISCLAIMER.map((l) => `  ${l}`),
  ];
}

/** Backtest-shaped comparison for one candidate, then the disclaimed figure. */
export function formatEvidence(e: CandidateEvidence): string[] {
  const net = `${e.netQuote >= 0 ? "+" : ""}${e.netQuote.toFixed(2)}`;
  const out = [
    `  ${e.label} on ${e.symbol} — ${e.totalQuoteCapital} quote capital, ${e.quotePerOrder}/order`,
    `  ${e.cycles} cycle(s), net ${net} over ${e.daysObserved} day(s)` +
      ` | mean capture ${e.meanCapture === null ? "-" : e.meanCapture.toFixed(2)}` +
      ` | worst inventory dd ${e.worstDrawdownQuote.toFixed(2)}`,
  ];
  if (e.halted) out.push(`  ended HALTED: ${e.haltReason ?? "?"}`);
  out.push(...projectionLines(e));
  return out;
}

/** Backtest fills are optimistic (12.3); the evidence inherits that caveat. */
export const REPLAY_CAVEAT =
  "backtest fills are optimistic — candles replay as open/extremes/close with a synthetic " +
  "1bp spread and no queue position. Rank parameters with this; never size income from it.";

export function formatEvidenceReport(candidates: readonly CandidateEvidence[]): string[] {
  if (candidates.length === 0) return ["  (no candidate had enough history to replay)"];
  const out: string[] = [];
  for (const e of candidates) {
    out.push(...formatEvidence(e), "");
  }
  out.push(`  ${REPLAY_CAVEAT}`);
  return out;
}
