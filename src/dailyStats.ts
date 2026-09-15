// Daily performance ledger (BUILD_SPEC.md 12.1, step 17): derived metrics for
// one UTC day, computed from existing tables plus that day's 1m klines. Pure
// functions only — the report CLI wires DB rows and REST klines in, and
// persists the result to the daily_stats table (one row per day/generation).
//
// The star metric is the CAPTURE RATIO: cycles completed ÷ zigzag reversals
// the market actually offered at our step that day. It separates "the market
// gave nothing" (low Z — nothing to catch) from "the market gave 12 reversals
// and we caught 4" (our range/step/liveness is the problem).

import { zigzagReversals } from "./scanner.js";
import { gateRedPct, type GateTransition } from "./health.js";

export interface DayKline {
  openTime: number;
  high: number;
  low: number;
  close: number;
}

export interface DayCycle {
  closedAt: number;
  pnlQuote: number;
  feeQuote: number;
  /** createdAt of the cycle's BUY order, or null when the row is gone. */
  buyCreatedAt: number | null;
}

export interface DayFill {
  ts: number; // fill time (order updatedAt — approximation, documented)
  side: "BUY" | "SELL";
  qtyBase: number;
  quote: number; // cumulative quote amount of the fill
  /** Order creation time; buys only need it (fill latency). */
  createdAt?: number;
}

export interface DailyStatsInputs {
  dayStartMs: number;
  /** End of the observed window: min(dayStart + 24h, now). */
  dayEndMs: number;
  cycles: DayCycle[];
  /** FILLED orders of the whole run, in time order — the inventory timeline
   *  needs fills from before the day too (inventory carried overnight). */
  fills: DayFill[];
  gateTransitions: GateTransition[];
  /** That day's 1m klines. */
  klines: DayKline[];
  /** Current grid step as a fraction (e.g. 0.0087), for Z(step). */
  stepFraction: number;
  lowerBound: number;
  upperBound: number;
  totalQuoteCapital: number;
}

export interface DailyStats {
  cycles: number;
  grossQuote: number;
  feeQuote: number;
  netQuote: number;
  medianCycleMin: number | null;
  /** Buy resting time before fill — are our levels competitive? */
  medianFillLatencyMin: number | null;
  gateRedPct: number;
  outOfRangePct: number;
  /** Time-weighted % of totalQuoteCapital deployed as inventory (at cost). */
  inventoryPctTW: number;
  /** Worst intraday mark-to-market on bot-held inventory (≤ 0). */
  inventoryDrawdownQuote: number;
  /** End-of-day unrealized mark on bot-held inventory, signed (22.1). The
   *  equity curve every Section 22 metric is built from is cumulative realized
   *  net PnL PLUS this — realized PnL alone is almost always positive because
   *  the drawdown lives in unsold inventory. `null` means "cannot compute"
   *  (no klines to mark against); it must never be read as "flat". */
  inventoryMtmQuote: number | null;
  /** The day's closing price (last kline close), null with no klines. Stored
   *  so the buy-and-hold and price charts read the ledger (23.3) instead of
   *  refetching klines. */
  lastClose: number | null;
  zigzagReversals: number;
  /** cycles / Z; null when the market offered no reversals to catch. */
  captureRatio: number | null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Inventory (base qty and cost) held at each moment, from the fill stream.
 *  Sells consume cost basis proportionally (average-cost accounting, matching
 *  the risk monitor). */
function inventoryTimeline(fills: readonly DayFill[]): { ts: number; base: number; costQuote: number }[] {
  const points: { ts: number; base: number; costQuote: number }[] = [];
  let base = 0;
  let cost = 0;
  for (const f of [...fills].sort((a, b) => a.ts - b.ts)) {
    if (f.side === "BUY") {
      base += f.qtyBase;
      cost += f.quote;
    } else {
      const frac = base > 0 ? Math.min(1, f.qtyBase / base) : 1;
      cost -= cost * frac;
      base = Math.max(0, base - f.qtyBase);
    }
    points.push({ ts: f.ts, base, costQuote: cost });
  }
  return points;
}

function heldAt(
  points: readonly { ts: number; base: number; costQuote: number }[],
  ts: number,
): { base: number; costQuote: number } {
  let held = { base: 0, costQuote: 0 };
  for (const p of points) {
    if (p.ts > ts) break;
    held = { base: p.base, costQuote: p.costQuote };
  }
  return held;
}

export function computeDailyStats(i: DailyStatsInputs): DailyStats {
  const dayCycles = i.cycles.filter((c) => c.closedAt >= i.dayStartMs && c.closedAt < i.dayEndMs);
  const gross = dayCycles.reduce((s, c) => s + c.pnlQuote + c.feeQuote, 0);
  const fees = dayCycles.reduce((s, c) => s + c.feeQuote, 0);

  const cycleMins = dayCycles
    .filter((c) => c.buyCreatedAt !== null)
    .map((c) => (c.closedAt - c.buyCreatedAt!) / 60_000);

  // Fill latency: BUY fills inside the day, measured from order creation.
  // ts is the order's updatedAt — for a FILLED buy that is the fill time.
  const latencies = i.fills
    .filter((f) => f.side === "BUY" && f.ts >= i.dayStartMs && f.ts < i.dayEndMs && f.createdAt !== undefined)
    .map((f) => (f.ts - f.createdAt!) / 60_000);

  const closes = i.klines.map((k) => k.close);
  const outOfRange = i.klines.filter((k) => k.close < i.lowerBound || k.close > i.upperBound).length;

  // Inventory timeline sampled at each kline: time-weighted deployment and
  // worst mark-to-market against the kline low (conservative). Both series
  // are time-ordered, so one sweep with a cursor into the timeline is
  // O(klines + fills); the previous per-kline scan was O(klines × fills)
  // and this now runs every five minutes inside the trading process (23.3).
  const timeline = inventoryTimeline(i.fills);
  const orderedKlines = [...i.klines].sort((a, b) => a.openTime - b.openTime);
  let weightedCost = 0;
  let worstMtm = 0;
  let cursor = 0;
  let held = { base: 0, costQuote: 0 };
  for (const k of orderedKlines) {
    while (cursor < timeline.length && timeline[cursor]!.ts <= k.openTime) {
      held = { base: timeline[cursor]!.base, costQuote: timeline[cursor]!.costQuote };
      cursor += 1;
    }
    weightedCost += held.costQuote;
    if (held.base > 0) {
      worstMtm = Math.min(worstMtm, held.base * k.low - held.costQuote);
    }
  }
  const inventoryPctTW =
    i.klines.length > 0 && i.totalQuoteCapital > 0
      ? (weightedCost / i.klines.length / i.totalQuoteCapital) * 100
      : 0;

  // End-of-day mark (22.1): inventory held at the close of the observed
  // window, marked at the last kline's close. No klines means no mark price,
  // which is "cannot compute" — NOT zero, which would claim the bot was flat.
  // Held quantity is sampled at dayEndMs while the price comes from the last
  // kline: with a complete 1m series those are the same instant, and with a
  // gappy one a fill after the last candle is marked at a slightly stale
  // price. Including it stale beats excluding inventory the bot really holds,
  // which is the understatement 22.0 exists to prevent.
  const lastClose = i.klines.at(-1)?.close;
  let inventoryMtmQuote: number | null = null;
  if (lastClose !== undefined && lastClose > 0) {
    const endHeld = heldAt(timeline, i.dayEndMs);
    inventoryMtmQuote = endHeld.base > 0 ? endHeld.base * lastClose - endHeld.costQuote : 0;
  }

  const z = closes.length > 1 ? zigzagReversals(closes, i.stepFraction) : 0;

  return {
    cycles: dayCycles.length,
    grossQuote: gross,
    feeQuote: fees,
    netQuote: gross - fees,
    medianCycleMin: median(cycleMins),
    medianFillLatencyMin: median(latencies),
    gateRedPct: gateRedPct(i.gateTransitions, i.dayStartMs, i.dayEndMs),
    outOfRangePct: i.klines.length > 0 ? (outOfRange / i.klines.length) * 100 : 0,
    inventoryPctTW,
    inventoryDrawdownQuote: worstMtm,
    inventoryMtmQuote,
    lastClose: lastClose !== undefined && lastClose > 0 ? lastClose : null,
    zigzagReversals: z,
    captureRatio: z > 0 ? dayCycles.length / z : null,
  };
}
