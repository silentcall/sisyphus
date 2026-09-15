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
  maxDrawdown,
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
  /** Persisted rows for this symbol/source, oldest first, at most ~30. */
  rows: readonly DailyStatsRow[];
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

/** Equity per day, allowing NULL days: the chart breaks the line there. */
function equityWithGaps(rows: readonly DailyStatsRow[]): { day: string; equityQuote: number | null }[] {
  let realized = 0;
  return rows.map((r) => {
    realized += r.netQuote;
    return { day: r.day, equityQuote: r.inventoryMtmQuote === null ? null : realized + r.inventoryMtmQuote };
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
  // Realized PnL accumulates over EVERY persisted row we were given, so the
  // window's first point carries the run's history; the window itself is the
  // last PERFORMANCE_DAYS. The return baseline (fixes PLAN.md A.1) is the
  // equity of the day BEFORE the window when that day exists and has a mark,
  // 0 when the window starts at the run's first row, and unavailable
  // otherwise — never silently zero.
  const allPoints = equityWithGaps(deduped);
  const windowPoints = allPoints.slice(-rows.length);
  const priorPoint = allPoints[allPoints.length - rows.length - 1];
  const baseline: number | null =
    priorPoint === undefined ? 0 : priorPoint.equityQuote === null ? null : priorPoint.equityQuote;
  const missingDays = windowPoints.filter((p) => p.equityQuote === null).map((p) => p.day);
  const closes = rows.map((r) => ({ day: r.day, close: r.lastClose }));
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
    const ra = riskAdjusted(points, cap);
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
        ? {
            ...baseBuyAndHold,
            ok: true,
            points: bh.points,
            totalReturnPct: riskAdjusted(bh.points, cap).totalReturnPct,
            maxDrawdownPct: maxDrawdown(bh.points, cap).pct,
          }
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
