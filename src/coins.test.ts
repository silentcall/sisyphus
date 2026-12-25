import { test } from "node:test";
import assert from "node:assert/strict";

import { analyse, coinFacts, followUp, parseAnalysis, rulePath, score, type CoinFacts } from "./coins.js";
import type { Candle } from "./regime.js";
import { GridStore } from "./state.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);
const candle = (i: number, close: number, low = close, open = close): Candle => ({
  openTime: T0 + i * DAY,
  open,
  high: Math.max(open, close),
  low,
  close,
});
const NET = (1 - 0.0015) ** 2; // a buy and a sale
const ruleResult = (closed: readonly Candle[], days: number) => rulePath(closed, days).at(-1)! - 1;

test("coins: the rule buys after two closes above, sells below, and pays its costs", () => {
  // 52 flat days, up for five days, then below the average.
  const path = [...Array<number>(52).fill(100), 110, 120, 130, 140, 150, 90, 90];
  const closed = path.map((c, i) => candle(i, c));
  assert.ok(Math.abs(ruleResult(closed, 7) - ((90 / 120) * NET - 1)) < 1e-9, "in at 120, out at 90");
  assert.equal(ruleResult(closed.slice(0, 53), 1), 0, "one close above is not enough");
});

test("coins: the stop-loss sells at its price, or at the open below it, and then waits 7 days", () => {
  const up = Array.from({ length: 14 }, (_, i) => 110 + i);
  const path = [...Array<number>(52).fill(100), ...up];
  const at = (low: number, open: number) =>
    ruleResult(
      path.map((c, i) => (i === 54 ? candle(i, c, low, open) : candle(i, c))),
      14,
    );
  // Bought at 111 on day 53, stop 83.25 on day 54, back in at the close of day 61 (119), last close 123.
  const back = (1 - 0.0015) * (123 / 119);
  assert.ok(Math.abs(at(80, 111) - ((83.25 / 111) * NET * back - 1)) < 1e-9);
  assert.ok(Math.abs(at(70, 75) - ((75 / 111) * NET * back - 1)) < 1e-9, "a gap sells at the open");
});

test("coins: a dip buyer buys equal parts, each 4% below the last, and sells them together", () => {
  const path = [...Array<number>(52).fill(100), 110, 120, 125, 90];
  // In at 120 on day 53, once more at the last day's gap to 90, where all is sold. The day after it falls to 111, which reaches 115.2 but not 110.592.
  const closed = path.map((c, i) => (i === 54 ? candle(i, c, 111, 121) : candle(i, c)));
  const coin = (0.2 / 120 + 0.2 / 115.2 + 0.2 / 90) * (1 - 0.0015);
  assert.ok(Math.abs(rulePath(closed, 4, 5).at(-1)! - (0.4 + coin * 90 * (1 - 0.0015))) < 1e-9);
});

test("coins: young coins and stablecoins are no choice; the open day never counts", () => {
  const now = T0 + 500 * DAY + 1000;
  const make = (n: number, swing: number) =>
    Array.from({ length: n + 1 }, (_, i) => candle(500 - n + i, i === n ? 9999 : 100 + (i % 2) * swing));
  const facts = (n: number, swing: number) => {
    const c = make(n, swing);
    return coinFacts(
      "ETH",
      c,
      c.map((_, i) => (i === n ? 1e12 : 5e6)),
      now,
    );
  };
  assert.equal(facts(416, 5), null);
  assert.equal(facts(499, 0.1), null);
  const f = facts(499, 5)!;
  assert.equal(f.volume, 5e6);
  assert.ok(f.close <= 105 && f.fall > -0.06);
  assert.equal(f.curve.length, 54, "the start and 53 weeks, today included");
  assert.deepEqual(f.curve[0], { at: T0 + 135 * DAY, rule: 1, dip: 1, hold: 1 });
  const last = f.curve.at(-1)!;
  assert.equal(last.at, T0 + 500 * DAY);
  assert.ok(Math.abs(last.hold - 1 - f.year) < 1e-12 && Math.abs(last.rule - 1 - f.rule) < 1e-12);
  assert.ok(f.ruleFall <= 0 && f.ruleFall > -0.2);
  assert.throws(() => {
    const c = make(499, 5).slice(0, -5); // trading stopped days ago
    coinFacts(
      "ETH",
      c,
      c.map(() => 1),
      now,
    );
  }, /missing, late/);
});

test("coins: only a complete answer about listed coins is accepted", () => {
  const pick = (coin: unknown, why: unknown = "w") => ({ coin, why, risk: "r" });
  const parse = (picks: unknown, summary: unknown = "s") =>
    parseAnalysis(JSON.stringify({ summary, picks }), ["BTC", "ETH", "SOL"]);
  assert.deepEqual(parse([]).picks, []);
  assert.equal(parse([pick("ETH", "x".repeat(900))]).picks[0]!.why.length, 500);
  for (const bad of [
    [pick("DOGE")],
    [pick("ETH"), pick("ETH")],
    [pick("ETH"), pick("BTC"), pick("SOL")],
    [pick("ETH", 5)],
    [null],
    "ETH",
    undefined,
  ]) {
    assert.throws(() => parse(bad), JSON.stringify(bad));
  }
  assert.throws(() => parse([], ""));
  assert.throws(() => parseAnalysis("null", []));
});

const fact: CoinFacts = {
  coin: "ETH",
  day: "2026-12-23",
  close: 1,
  signal: "WAIT",
  gap: 0.1,
  volume: 5e8,
  move: 0.02,
  year: 0.5,
  fall: -0.4,
  rule: 0.2,
  ruleFall: -0.1,
  dip: 0,
  dipFall: 0,
  curve: [],
};

test("coins: the AI gets the list's numbers only, within the cap, and the key never leaks", async () => {
  const store = new GridStore(":memory:");
  let sent = "";
  const ask = (reply: () => Response | Promise<Response>) =>
    analyse([fact], {
      apiKey: "sk-secret",
      store,
      nowMs: Date.UTC(2026, 11, 24),
      fetchFn: async (_url, init) => {
        sent = init!.body as string;
        return reply();
      },
    });
  const answer = JSON.stringify({ summary: "s", picks: [{ coin: "ETH", why: "w", risk: "r" }] });
  const ok = () =>
    Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: answer }] }],
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
    });
  assert.equal((await ask(ok)).picks[0]!.coin, "ETH");
  const { input } = JSON.parse(sent) as { input: string };
  assert.deepEqual(Object.keys((JSON.parse(input) as object[])[0]!), [
    "coin",
    "signal",
    "abovePct",
    "volumeMillionUsdtPerDay",
    "usualDailyMovePct",
    "priceChangePct",
    "deepestFallPct",
    "ruleResultPct",
  ]);
  const { monthUsd } = JSON.parse(store.getMeta("agentSpend")!) as { monthUsd: number };
  assert.ok(Math.abs(monthUsd - 0.6) < 1e-9, "settled at the real cost");
  await assert.rejects(
    ask(() => {
      throw new Error("bad header Bearer sk-secret");
    }),
    /bad header Bearer \[key\]/,
  );
  store.setMeta("agentSpend", JSON.stringify({ month: "2026-12", monthUsd: 4.999, totalUsd: 5 }));
  sent = "";
  await assert.rejects(ask(ok), /spending cap/);
  assert.equal(sent, "", "nothing is sent once the cap is reached");
});

test("coins: picks are compared with BTC after 30 days, once, and a lost coin is left open", async () => {
  let asked = 0;
  const rest = {
    klines: async (symbol: string, _i: string, limit: number, end?: number) => {
      asked++;
      if (symbol === "GONEUSDT") throw new Error("Invalid symbol");
      const [from, to] = symbol === "ETHUSDT" ? [100, 130] : [100, 110];
      return Array.from({ length: limit }, (_, i) => {
        const p = String(i === 0 ? from : i === limit - 1 ? to : 1);
        return [end! - (limit - 1 - i) * DAY, p, p, p, p];
      });
    },
  };
  const day = "2025-01-10";
  const past = [
    { day, coin: "ETH" },
    { day, coin: "GONE" },
  ];
  const at = Date.parse(day);
  assert.equal(score(await followUp(rest, past, at + 31 * DAY - 1)), null);
  assert.equal(asked, 0, "not due yet");
  const done = await followUp(rest, past, at + 31 * DAY);
  const s = score(done)!;
  assert.equal(s.picks, 1);
  assert.ok(Math.abs(s.coin - 0.3) < 1e-9 && Math.abs(s.btc - 0.1) < 1e-9);
  asked = 0;
  await followUp(rest, done.slice(0, 1), at + 99 * DAY);
  assert.equal(asked, 0, "a result is kept");
});
