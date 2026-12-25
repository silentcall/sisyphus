// Which coins could the trend trader trade? (BUILD_SPEC.md Amendment 2026-12-25)
// The numbers come from public Binance candles; an LLM puts them into words and may point at one
// or two. It sees no account, holds no exchange access, and nothing that trades reads its answer.

import type { BinanceRest } from "./binanceRest.js";
import { AVERAGE_DAYS, DAYS_NEEDED, gridSignal, type Signal } from "./gridSignal.js";
import { parseKlines } from "./index.js";
import { askOpenAi, type OpenAiCall } from "./openai.js";
import type { Candle } from "./regime.js";
import { DIP_BUYS, DIP_GAP, isAsset, symbolOf } from "./trendState.js";

const DAY_MS = 86_400_000;
const YEAR = 365;
const LISTED = 10;
/** Today's volume only decides who is looked at; the list itself goes by 30 days. */
const LOOKED_AT = 40;
const MODEL = "gpt-6-luna";
/** A coin that moves less than this a day is a stablecoin or a currency. */
const STABLE_MOVE = 0.006;
/** Gold, and coins that only copy another one's price. */
const COPIES = new Set(["PAXG", "XAUT", "WBTC", "WBETH", "BNSOL"]);
/** One side of a trade: Binance's 0.1% fee and a little for the market order. */
const COST = 0.0015;
const STOP_AT = 0.75;
const STOP_WAIT_DAYS = 7;
export const SCORE_DAYS = 30;

export interface CoinFacts {
  coin: string;
  day: string;
  close: number;
  signal: Signal;
  /** The last close against the 50-day average, as a ratio. */
  gap: number;
  /** USDT traded per day, over 30 days. */
  volume: number;
  /** The usual size of a daily move, over 90 days. */
  move: number;
  /** Over 12 months: the price and the trader's rule after costs, each with its deepest fall from a high. */
  year: number;
  fall: number;
  rule: number;
  ruleFall: number;
  /** The same for a dip buyer. */
  dip: number;
  dipFall: number;
  /** What 1 USDT became over those 12 months, once a week: with the rule, as a dip buyer, and just held. */
  curve: { at: number; rule: number; dip: number; hold: number }[];
}

const mean = (x: readonly number[]): number => x.reduce((a, b) => a + b, 0) / x.length;

/** The trader's own rule on past closed days: what 1 USDT was worth after each of them. The trend bot
 *  buys once with all of it, a dip buyer in up to DIP_BUYS equal parts. */
export function rulePath(closed: readonly Candle[], days = YEAR, parts = 1): number[] {
  const path: number[] = [];
  let [cash, coin, stop, waitUntil, part, buys, last] = [1, 0, 0, 0, 0, 0, 0];
  const buy = (price: number): void => {
    coin += (part / price) * (1 - COST);
    cash -= part;
    buys++;
    last = price;
  };
  const sell = (price: number): void => {
    cash += coin * price * (1 - COST);
    coin = 0;
  };
  for (let i = closed.length - days; i < closed.length; i++) {
    const c = closed[i]!;
    while (coin > 0 && buys < parts && c.low <= last * (1 - DIP_GAP))
      buy(Math.min(c.open, last * (1 - DIP_GAP)));
    if (coin > 0 && c.low <= stop) {
      sell(Math.min(c.open, stop));
      waitUntil = i + STOP_WAIT_DAYS;
    }
    const { signal } = gridSignal(closed.slice(i + 1 - DAYS_NEEDED, i + 1), c.openTime + DAY_MS);
    const running = signal === "START" || signal === "KEEP RUNNING";
    if (coin > 0 && !running) sell(c.close);
    else if (coin === 0 && running && i >= waitUntil) {
      [part, buys] = [cash / parts, 0];
      buy(c.close);
      stop = c.close * STOP_AT;
    }
    path.push(cash + coin * c.close);
  }
  return path;
}

/** The deepest fall from an earlier high, as a negative ratio. */
function deepestFall(values: readonly number[]): number {
  let [high, fall] = [0, 0];
  for (const v of values) {
    high = Math.max(high, v);
    fall = Math.min(fall, v / high - 1);
  }
  return fall;
}

/** Null for a coin that does not belong on the list. `volumes` are USDT per candle. */
export function coinFacts(
  coin: string,
  candles: readonly Candle[],
  volumes: readonly number[],
  nowMs: number,
): CoinFacts | null {
  const closed = candles.filter((c) => c.openTime + DAY_MS <= nowMs);
  if (closed.length < YEAR + DAYS_NEEDED) return null;
  const last = closed.slice(-YEAR);
  const recent = last.slice(-91);
  const move = mean(recent.slice(1).map((c, i) => Math.abs(c.close / recent[i]!.close - 1)));
  if (!(move >= STABLE_MOVE)) return null;
  const s = gridSignal(closed, nowMs);
  const before = closed.at(-1 - YEAR)!;
  const path = rulePath(closed);
  const dips = rulePath(closed, YEAR, DIP_BUYS);
  const curve = last
    .map((c, i) => ({ at: c.openTime + DAY_MS, rule: path[i]!, dip: dips[i]!, hold: c.close / before.close }))
    .filter((_, i) => (YEAR - 1 - i) % 7 === 0);
  return {
    coin,
    day: s.day,
    close: s.close,
    signal: s.signal,
    gap: s.close / s.average - 1,
    volume: mean(volumes.slice(0, closed.length).slice(-30)),
    move,
    year: s.close / before.close - 1,
    fall: deepestFall(last.map((c) => c.close)),
    rule: path.at(-1)! - 1,
    ruleFall: deepestFall([1, ...path]),
    dip: dips.at(-1)! - 1,
    dipFall: deepestFall([1, ...dips]),
    curve: [{ at: before.openTime + DAY_MS, rule: 1, dip: 1, hold: 1 }, ...curve],
  };
}

type Market = Pick<BinanceRest, "publicGet" | "klines">;

/** The most traded coins with their numbers, largest first. Throws when Binance cannot be asked. */
export async function scanCoins(rest: Market, nowMs: number): Promise<CoinFacts[]> {
  const all = (await rest.publicGet("/api/v3/ticker/24hr", { type: "MINI" })) as {
    symbol: string;
    quoteVolume: string;
  }[];
  if (!Array.isArray(all)) throw new Error("unexpected ticker response from Binance");
  const coins = all
    .filter((t) => t.symbol.endsWith("USDT"))
    .map((t) => ({ coin: t.symbol.slice(0, -4), volume: Number(t.quoteVolume) }))
    .filter((t) => isAsset(t.coin) && !COPIES.has(t.coin))
    .sort((a, b) => b.volume - a.volume)
    .slice(0, LOOKED_AT);
  const facts: CoinFacts[] = [];
  for (const { coin } of coins) {
    const raw = await rest.klines(symbolOf(coin), "1d", 500);
    const candles = parseKlines(raw);
    try {
      const f = coinFacts(
        coin,
        candles,
        (raw as unknown[][]).map((r) => Number(r[7])),
        nowMs,
      );
      if (f) facts.push(f);
    } catch {
      // Halted or with days missing: not a coin to offer.
    }
  }
  if (facts.length === 0) throw new Error("no coin could be read from Binance");
  return facts.sort((a, b) => b.volume - a.volume).slice(0, LISTED);
}

export interface CoinPick {
  coin: string;
  why: string;
  risk: string;
}
export interface Analysis {
  summary: string;
  picks: CoinPick[];
}

const INSTRUCTIONS = `You help one person choose a coin for a simple trading program on Binance Spot. They decide; you explain.

The program buys when a coin has closed above its ${AVERAGE_DAYS}-day average two days in a row, sells when it closes below, and has a stop-loss 25% under the buy price. It holds one coin per amount of money and never borrows.

You get today's numbers for the most traded coins. Percentages are over 12 months unless the name says otherwise. "ruleResultPct" is what the program would have made on that coin after costs.

What tests on 17 coins since 2018 showed about picking a coin for this program:
- High trading volume and small daily moves helped a little.
- A strong recent price, or a good recent result of the rule, hardly helped. Do not pick a coin for that.
- BTC alone was hard to beat. A coin that is not clearly as good a choice as BTC is not worth picking.

Pick at most two coins, or none. Pick none when no signal is START or KEEP RUNNING, or when nothing stands out: that is a good answer, not a failure.

Use only the numbers you are given. If you know nothing about recent news, do not guess. Never promise a profit. Write short, plain English for someone who is not a trader: no jargon, at most two sentences for each field.

- summary: what today's list says as a whole, and why you picked these or none.
- why: why this coin, with its numbers.
- risk: the main way this pick could lose money.`;

const text = { type: "string" };
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "picks"],
  properties: {
    summary: text,
    picks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["coin", "why", "risk"],
        properties: { coin: text, why: text, risk: text },
      },
    },
  },
};

/** The answer comes from outside: only coins on the list, at most two, and short texts. */
export function parseAnalysis(answer: string, listed: readonly string[]): Analysis {
  const a = JSON.parse(answer) as { summary?: unknown; picks?: unknown } | null;
  const words = (v: unknown): string => {
    if (typeof v !== "string" || v.trim() === "") throw new Error("the answer is incomplete");
    return v.trim().slice(0, 500);
  };
  if (!Array.isArray(a?.picks) || a.picks.length > 2) throw new Error("the answer has no usable picks");
  const picks = (a.picks as Partial<Record<keyof CoinPick, unknown>>[]).map((p) => {
    const coin = listed.find((c) => c === p?.coin);
    if (coin === undefined) throw new Error("the answer names a coin that is not on the list");
    return { coin, why: words(p.why), risk: words(p.risk) };
  });
  if (new Set(picks.map((p) => p.coin)).size < picks.length) throw new Error("the answer repeats a coin");
  return { summary: words(a.summary), picks };
}

const pct = (r: number): number => Math.round(r * 1000) / 10;

export async function analyse(
  coins: readonly CoinFacts[],
  o: Pick<OpenAiCall, "apiKey" | "store" | "nowMs" | "fetchFn">,
): Promise<Analysis> {
  const input = coins.map((c) => ({
    coin: c.coin,
    signal: c.signal,
    abovePct: pct(c.gap),
    volumeMillionUsdtPerDay: Math.round(c.volume / 1e6),
    usualDailyMovePct: pct(c.move),
    priceChangePct: pct(c.year),
    deepestFallPct: pct(c.fall),
    ruleResultPct: pct(c.rule),
  }));
  const answer = await askOpenAi({
    ...o,
    model: MODEL,
    instructions: INSTRUCTIONS,
    schemaName: "coin_analysis",
    schema: SCHEMA,
    input: JSON.stringify(input),
  }).catch((e: unknown) => {
    throw new Error((e as Error).message.replaceAll(o.apiKey, "[key]").slice(0, 200));
  });
  return parseAnalysis(
    answer,
    coins.map((c) => c.coin),
  );
}

/** A pick the AI made, at the close of `day`, and how it did once SCORE_DAYS have passed. */
export interface PastPick {
  day: string;
  coin: string;
  /** Price change of the coin and of BTC over the same days. */
  after?: { coin: number; btc: number };
}

/** Fill in the results that are due. A coin that cannot be read now is tried again tomorrow. */
export async function followUp(
  rest: Pick<Market, "klines">,
  past: readonly PastPick[],
  nowMs: number,
): Promise<PastPick[]> {
  const change = async (coin: string, day: string): Promise<number> => {
    const from = Date.parse(day);
    const candles = parseKlines(
      await rest.klines(symbolOf(coin), "1d", SCORE_DAYS + 1, from + SCORE_DAYS * DAY_MS),
    ).filter((c) => c.openTime >= from);
    if (candles[0]?.openTime !== from) throw new Error(`no ${coin} prices for ${day}`);
    return candles.at(-1)!.close / candles[0].close - 1; // one that stopped trading counts at its last price
  };
  const next: PastPick[] = [];
  for (const p of past) {
    const due = p.after === undefined && Date.parse(p.day) + (SCORE_DAYS + 1) * DAY_MS <= nowMs;
    const after = due
      ? await Promise.all([change(p.coin, p.day), change("BTC", p.day)]).catch(() => null)
      : null;
    next.push(after === null ? p : { ...p, after: { coin: after[0], btc: after[1] } });
  }
  return next;
}

/** The average over every pick that has a result, or null when none has. */
export function score(past: readonly PastPick[]): { picks: number; coin: number; btc: number } | null {
  const done = past.flatMap((p) => p.after ?? []);
  return done.length === 0
    ? null
    : { picks: done.length, coin: mean(done.map((d) => d.coin)), btc: mean(done.map((d) => d.btc)) };
}
