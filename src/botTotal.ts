// What all bots earned together, next to the same money in BTC, and the loss limit they share
// (BUILD_SPEC.md Amendment 2026-12-25c). Only sums: nothing in here can trade.

import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./config.js";
import { isActive, usd, type TrendState } from "./trendState.js";

const TOTAL_FILE = "bots.json";
const DAY_MS = 86_400_000;
/** All bots stop at this loss. In tests on 1 to 3 coins since 2018 it was reached in 1 to 7 of 100
 *  12-month periods. It must be below the 50% at which one bot stops, or it would never count. */
export const TOTAL_LIMIT = 0.4;
/** Every check is kept this long; before that, the last one of each day. */
const HOURLY_FOR_MS = 3 * DAY_MS;

export interface TotalPoint {
  at: number;
  /** USDT earned (+) or lost (-) since the count began. */
  earned: number;
  /** The same for the operator's money, had it bought BTC instead. */
  held: number;
}

export interface Total {
  since: number;
  /** The most of the operator's own money that was in the bots at once. Money the bots earned does not count. */
  own: number;
  /** The BTC that `own` would have bought, each part at the price of its day. */
  btc: number;
  /** Results that are no longer in a record, because a new start replaced it. */
  past: number;
  /** When the shared limit was reached. The next start then begins a new count. */
  limitAt: number | null;
  log: TotalPoint[];
}

export type Prices = ReadonlyMap<string, number>;

/** Null before the first start. Throws when damaged: losses must not be forgotten silently. */
export function loadTotal(): Total | null {
  let text: string;
  try {
    text = readFileSync(TOTAL_FILE, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const bad = new Error(
    `${TOTAL_FILE} is damaged, so the shared loss limit does not work. Delete it on the server to begin a new count`,
  );
  let t: Total;
  try {
    t = JSON.parse(text) as Total;
  } catch {
    throw bad;
  }
  if (
    typeof t !== "object" ||
    t === null ||
    ![t.since, t.own, t.btc].every((n) => Number.isFinite(n) && n > 0) ||
    !Number.isFinite(t.past) ||
    !(t.limitAt === null || Number.isFinite(t.limitAt)) ||
    !Array.isArray(t.log) ||
    !t.log.every((p) => [p?.at, p?.earned, p?.held].every(Number.isFinite))
  ) {
    throw bad;
  }
  return t;
}

export const saveTotal = (t: Total): void => writeFileAtomic(TOTAL_FILE, `${JSON.stringify(t)}\n`);

const priceOf = (prices: Prices, asset: string): number => {
  const price = prices.get(asset);
  if (!(price !== undefined && price > 0)) throw new Error(`no ${asset} price`);
  return price;
};
const sum = (x: readonly number[]): number => x.reduce((a, b) => a + b, 0);

/** The dust that is left of a sold coin is not worth a price that Binance may no longer have. */
const worth = (s: TrendState, prices: Prices): number =>
  s.cash + (isActive(s) && s.coin > 0 ? s.coin * priceOf(prices, s.asset) : 0);
const results = (states: readonly TrendState[], prices: Prices): number =>
  sum(states.map((s) => worth(s, prices) - s.money));
/** What the bots that still trade or hold something are worth. */
export const inBots = (states: readonly TrendState[], prices: Prices): number =>
  sum(states.filter(isActive).map((s) => worth(s, prices)));

export function pointNow(t: Total, states: readonly TrendState[], prices: Prices, nowMs: number): TotalPoint {
  return {
    at: nowMs,
    earned: t.past + results(states, prices),
    held: t.btc * priceOf(prices, "BTC") - t.own,
  };
}

export function withPoint(t: Total, point: TotalPoint): Total {
  const day = (p: TotalPoint): number => Math.floor(p.at / DAY_MS);
  const log = [...t.log, point].filter(
    (p, i, all) =>
      i === 0 || p.at > point.at - HOURLY_FOR_MS || all[i + 1] === undefined || day(all[i + 1]!) > day(p),
  );
  return { ...t, log };
}

export const limitReached = (t: Total, p: TotalPoint): boolean =>
  t.limitAt !== null || p.earned <= -t.own * TOTAL_LIMIT;

/** The count after a start: `before` and `after` are all records without and with it. What was earned
 *  stays, unless nothing was counted yet or the limit was reached: then a new count begins. */
export function countStart(
  t: Total | null,
  before: readonly TrendState[],
  after: readonly TrendState[],
  prices: Prices,
  nowMs: number,
): Total {
  const old = t?.limitAt === null ? t : null;
  const earned = old === null ? 0 : old.past + results(before, prices);
  const own = Math.max(old?.own ?? 0, inBots(after, prices) - earned);
  const next: Total = {
    since: old?.since ?? nowMs,
    own,
    btc: (old?.btc ?? 0) + (own - (old?.own ?? 0)) / priceOf(prices, "BTC"),
    past: earned - results(after, prices),
    limitAt: null,
    log: old?.log ?? [],
  };
  return withPoint(next, pointNow(next, after, prices, nowMs));
}

/** One sentence for the daily message, or null when nothing was counted yet. */
export function formatTotal(t: Total | null): string | null {
  const p = t?.log.at(-1);
  if (!t || !p) return null;
  const moved = (n: number): string => `${n < 0 ? "lost" : "earned"} ${usd(Math.abs(n))} USDT`;
  return (
    `Together the bots ${moved(p.earned)} since ${new Date(t.since).toISOString().slice(0, 10)}; ` +
    `the same money in BTC would have ${moved(p.held)}`
  );
}
