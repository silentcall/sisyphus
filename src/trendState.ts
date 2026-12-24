// What the trend trader remembers between runs (BUILD_SPEC.md Amendment 2026-12-24b).
// Its own file, so the daily signal can show it without loading any trading code.

import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./config.js";

export const TREND_FILE = "trend.json";

export interface TrendState {
  startedAt: number;
  /** USDT the operator gave it; the loss limit is measured against this. */
  money: number;
  /** Its own share of the account. It never spends or sells more than these. */
  cash: number;
  coin: number;
  /** Stop-loss price of the open position; null means nothing is held (at most dust). */
  stopAt: number | null;
  /** Client order id of the stop-loss order resting on Binance. */
  stop: string | null;
  /** A market order that was sent and whose result is not booked yet. */
  pending: { id: string; at: number; day?: string; wait?: true } | null;
  /** Signal day of the last buy: one buy per day at most. */
  boughtDay: string;
  /** After a stop-loss: no new buy before this time. */
  waitUntil: number;
  /** The operator paused new buys. What it holds keeps its stop-loss and is still sold on CLOSE. */
  paused?: boolean;
  /** Why it no longer trades. Only a new `start` clears it. */
  stopped: string | null;
  /** The last warning sent, so an hourly failure is not an hourly message. */
  warned: string;
}

/** Null when it was never started. Throws when damaged: that must not read as "nothing held". */
export function loadTrend(path = TREND_FILE): TrendState | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const bad = new Error(`${TREND_FILE} is damaged: check your BTC and its stop-loss on Binance yourself`);
  let s: TrendState;
  try {
    s = JSON.parse(text) as TrendState;
  } catch {
    throw bad;
  }
  const amount = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const textOrNull = (v: unknown): boolean => v === null || typeof v === "string";
  if (
    typeof s !== "object" ||
    s === null ||
    ![s.startedAt, s.money, s.cash, s.coin, s.waitUntil].every(amount) ||
    !(s.stopAt === null || (amount(s.stopAt) && s.stopAt > 0)) ||
    !textOrNull(s.stop) ||
    !textOrNull(s.stopped) ||
    !(s.pending === null || (typeof s.pending?.id === "string" && amount(s.pending.at))) ||
    !(s.paused === undefined || typeof s.paused === "boolean") ||
    typeof s.boughtDay !== "string" ||
    typeof s.warned !== "string"
  ) {
    throw bad;
  }
  return s;
}

export const saveTrend = (s: TrendState): void =>
  writeFileAtomic(TREND_FILE, `${JSON.stringify(s, null, 2)}\n`);

export function formatTrend(s: TrendState, nowMs: number): string {
  const usd = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return [
    s.stopAt === null
      ? `holds no BTC, ${usd(s.cash)} USDT`
      : `holds ${s.coin.toFixed(8)} BTC, stop-loss ${usd(s.stopAt)}${s.stop === null ? " NOT SET" : ""}`,
    ...(s.pending ? ["an order's result is not known yet"] : []),
    ...(s.waitUntil > nowMs
      ? [`no buy before ${new Date(s.waitUntil).toISOString().slice(0, 16).replace("T", " ")} UTC`]
      : []),
    ...(s.paused ? ["new buys are paused"] : []),
    ...(s.stopped === null ? [] : [`STOPPED: ${s.stopped}`]),
  ].join("; ");
}
