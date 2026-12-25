// What all bots earned together, next to the same money in BTC, and the loss limit they share
// (BUILD_SPEC.md Amendment 2026-12-25d). Only sums: nothing in here can trade.

import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./config.js";
import { isActive, usd, type TrendState } from "./trendState.js";

const TOTAL_FILE = "bots.json";
const DAY_MS = 86_400_000;
/** All bots stop when together they are down this much on the money they were given. It must be below
 *  the 50% at which one bot stops, or it would never count. */
export const TOTAL_LIMIT = 0.4;
/** Every check is kept this long; before that, the last one of each day. */
const HOURLY_FOR_MS = 3 * DAY_MS;

export interface TotalPoint {
  at: number;
  /** USDT earned (+) or lost (-) by all bots since the first one started. */
  earned: number;
  /** The same if each bot's money had been in BTC for as long as that bot ran. */
  held: number;
}

interface BotResult {
  earned: number;
  held: number;
  /** What it had, and the BTC price, when this count first saw it: normally at its start. Without `from`,
   *  in files from before it was kept, that is the money it was given. */
  from?: number;
  btc: number;
  /** It sold everything and stopped: this result is final. */
  ended: boolean;
}

export interface Total {
  since: number;
  /** One result for every bot there ever was, by coin and start. A bot whose record was replaced keeps
   *  its last one, and none can count twice. */
  bots: Record<string, BotResult>;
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
    `${TOTAL_FILE} is damaged, so the result of all bots is not known. Delete it on the server to begin a new count`,
  );
  let t: Total;
  try {
    t = JSON.parse(text) as Total;
  } catch {
    throw bad;
  }
  const numbers = (...n: unknown[]): boolean => n.every(Number.isFinite);
  // The first format kept no result per bot: a new count begins.
  if (t?.bots === undefined && numbers((t as { own?: unknown } | null)?.own)) return null;
  if (
    !numbers(t?.since) ||
    typeof t.bots !== "object" ||
    t.bots === null ||
    !Object.values(t.bots).every(
      (b) => numbers(b?.earned, b?.held, b?.from ?? 0, b?.btc) && b.btc > 0 && typeof b.ended === "boolean",
    ) ||
    !Array.isArray(t.log) ||
    !t.log.every((p) => numbers(p?.at, p?.earned, p?.held))
  ) {
    throw bad;
  }
  return t;
}

export const saveTotal = (t: Total): void => writeFileAtomic(TOTAL_FILE, `${JSON.stringify(t)}\n`);

const idOf = (s: TrendState): string => `${s.asset}-${s.startedAt}`;
const sum = (x: readonly number[]): number => x.reduce((a, b) => a + b, 0);
const priceOf = (prices: Prices, asset: string): number => {
  const price = prices.get(asset);
  if (!(price !== undefined && price > 0)) throw new Error(`no ${asset} price`);
  return price;
};

/** What one bot has in USDT. Below its stop-loss a coin counts at that price: the order has sold it there,
 *  even if the record does not know yet. The dust of a sold coin counts as nothing. */
export const worth = (s: TrendState, prices: Prices): number =>
  s.cash +
  (isActive(s) && s.coin > 0
    ? s.coin * Math.max(priceOf(prices, s.asset), s.stop === null ? 0 : (s.stopAt ?? 0))
    : 0);

/** The limit of the bots that run now, in USDT, and how much they are down together (negative: up). Bots
 *  that have stopped do not count, sold or not, so a new start is never punished for an old loss. */
export function sharedLimit(
  states: readonly TrendState[],
  prices: Prices,
): { limit: number; down: number; reached: boolean } {
  const running = states.filter((s) => s.stopped === null);
  const limit = TOTAL_LIMIT * sum(running.map((s) => s.money));
  const down = sum(running.map((s) => s.money - worth(s, prices)));
  // An order whose result is unknown may have sold at a better price. Its own check reports it.
  return { limit, down, reached: limit > 0 && down >= limit && !running.some((s) => s.pending) };
}

/** What the bots that run now are worth. */
export const inBots = (states: readonly TrendState[], prices: Prices): number =>
  sum(states.filter(isActive).map((s) => worth(s, prices)));

/** Brings the results of these bots up to date. One it has not seen before begins at zero. */
export function count(t: Total | null, states: readonly TrendState[], prices: Prices, nowMs: number): Total {
  const bots = { ...t?.bots };
  for (const s of states) {
    const old = bots[idOf(s)];
    if (old?.ended) continue;
    const now = priceOf(prices, "BTC");
    const has = worth(s, prices);
    const from = old ? (old.from ?? s.money) : has;
    const btc = old?.btc ?? now;
    bots[idOf(s)] = {
      earned: has - from,
      held: from * (now / btc - 1),
      from,
      btc,
      ended: !isActive(s),
    };
  }
  return { since: t?.since ?? nowMs, bots, log: t?.log ?? [] };
}

/** Every one of these bots has ended, and its final result is counted. */
export const allCounted = (t: Total | null, states: readonly TrendState[]): boolean =>
  states.every((s) => t?.bots[idOf(s)]?.ended);

export function pointOf(t: Total, nowMs: number): TotalPoint {
  const bots = Object.values(t.bots);
  return { at: nowMs, earned: sum(bots.map((b) => b.earned)), held: sum(bots.map((b) => b.held)) };
}

export function withPoint(t: Total, nowMs: number): Total {
  const day = (p: TotalPoint): number => Math.floor(p.at / DAY_MS);
  const log = [...t.log, pointOf(t, nowMs)].filter(
    (p, i, all) =>
      i === 0 || p.at > nowMs - HOURLY_FOR_MS || all[i + 1] === undefined || day(all[i + 1]!) > day(p),
  );
  return { ...t, log };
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
