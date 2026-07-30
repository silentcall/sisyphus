// Incumbent pair health H1-H4 (BUILD_SPEC.md Section 11.5). All pure: the
// scan CLI assembles inputs from the DB and klines, so every verdict is
// replayable from its persisted snapshot. Health is an input to rotation,
// never an order action; Layer-2 halts always dominate.

import type { GridBotConfig } from "./config.js";

/**
 * 13.3 trend filter: EMA slope in %/hour over the last hour of 1m closes —
 * the same statistic RegimeGate uses live, recomputed purely from klines so
 * the advisor and Stage B can evaluate it from a scan snapshot. A re-range
 * must aim INTO oscillation, never chase a trend.
 */
export function emaSlopePctPerHour(closes: readonly number[], emaPeriod: number): number {
  const SLOPE_WINDOW_MIN = 60;
  if (closes.length < emaPeriod + SLOPE_WINDOW_MIN) return 0;
  const alpha = 2 / (emaPeriod + 1);
  let ema = closes.slice(0, emaPeriod).reduce((s, c) => s + c, 0) / emaPeriod;
  const history: number[] = [];
  for (let i = emaPeriod; i < closes.length; i++) {
    ema = alpha * closes[i]! + (1 - alpha) * ema;
    history.push(ema);
  }
  const last = history[history.length - 1]!;
  const first = history[Math.max(0, history.length - 1 - SLOPE_WINDOW_MIN)]!;
  const minutes = Math.min(SLOPE_WINDOW_MIN, history.length - 1);
  if (minutes <= 0 || !(first > 0)) return 0;
  return ((last - first) / first) * 100 * (SLOPE_WINDOW_MIN / minutes);
}

/** H1 input: fraction (%) of closes outside [lower, upper]. */
export function outOfRangePct(closes: readonly number[], lower: number, upper: number): number {
  if (closes.length === 0) return 0;
  let out = 0;
  for (const c of closes) if (c < lower || c > upper) out++;
  return (out / closes.length) * 100;
}

/** A Layer-1 gate transition, extracted from the events table. */
export interface GateTransition {
  ts: number;
  red: boolean;
}

/**
 * H3 input: fraction (%) of [windowStartMs, nowMs] spent gate-red, given
 * ordered transitions (include the last one BEFORE the window to seed the
 * initial state; unknown initial state counts as green — optimistic on
 * purpose, H3 should fire on evidence only).
 */
export function gateRedPct(
  transitions: readonly GateTransition[],
  windowStartMs: number,
  nowMs: number,
): number {
  const span = nowMs - windowStartMs;
  if (span <= 0) return 0;
  let red = false;
  let cursor = windowStartMs;
  let redMs = 0;
  for (const t of transitions) {
    if (t.ts <= windowStartMs) {
      red = t.red; // seeds initial state
      continue;
    }
    if (t.ts >= nowMs) break;
    if (red) redMs += t.ts - cursor;
    cursor = t.ts;
    red = t.red;
  }
  if (red) redMs += nowMs - cursor;
  return (redMs / span) * 100;
}

export interface HealthInputs {
  /** H1: last-24h 1m closes and the configured range. */
  closes24h: readonly number[];
  lowerBound: number;
  upperBound: number;
  /** H2: completed cycles in the trailing 72 h, and how long this pair has been deployed. */
  cyclesLast72h: number;
  tenureHours: number;
  /** H3: precomputed via gateRedPct(). */
  gateRedPct24h: number;
  /** H4: current unrealized PnL (negative = loss) and when the near-halt state was first seen. */
  unrealizedPnlQuote: number;
  nearHaltSinceMs: number | null;
  nowMs: number;
}

export interface HealthVerdict {
  unhealthy: boolean;
  /** One human-readable line per firing rule, H-numbered for the scan output. */
  reasons: string[];
  /** True when the current unrealized loss is at/beyond the near-halt line (caller persists first-seen). */
  nearHaltNow: boolean;
}

const H4_SUSTAIN_HOURS = 12;

export function evaluateHealth(
  i: HealthInputs,
  cfg: Pick<
    GridBotConfig,
    | "unhealthyOutOfRangePct"
    | "starvationCyclesPerDay"
    | "unhealthyGateRedPct"
    | "nearHaltUnrealizedPct"
    | "maxUnrealizedLossQuote"
  >,
): HealthVerdict {
  const reasons: string[] = [];

  const h1 = outOfRangePct(i.closes24h, i.lowerBound, i.upperBound);
  if (h1 > cfg.unhealthyOutOfRangePct) {
    reasons.push(`H1 out of range ${h1.toFixed(0)}% of last 24h (max ${cfg.unhealthyOutOfRangePct}%)`);
  }

  const cyclesPerDay = i.cyclesLast72h / 3;
  if (i.tenureHours >= 72 && cyclesPerDay < cfg.starvationCyclesPerDay) {
    reasons.push(
      `H2 starvation: ${cyclesPerDay.toFixed(2)} cycles/day over 72h (min ${cfg.starvationCyclesPerDay})`,
    );
  }

  if (i.gateRedPct24h > cfg.unhealthyGateRedPct) {
    reasons.push(`H3 gate red ${i.gateRedPct24h.toFixed(0)}% of last 24h (max ${cfg.unhealthyGateRedPct}%)`);
  }

  const nearHaltLine = -(cfg.nearHaltUnrealizedPct / 100) * cfg.maxUnrealizedLossQuote;
  const nearHaltNow = i.unrealizedPnlQuote <= nearHaltLine;
  if (
    nearHaltNow &&
    i.nearHaltSinceMs !== null &&
    i.nowMs - i.nearHaltSinceMs >= H4_SUSTAIN_HOURS * 3_600_000
  ) {
    reasons.push(
      `H4 near-halt: unrealized ${i.unrealizedPnlQuote.toFixed(2)} at/beyond ` +
        `${cfg.nearHaltUnrealizedPct}% of the -${cfg.maxUnrealizedLossQuote} halt for 12h+`,
    );
  }

  return { unhealthy: reasons.length > 0, reasons, nearHaltNow };
}
