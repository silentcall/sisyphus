// What the trend trader remembers between runs (BUILD_SPEC.md Amendments 2026-12-24b and
// 2026-12-25): one record per coin. Its own module, so the daily signal can show it without
// loading any trading code.

import { readdirSync, readFileSync } from "node:fs";

import { writeFileAtomic } from "./config.js";

/** What Binance calls a coin; also keeps a name from the page from becoming a path. */
export const isAsset = (name: string): boolean => /^[A-Z0-9]{1,15}$/.test(name);
export const symbolOf = (asset: string): string => `${asset}USDT`;
/** BTC keeps the name it had before other coins could be chosen. */
export const trendFile = (asset: string): string => (asset === "BTC" ? "trend.json" : `trend-${asset}.json`);

/** Every coin with a record, BTC first. */
export const trendAssets = (): string[] =>
  readdirSync(".")
    .flatMap((f) => (f === "trend.json" ? ["BTC"] : (/^trend-([A-Z0-9]{1,15})\.json$/.exec(f)?.[1] ?? [])))
    .sort((a, b) => Number(b === "BTC") - Number(a === "BTC") || a.localeCompare(b));

export interface TrendState {
  /** The coin it trades, such as BTC. */
  asset: string;
  startedAt: number;
  /** USDT the operator gave it; the loss limit is measured against this. */
  money: number;
  /** Its own share of the account, in USDT and in the coin. It never spends or sells more. */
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
  /** Only a dip buyer has this: the USDT of one buy, how many it made for what it holds, and the price
   *  of the last one. */
  dip?: { part: number; buys: number; last: number };
  /** Why it no longer trades. Only a new `start` clears it. */
  stopped: string | null;
  /** When all bots together last reached their loss limit. A new start keeps it, for the bots that could
   *  not be stopped then. */
  limitAt?: number;
  /** The last warning sent, so an hourly failure is not an hourly message. */
  warned: string;
}

/** Null when it was never started. Throws when damaged: that must not read as "nothing held". */
export function loadTrend(asset: string): TrendState | null {
  let text: string;
  try {
    text = readFileSync(trendFile(asset), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const bad = new Error(
    `${trendFile(asset)} is damaged: check your ${asset} and its stop-loss on Binance yourself`,
  );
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
    (s.asset ?? "BTC") !== asset || // records from before the choice of coin have no name in them
    ![s.startedAt, s.money, s.cash, s.coin, s.waitUntil].every(amount) ||
    !(s.stopAt === null || (amount(s.stopAt) && s.stopAt > 0)) ||
    !textOrNull(s.stop) ||
    !textOrNull(s.stopped) ||
    !(s.pending === null || (typeof s.pending?.id === "string" && amount(s.pending.at))) ||
    !(s.paused === undefined || typeof s.paused === "boolean") ||
    !(s.limitAt === undefined || amount(s.limitAt)) ||
    !(s.dip === undefined || [s.dip?.part, s.dip?.buys, s.dip?.last].every(amount)) ||
    typeof s.boughtDay !== "string" ||
    typeof s.warned !== "string"
  ) {
    throw bad;
  }
  return { ...s, asset };
}

/** A dip buyer makes at most this many buys of equal size, each this far below the last one. */
export const DIP_BUYS = 5;
export const DIP_GAP = 0.04;

/** Still trades, or still has something to sell. */
export const isActive = (s: TrendState): boolean =>
  s.stopped === null || s.stopAt !== null || s.pending !== null;

/** The coins a check or a sale is for. A damaged record counts: nobody knows what it holds. One that
 *  is stopped and empty does not, so a coin that Binance later removes cannot fail every check. */
export const activeAssets = (): string[] =>
  trendAssets().filter((asset) => {
    try {
      return isActive(loadTrend(asset)!);
    } catch {
      return true;
    }
  });

export const saveTrend = (s: TrendState): void =>
  writeFileAtomic(trendFile(s.asset), `${JSON.stringify(s, null, 2)}\n`);

export const usd = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
/** A price needs more digits when one coin costs less than a dollar. */
export const formatPrice = (n: number): string =>
  n >= 10 ? usd(n) : n.toLocaleString("en-US", { maximumSignificantDigits: 5 });
export const formatAmount = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 8 });

/** One sentence for every coin, or null when none was ever started. A damaged record says so in its
 *  own sentence and does not hide the others. */
export function formatTrends(nowMs: number): string | null {
  const all = trendAssets().map((asset) => {
    try {
      return formatTrend(loadTrend(asset)!, nowMs);
    } catch (e) {
      return `cannot read its record: ${(e as Error).message}`;
    }
  });
  return all.length === 0 ? null : all.join(". It ");
}

export function formatTrend(s: TrendState, nowMs: number): string {
  return [
    s.stopAt === null
      ? `holds no ${s.asset}, ${usd(s.cash)} USDT`
      : `holds ${formatAmount(s.coin)} ${s.asset}, stop-loss ${formatPrice(s.stopAt)}${s.stop === null ? " NOT SET" : ""}`,
    ...(s.dip && s.stopAt !== null ? [`${s.dip.buys} of ${DIP_BUYS} buys made`] : []),
    ...(s.pending ? ["an order's result is not known yet"] : []),
    ...(s.waitUntil > nowMs
      ? [`no buy before ${new Date(s.waitUntil).toISOString().slice(0, 16).replace("T", " ")} UTC`]
      : []),
    ...(s.paused ? ["new buys are paused"] : []),
    ...(s.stopped === null ? [] : [`STOPPED: ${s.stopped}`]),
  ].join("; ");
}
