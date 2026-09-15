// Validation harness metrics (BUILD_SPEC.md Section 22, steps 49/51): pure
// arithmetic over a daily equity series. No DB, no REST, no clock, no config
// reads — and nothing in a running bot may import this module. It ranks and
// disqualifies; it never adopts a parameter (22.4).
//
// The one idea this file exists to enforce (22.0): the return series is
// EQUITY, not realized PnL. A grid bot books a profit on every completed cycle
// and books nothing at all on the inventory it is underwater on, so a Sharpe
// computed from netQuote per day would be spectacular and entirely fictional —
// the drawdown lives in the unsold inventory that series never touches.

/** Daily observations below which annualized ratios are noise with a decimal
 *  point, and this module refuses to print one (22.5). */
export const MIN_OBS = 30;

/** The label of the synthetic origin point `riskAdjusted` prepends. It can
 *  surface as a drawdown's peak day, so it must read as words, not as a
 *  sentinel: "peak window start to trough 2026-09-05". */
export const ORIGIN_DAY = "window start";

/** Trading days per year. 365, not 252: crypto has no weekends. */
export const PERIODS_PER_YEAR = 365;

/** The standing disclaimer that must accompany every printed ratio (22.5).
 *  Any future change that prints these figures without it in the SAME output
 *  has crossed a line and must be reverted, not iterated on. */
export const DISCLAIMER = [
  "These are measurements of a finite past sample, not a forecast and not a",
  "promise. Backtest fills are optimistic (no queue position, no spread, zero",
  "slippage) and that bias is not uniform — it flatters cycle-dense variants,",
  "which are exactly the ones a parameter sweep selects for. Testnet charges",
  "no commission, so a testnet-sourced ratio is computed on a fee assumption",
  "rather than a fee. Daily granularity understates intraday drawdown.",
].join("\n");

export interface DayEquityInput {
  /** YYYY-MM-DD (UTC). */
  day: string;
  /** That day's realized net PnL (quote). */
  netQuote: number;
  /** End-of-day unrealized mark on held inventory, signed. `null` means the
   *  day carries no mark (a row written before 22.1 existed) and must
   *  propagate to "cannot compute" — never to zero. */
  inventoryMtmQuote: number | null;
}

export interface EquityPoint {
  day: string;
  /** Cumulative realized net PnL through `day` PLUS that day's unrealized
   *  mark. Signed, and expressed in quote. */
  equityQuote: number;
}

export type EquityCurve =
  { ok: true; points: EquityPoint[] } | { ok: false; reason: string; missingDays: string[] };

/**
 * Cumulative realized PnL plus end-of-day unrealized mark, per day (22.0).
 *
 * Refuses the whole window if ANY day is missing its mark. A pre-migration row
 * is not a row with no inventory; treating it as flat would fabricate a clean
 * equity curve out of exactly the period we have no data for.
 */
export function buildEquityCurve(days: readonly DayEquityInput[]): EquityCurve {
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day));
  const missingDays = sorted.filter((d) => d.inventoryMtmQuote === null).map((d) => d.day);
  if (missingDays.length > 0) {
    return {
      ok: false,
      reason:
        `${missingDays.length} of ${sorted.length} day(s) carry no end-of-day inventory mark, ` +
        `so the equity curve cannot be built for this window`,
      missingDays,
    };
  }
  let realized = 0;
  const points = sorted.map((d) => {
    realized += d.netQuote;
    return { day: d.day, equityQuote: realized + (d.inventoryMtmQuote ?? 0) };
  });
  return { ok: true, points };
}

/**
 * Daily returns as a fraction of `totalQuoteCapital` — the operator's whole
 * allocation, NOT deployed capital. A bot that deploys 10% of its allocation
 * and earns 1% of that deployment has not earned 10%, and the risk taken was
 * the whole allocation.
 *
 * Returns are consecutive differences, so n observations need n+1 points.
 */
export function dailyReturns(points: readonly EquityPoint[], totalQuoteCapital: number): number[] {
  if (!(totalQuoteCapital > 0)) return [];
  const out: number[] = [];
  for (let i = 1; i < points.length; i++) {
    out.push((points[i]!.equityQuote - points[i - 1]!.equityQuote) / totalQuoteCapital);
  }
  return out;
}

export interface Drawdown {
  /** Worst peak-to-trough decline, as a positive quote amount (0 if none). */
  quote: number;
  /** The same, as a percentage of totalQuoteCapital (positive). */
  pct: number;
  peakDay: string | null;
  troughDay: string | null;
  /** Days from trough back to the prior peak; `null` when it never recovered
   *  inside the window (which is information, not an absence of it). */
  daysToRecovery: number | null;
}

/**
 * Worst peak-to-trough decline of the EQUITY curve (22.2).
 *
 * This is a different metric from `inventoryDrawdownQuote`, which is one day's
 * worst intraday inventory mark — different name, different unit. Never print
 * the two adjacent without labels that distinguish them.
 */
export function maxDrawdown(points: readonly EquityPoint[], totalQuoteCapital: number): Drawdown {
  const empty: Drawdown = { quote: 0, pct: 0, peakDay: null, troughDay: null, daysToRecovery: null };
  if (points.length === 0) return empty;

  let peak = points[0]!.equityQuote;
  let peakIdx = 0;
  let worst = 0;
  let worstPeakIdx = 0;
  let worstTroughIdx = 0;
  for (let i = 0; i < points.length; i++) {
    const e = points[i]!.equityQuote;
    if (e > peak) {
      peak = e;
      peakIdx = i;
      continue;
    }
    const decline = peak - e;
    if (decline > worst) {
      worst = decline;
      worstPeakIdx = peakIdx;
      worstTroughIdx = i;
    }
  }
  if (worst <= 0) return { ...empty, peakDay: points[0]!.day };

  const peakEquity = points[worstPeakIdx]!.equityQuote;
  let recovery: number | null = null;
  for (let i = worstTroughIdx + 1; i < points.length; i++) {
    if (points[i]!.equityQuote >= peakEquity) {
      recovery = i - worstTroughIdx;
      break;
    }
  }
  return {
    quote: worst,
    pct: totalQuoteCapital > 0 ? (worst / totalQuoteCapital) * 100 : 0,
    peakDay: points[worstPeakIdx]!.day,
    troughDay: points[worstTroughIdx]!.day,
    daysToRecovery: recovery,
  };
}

/** A ratio that may legitimately be unavailable. `value === null` always
 *  carries a `note` saying why, and the note is what gets printed. */
export interface Ratio {
  value: number | null;
  note: string | null;
}

function mean(xs: readonly number[]): number {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

/** Sample standard deviation (n-1). Needs at least 2 observations. */
function sampleStdev(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

function insufficient(n: number): string {
  return `insufficient data (n=${n}, need ${MIN_OBS})`;
}

/** A constant return series does not produce a stdev of exactly 0 in floating
 *  point — summing 30 identical terms leaves ~1e-18 of noise. Dividing by that
 *  prints a Sharpe of 5.4e16, which is not a large number, it is a rounding
 *  error with an exponent. Anything that small relative to the mean is no
 *  variation at all. */
function isNoise(sd: number, m: number): boolean {
  return !(sd > 0) || sd < 1e-12 || sd <= Math.abs(m) * 1e-9;
}

/** Annualized Sharpe. Risk-free rate defaults to 0 and is a stated assumption. */
export function sharpe(returns: readonly number[], riskFreeDaily = 0): Ratio {
  const n = returns.length;
  if (n < MIN_OBS) return { value: null, note: insufficient(n) };
  const excess = returns.map((r) => r - riskFreeDaily);
  const m = mean(excess);
  const sd = sampleStdev(excess);
  if (isNoise(sd, m)) return { value: null, note: `no variation in ${n} daily observations` };
  return { value: (m / sd) * Math.sqrt(PERIODS_PER_YEAR), note: null };
}

/**
 * Annualized Sortino. Downside deviation is taken about a target of 0 over
 * ALL n observations, which is the standard definition. Dividing by the count
 * of negative observations instead is the common error: with the same sum of
 * squared shortfalls spread over a smaller count, the denominator grows and
 * the ratio comes out SMALLER, so the mistake is not conservative — it is just
 * a different, undocumented statistic that cannot be compared with anyone
 * else's Sortino.
 *
 * With no losing day the answer is `null`, never `Infinity`: "no downside
 * observed in n days" is the honest output, and a bot that has never had a
 * losing day has reported a short sample, not zero risk.
 */
export function sortino(returns: readonly number[], riskFreeDaily = 0): Ratio {
  const n = returns.length;
  if (n < MIN_OBS) return { value: null, note: insufficient(n) };
  const excess = returns.map((r) => r - riskFreeDaily);
  const m = mean(excess);
  const downside = Math.sqrt(excess.reduce((s, r) => s + Math.min(0, r) ** 2, 0) / n);
  if (isNoise(downside, m)) return { value: null, note: `no downside observed in ${n} daily observations` };
  return { value: (m / downside) * Math.sqrt(PERIODS_PER_YEAR), note: null };
}

export interface RiskAdjusted {
  /** Number of daily RETURN observations (one fewer than equity points). */
  n: number;
  sharpe: Ratio;
  sortino: Ratio;
  drawdown: Drawdown;
  /** Final equity of the window, quote. */
  finalEquityQuote: number;
  /** Total return over the window as % of totalQuoteCapital. */
  totalReturnPct: number;
}

/**
 * `originEquityQuote` is the equity the window started FROM, when known: 0
 * for a backtest or a generation's first day, the prior day's equity for a
 * window that starts mid-run, `-fee` for a benchmark at its entry. With it,
 * the first day's own move counts in the return, the ratios and the
 * drawdown. Without it the first point is the baseline and that day's move
 * is excluded — the caller should say so.
 */
export function riskAdjusted(
  points: readonly EquityPoint[],
  totalQuoteCapital: number,
  riskFreeDaily = 0,
  originEquityQuote?: number,
): RiskAdjusted {
  const series =
    originEquityQuote === undefined
      ? points
      : [{ day: ORIGIN_DAY, equityQuote: originEquityQuote }, ...points];
  const returns = dailyReturns(series, totalQuoteCapital);
  const first = series[0]?.equityQuote ?? 0;
  const last = series.at(-1)?.equityQuote ?? 0;
  return {
    n: returns.length,
    sharpe: sharpe(returns, riskFreeDaily),
    sortino: sortino(returns, riskFreeDaily),
    drawdown: maxDrawdown(series, totalQuoteCapital),
    finalEquityQuote: last,
    totalReturnPct: totalQuoteCapital > 0 ? ((last - first) / totalQuoteCapital) * 100 : 0,
  };
}

export type BenchmarkCurve =
  | {
      ok: true;
      points: EquityPoint[];
      /** Base units the allocation bought at entry, after the entry fee. */
      units: number;
      /** Equity at the moment of entry: exactly minus the entry fee. */
      originEquityQuote: number;
    }
  | { ok: false; reason: string };

/**
 * Buy-and-hold benchmark (22.2/22.3): `totalQuoteCapital` deployed at
 * `entryPrice`, charged one entry fee, held to the window's close. Expressed
 * as an equity curve (PnL relative to the deployed capital) so it receives the
 * same Sharpe/Sortino/drawdown treatment as the bot's own curve.
 *
 * A missing or non-positive entry price is NOT computable and says so. It is
 * never replaced by the bot's own first fill price — the bot's entry is not
 * the market's.
 */
export function buyAndHoldCurve(args: {
  entryPrice: number | null;
  closes: readonly { day: string; close: number }[];
  totalQuoteCapital: number;
  /** A fraction (0.00075 = 0.075%), exactly as `config.feePctPerSide`. */
  feePctPerSide: number;
}): BenchmarkCurve {
  const { entryPrice, closes, totalQuoteCapital, feePctPerSide } = args;
  if (entryPrice === null || !(entryPrice > 0)) {
    return { ok: false, reason: "no recorded entry price for this window — benchmark not computable" };
  }
  if (!(totalQuoteCapital > 0)) return { ok: false, reason: "totalQuoteCapital is not positive" };
  if (closes.length === 0) return { ok: false, reason: "no closing prices in this window" };

  // feePctPerSide is a FRACTION throughout the codebase (0.001 = 0.1%),
  // never a percent. Dividing by 100 here once credited the benchmark an
  // entry fee 100x too small, flattering buy-and-hold in every head-to-head.
  const deployed = totalQuoteCapital * (1 - feePctPerSide);
  const units = deployed / entryPrice;
  return {
    ok: true,
    units,
    originEquityQuote: deployed - totalQuoteCapital,
    points: closes.map((c) => ({ day: c.day, equityQuote: units * c.close - totalQuoteCapital })),
  };
}

export interface Fold {
  /** Inclusive start index into the ordered day list. */
  start: number;
  /** Exclusive end index. */
  end: number;
  /** Exclusive end of the in-sample half; out-of-sample is [isEnd, end). */
  isEnd: number;
}

/**
 * Split `length` ordered days into `k` contiguous folds, each halved into
 * in-sample and out-of-sample (22.4). Remainder days go to the earliest folds
 * so no day is dropped. Returns [] when a fold could not hold both halves.
 */
export function splitFolds(length: number, k: number): Fold[] {
  if (!Number.isInteger(k) || k < 1 || length < k * 2) return [];
  const base = Math.floor(length / k);
  const extra = length % k;
  const folds: Fold[] = [];
  let cursor = 0;
  for (let i = 0; i < k; i++) {
    const size = base + (i < extra ? 1 : 0);
    const start = cursor;
    const end = cursor + size;
    folds.push({ start, end, isEnd: start + Math.ceil(size / 2) });
    cursor = end;
  }
  return folds;
}

/**
 * The output of a walk-forward run that actually matters is not the winning
 * variant — it is whether the winner is stable across folds. Say it in words;
 * do not leave it to be inferred from a table (22.4).
 */
export function stabilityVerdict(winnersPerFold: readonly string[]): string {
  const n = winnersPerFold.length;
  if (n === 0) return "no folds evaluated — nothing to conclude";
  const distinct = new Set(winnersPerFold);
  if (distinct.size === 1) {
    return `the same variant (${winnersPerFold[0]!}) won all ${n} folds — the ranking is at least stable across time`;
  }
  if (distinct.size === n) {
    return `the winner changed in every one of the ${n} folds — this sweep is fitting noise, and its "best" variant should not be trusted`;
  }
  return `${distinct.size} different variants won across ${n} folds — the ranking is unstable, so treat the overall winner as unproven`;
}

/** IS/OOS decay for one metric: how much of the in-sample edge survived. */
export function decayPct(inSample: number, outOfSample: number): number | null {
  if (!Number.isFinite(inSample) || !Number.isFinite(outOfSample) || inSample === 0) return null;
  return ((outOfSample - inSample) / Math.abs(inSample)) * 100;
}
