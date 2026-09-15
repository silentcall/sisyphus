// Performance snapshot (BUILD_SPEC.md Section 23, step 53).
//
// Everything the Overview's decision data shows, built ONCE per background
// heartbeat from persisted rows and served verbatim by /api/performance. The
// request path never computes and never reaches the exchange (rule 11 in the
// pre-live plan: serve persisted snapshots, never compute on request).
//
// This module may import the offline validation metrics (22.6 permits the
// snapshot builder; the web server and every decision path may not). It is
// pure: inputs in, one explicitly enumerated object out. No spread of config
// or of any store row reaches the wire.

import {
  DISCLAIMER,
  MIN_OBS,
  buyAndHoldCurve,
  riskAdjusted,
  type EquityPoint,
  type Ratio,
} from "./validation.js";
import type { DailyStatsRow } from "./state.js";

export const PERFORMANCE_DAYS = 30;
export const PERFORMANCE_TABLE_DAYS = 14;
export const PERFORMANCE_FILLS = 60;

export interface PerformanceInputs {
  nowMs: number;
  symbol: string;
  generation: number;
  /** When this generation placed its first order; null before it has. */
  startedAtMs: number | null;
  /** 22.3 entry price for this generation, null when never recorded. */
  entryPrice: number | null;
  totalQuoteCapital: number;
  maxUnrealizedLossQuote: number;
  feePctPerSide: number;
  realizedAllQuote: number;
  realizedTodayQuote: number;
  cyclesAll: number;
  cyclesToday: number;
  feesAllQuote: number;
  feesTodayQuote: number;
  unrealizedQuote: number;
  inventoryBase: number;
  restingBuys: number;
  restingSells: number;
  /** Persisted rows for this symbol/source, oldest first (more than the
   *  window may be supplied; a re-range day can carry two). */
  rows: readonly DailyStatsRow[];
  /** Realized net PnL of cycles closed BEFORE the first row's day (23.6):
   *  the equity the window carries in. 0 at the run's start. */
  realizedBeforeRowsQuote: number;
  levels: readonly number[];
  lowerBound: number;
  upperBound: number;
  fills: readonly { ts: number; side: "BUY" | "SELL"; price: number }[];
}

export interface PerformanceSnapshot {
  capturedAtMs: number;
  symbol: string;
  generation: number;
  startedAtMs: number | null;
  runDays: number | null;
  totalQuoteCapital: number;
  headline: {
    totalPnlQuote: number;
    realizedNetQuote: number;
    unrealizedQuote: number;
    returnOnAllocationPct: number;
    feesAllQuote: number;
    feesTodayQuote: number;
    realizedTodayQuote: number;
    cyclesAll: number;
    cyclesToday: number;
    restingBuys: number;
    restingSells: number;
    inventoryBase: number;
  };
  kpis: {
    captureRatio7d: number | null;
    cycles7d: number;
    reversals7d: number;
    drawdownBudgetUsedPct: number;
    worstDrawdownBudgetUsedPct7d: number | null;
    maxUnrealizedLossQuote: number;
  };
  days: {
    day: string;
    /** A past day whose row was built from an incomplete candle set (the
     *  process was not running at its close). Its net is real; its mark and
     *  close are NOT that day's, and the equity curve breaks there. */
    partial: boolean;
    cycles: number;
    netQuote: number;
    captureRatio: number | null;
    zigzagReversals: number;
    outOfRangePct: number;
    gateRedPct: number;
    inventoryMtmQuote: number | null;
    lastClose: number | null;
  }[];
  equity: {
    /** One point per persisted day; equityQuote null on a day with no mark. */
    points: { day: string; equityQuote: number | null }[];
    ok: boolean;
    reason: string | null;
    missingDays: string[];
    n: number;
    totalReturnPct: number | null;
    maxDrawdown: {
      quote: number;
      pct: number;
      peakDay: string | null;
      troughDay: string | null;
      daysToRecovery: number | null;
    } | null;
    sharpe: Ratio;
    sortino: Ratio;
    minObs: number;
    disclaimer: string;
    buyAndHold: {
      ok: boolean;
      reason: string | null;
      entryPrice: number | null;
      points: { day: string; equityQuote: number }[];
      totalReturnPct: number | null;
      maxDrawdownPct: number | null;
    };
  };
  chart: {
    levels: number[];
    lowerBound: number;
    upperBound: number;
    closes: { day: string; close: number | null }[];
    fills: { ts: number; side: "BUY" | "SELL"; price: number }[];
  };
}

const DAY_MS = 86_400_000;

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Coverage below which a PAST day's row is treated as not that day's close
 *  (23.3): the process died before the day ended and no later pass could
 *  repair it. Today is always in progress and is never judged by this. */
export const COMPLETE_DAY_COVERAGE = 0.97;

/** A row that can stand for its day's END: today (in progress by nature), a
 *  row with no coverage recorded (REST-built or pre-column), or a row whose
 *  candles cover essentially the whole day. */
function standsForDayEnd(r: DailyStatsRow, today: string): boolean {
  if (r.day >= today) return true;
  if (r.klineCoverage === null) return true;
  return r.klineCoverage >= COMPLETE_DAY_COVERAGE;
}

/** Equity per day, allowing NULL days: the chart breaks the line there. A
 *  past day the process did not see out has a mark at some intraday price,
 *  which is not an end-of-day mark; it becomes a gap rather than a point. */
function equityWithGaps(
  rows: readonly DailyStatsRow[],
  realizedBefore: number,
  today: string,
): { day: string; equityQuote: number | null }[] {
  let realized = realizedBefore;
  return rows.map((r) => {
    realized += r.netQuote;
    const usable = r.inventoryMtmQuote !== null && standsForDayEnd(r, today);
    return { day: r.day, equityQuote: usable ? realized + r.inventoryMtmQuote! : null };
  });
}

/** One row per day. A re-range day can carry a row per generation (the key
 *  is day+generation+source); accumulating both would count that day's
 *  realized PnL twice. Keep the highest generation — the latest computation. */
function oneRowPerDay(rows: readonly DailyStatsRow[]): DailyStatsRow[] {
  const byDay = new Map<string, DailyStatsRow>();
  for (const r of [...rows].sort((a, b) => a.day.localeCompare(b.day) || a.generation - b.generation)) {
    byDay.set(r.day, r);
  }
  return [...byDay.values()];
}

export function buildPerformanceSnapshot(i: PerformanceInputs): PerformanceSnapshot {
  const deduped = oneRowPerDay(i.rows);
  const rows = deduped.slice(-PERFORMANCE_DAYS);
  const today = utcDay(i.nowMs);
  const totalPnl = i.realizedAllQuote + i.unrealizedQuote;
  const cap = i.totalQuoteCapital;

  // ---- 23.2 trailing-7-day KPIs from persisted rows --------------------
  const since7 = utcDay(i.nowMs - 6 * DAY_MS);
  const last7 = rows.filter((r) => r.day >= since7);
  const cycles7d = last7.reduce((s, r) => s + r.cycles, 0);
  const reversals7d = last7.reduce((s, r) => s + r.zigzagReversals, 0);
  const worstInventoryMark7d =
    last7.length > 0 ? Math.min(...last7.map((r) => r.inventoryDrawdownQuote)) : null;
  const budgetPct = (lossQuote: number): number =>
    i.maxUnrealizedLossQuote > 0 ? (Math.max(0, -lossQuote) / i.maxUnrealizedLossQuote) * 100 : 0;

  // ---- 23.6 equity, under Section 22's rules -----------------------------
  // Realized PnL starts from what the run earned BEFORE the first row we
  // hold (`realizedBeforeRowsQuote`) and accumulates over every row, so the
  // curve's level against the zero line is the run's, not the window's; the
  // window itself is the last PERFORMANCE_DAYS. The return baseline (fixes
  // PLAN.md A.1) is the equity of the day BEFORE the window when that day
  // exists and has a usable mark; the carried-in realized PnL alone when no
  // such row exists; and unavailable when the prior row exists but its mark
  // does not — never silently zero.
  const allPoints = equityWithGaps(deduped, i.realizedBeforeRowsQuote, today);
  const windowPoints = allPoints.slice(-rows.length);
  const priorPoint = allPoints[allPoints.length - rows.length - 1];
  const priorRow = deduped[deduped.length - rows.length - 1];
  const baseline: number | null =
    priorPoint === undefined
      ? i.realizedBeforeRowsQuote
      : priorPoint.equityQuote === null
        ? null
        : priorPoint.equityQuote;
  const missingDays = windowPoints.filter((p) => p.equityQuote === null).map((p) => p.day);
  // A partial past day's close is the crash-time price, not the day's.
  const closes = rows.map((r) => ({ day: r.day, close: standsForDayEnd(r, today) ? r.lastClose : null }));
  const baseBuyAndHold = {
    ok: false,
    reason: null as string | null,
    entryPrice: i.entryPrice,
    points: [] as EquityPoint[],
    totalReturnPct: null as number | null,
    maxDrawdownPct: null as number | null,
  };
  let equity: PerformanceSnapshot["equity"];
  if (rows.length > 0 && missingDays.length === 0) {
    const points = windowPoints.map((p) => ({ day: p.day, equityQuote: p.equityQuote! }));
    const last = points.at(-1)!;
    // The origin (the equity the window started FROM) lets the first day's
    // own move count. It is the baseline above when that is known.
    const ra = riskAdjusted(points, cap, 0, baseline === null ? undefined : baseline);
    const alignedCloses = closes.filter((c): c is { day: string; close: number } => c.close !== null);
    const missingCloses = closes.length - alignedCloses.length;
    // The entry price belongs to ONE generation (22.3). A window spanning a
    // re-range has no single market entry to compare against.
    const generations = [...new Set(rows.map((r) => r.generation))];
    const bh =
      generations.length > 1
        ? ({
            ok: false,
            reason: `window spans generations ${generations.join(", ")} — no single market entry to compare against`,
          } as const)
        : missingCloses > 0
          ? ({
              ok: false,
              reason: `no closing price for ${missingCloses} of ${closes.length} day(s)`,
            } as const)
          : buyAndHoldCurve({
              entryPrice: i.entryPrice,
              closes: alignedCloses,
              totalQuoteCapital: cap,
              feePctPerSide: i.feePctPerSide,
            });
    equity = {
      points: windowPoints,
      ok: true,
      reason: null,
      missingDays: [],
      n: ra.n,
      totalReturnPct: cap > 0 && baseline !== null ? ((last.equityQuote - baseline) / cap) * 100 : null,
      maxDrawdown: ra.drawdown,
      sharpe: ra.sharpe,
      sortino: ra.sortino,
      minObs: MIN_OBS,
      disclaimer: DISCLAIMER,
      buyAndHold: bh.ok
        ? (() => {
            // Same span as the bot: from the entry (minus fee) when the window
            // starts at the run's first row, from the prior day's close when
            // it starts mid-run, and from its first close otherwise.
            const priorClose =
              priorRow !== undefined && standsForDayEnd(priorRow, today) ? priorRow.lastClose : null;
            const bhOrigin =
              priorRow === undefined
                ? bh.originEquityQuote
                : priorClose === null
                  ? undefined
                  : bh.units * priorClose - cap;
            const bhRa = riskAdjusted(bh.points, cap, 0, bhOrigin);
            return {
              ...baseBuyAndHold,
              ok: true,
              points: bh.points,
              totalReturnPct: bhRa.totalReturnPct,
              maxDrawdownPct: bhRa.drawdown.pct,
            };
          })()
        : { ...baseBuyAndHold, reason: bh.reason },
    };
  } else {
    const reason =
      rows.length === 0
        ? "no persisted days yet"
        : `${missingDays.length} of ${rows.length} day(s) carry no end-of-day inventory mark`;
    equity = {
      points: windowPoints,
      ok: false,
      reason,
      missingDays,
      n: 0,
      totalReturnPct: null,
      maxDrawdown: null,
      sharpe: { value: null, note: "no equity curve" },
      sortino: { value: null, note: "no equity curve" },
      minObs: MIN_OBS,
      disclaimer: DISCLAIMER,
      buyAndHold: { ...baseBuyAndHold, reason: "no equity curve to compare against" },
    };
  }

  return {
    capturedAtMs: i.nowMs,
    symbol: i.symbol,
    generation: i.generation,
    startedAtMs: i.startedAtMs,
    runDays: i.startedAtMs === null ? null : Math.max(0, (i.nowMs - i.startedAtMs) / DAY_MS),
    totalQuoteCapital: cap,
    headline: {
      totalPnlQuote: totalPnl,
      realizedNetQuote: i.realizedAllQuote,
      unrealizedQuote: i.unrealizedQuote,
      returnOnAllocationPct: cap > 0 ? (totalPnl / cap) * 100 : 0,
      feesAllQuote: i.feesAllQuote,
      feesTodayQuote: i.feesTodayQuote,
      realizedTodayQuote: i.realizedTodayQuote,
      cyclesAll: i.cyclesAll,
      cyclesToday: i.cyclesToday,
      restingBuys: i.restingBuys,
      restingSells: i.restingSells,
      inventoryBase: i.inventoryBase,
    },
    kpis: {
      captureRatio7d: reversals7d > 0 ? cycles7d / reversals7d : null,
      cycles7d,
      reversals7d,
      drawdownBudgetUsedPct: budgetPct(i.unrealizedQuote),
      worstDrawdownBudgetUsedPct7d: worstInventoryMark7d === null ? null : budgetPct(worstInventoryMark7d),
      maxUnrealizedLossQuote: i.maxUnrealizedLossQuote,
    },
    days: rows.slice(-PERFORMANCE_TABLE_DAYS).map((r) => ({
      day: r.day,
      partial: !standsForDayEnd(r, today),
      cycles: r.cycles,
      netQuote: r.netQuote,
      captureRatio: r.captureRatio,
      zigzagReversals: r.zigzagReversals,
      outOfRangePct: r.outOfRangePct,
      gateRedPct: r.gateRedPct,
      inventoryMtmQuote: r.inventoryMtmQuote,
      lastClose: r.lastClose,
    })),
    equity,
    chart: {
      levels: [...i.levels],
      lowerBound: i.lowerBound,
      upperBound: i.upperBound,
      closes,
      fills: i.fills.slice(-PERFORMANCE_FILLS).map((f) => ({ ts: f.ts, side: f.side, price: f.price })),
    },
  };
}
