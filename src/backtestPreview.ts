/**
 * Section 24.2: a backtest of the settings typed on the Bot page.
 *
 * Pure pieces only: the request contract the control action validates, and
 * the summary the page is allowed to see. The replay itself runs in
 * backtestWorker.ts on a worker thread. Measured 2026-09-17 over one day: the
 * replay awaits the engine on every tick, so even in-process it did not delay
 * a 50ms timer. The worker is for isolation, not to cure a stall: a 30-day
 * replay is thirty times that work, and on its own thread it shares no CPU
 * time, heap or SQLite handles with the engine that is trading.
 */
import type { BacktestRun } from "./backtest.js";

/** The grid fields a preview may vary. Everything else is the running config. */
export const BACKTEST_FIELDS = Object.freeze([
  "lowerBound",
  "upperBound",
  "numGrids",
  "quotePerOrder",
  "totalQuoteCapital",
] as const);

export type BacktestField = (typeof BACKTEST_FIELDS)[number];

export const BACKTEST_DEFAULT_DAYS = 7;
/** A request can never ask for a replay longer than this. */
export const BACKTEST_MAX_DAYS = 30;
/** One backtest at a time, and not more often than this: it fetches history
 *  over REST, sharing the IP weight budget with the engine. */
export const BACKTEST_COOLDOWN_MS = 2 * 60_000;

export type BacktestRequest =
  | { ok: true; overrides: Partial<Record<BacktestField, number>>; days: number }
  | { ok: false; errors: string[] };

/** Shape-check a request. Config-level rules (spacing, budget, bounds) are
 *  applied by the caller with buildConfig, the same validation startup runs. */
export function parseBacktestRequest(payload: Record<string, unknown>): BacktestRequest {
  const errors: string[] = [];
  const overrides: Partial<Record<BacktestField, number>> = {};
  for (const key of Object.keys(payload)) {
    if (key === "days") continue;
    if (!(BACKTEST_FIELDS as readonly string[]).includes(key)) errors.push(`${key} cannot be backtested`);
  }
  for (const field of BACKTEST_FIELDS) {
    const raw = payload[field];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      errors.push(`${field} must be a number`);
      continue;
    }
    overrides[field] = raw;
  }
  const daysRaw = payload["days"] ?? BACKTEST_DEFAULT_DAYS;
  if (
    typeof daysRaw !== "number" ||
    !Number.isInteger(daysRaw) ||
    daysRaw < 1 ||
    daysRaw > BACKTEST_MAX_DAYS
  ) {
    errors.push(`days must be a whole number from 1 to ${BACKTEST_MAX_DAYS}`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, overrides, days: daysRaw as number };
}

export interface BacktestSummary {
  days: number;
  cycles: number;
  netQuote: number;
  feeQuote: number;
  /** Worst intraday mark on held inventory across the window (≤ 0). */
  worstDrawdownQuote: number;
  outOfRangePct: number;
  gateRedPct: number;
  halted: boolean;
  haltReason: string | null;
}

/** The only fields that leave the worker, by allow-list (rule 11). */
export function summarizeBacktestRun(run: BacktestRun): BacktestSummary {
  const rows = run.rows;
  const mean = (pick: (s: BacktestRun["rows"][number]["stats"]) => number): number =>
    rows.length === 0 ? 0 : rows.reduce((sum, r) => sum + pick(r.stats), 0) / rows.length;
  return {
    days: rows.length,
    cycles: run.cycles,
    netQuote: run.netQuote,
    feeQuote: rows.reduce((sum, r) => sum + r.stats.feeQuote, 0),
    worstDrawdownQuote: Math.min(0, ...rows.map((r) => r.stats.inventoryDrawdownQuote)),
    outOfRangePct: mean((s) => s.outOfRangePct),
    gateRedPct: mean((s) => s.gateRedPct),
    halted: run.halted,
    haltReason: run.haltReason,
  };
}

export type BacktestState =
  | { state: "idle" }
  | { state: "running"; startedAtMs: number; days: number; overrides: Partial<Record<BacktestField, number>> }
  | {
      state: "done";
      startedAtMs: number;
      finishedAtMs: number;
      days: number;
      overrides: Partial<Record<BacktestField, number>>;
      summary: BacktestSummary;
    }
  | {
      state: "failed";
      startedAtMs: number;
      finishedAtMs: number;
      days: number;
      overrides: Partial<Record<BacktestField, number>>;
      error: string;
    };
