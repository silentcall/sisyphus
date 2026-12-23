import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, checkAgentSetup, parseDecision } from "./agent.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { fanOut, parseMatrix, startInstance, type LabInstance, type LabVariant } from "./lab.js";
import type { Candle } from "./regime.js";
import {
  luckRange,
  openTrial,
  trialVerdict,
  type TrialResult,
  type TrialSummary,
  type TrialVariant,
} from "./trial.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 0, 4, 1, 0); // one hour into a six-hour slot
const P0 = 50_000;
const KEY = "sk-test-SECRET";

const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  filters: [
    { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "1000000", tickSize: "0.01" },
    { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" },
    { filterType: "NOTIONAL", minNotional: "5" },
  ],
});
const BASE_RAW = {
  useTestnet: false,
  symbol: "BTCUSDT",
  lowerBound: 0,
  upperBound: 0,
  numGrids: 10,
  quotePerOrder: 10,
  totalQuoteCapital: 120,
};
const WIDE: LabVariant = { label: "wide", overrides: {}, halfWidthPct: 20 };
const AGENT: LabVariant = { ...WIDE, label: "agent", agentModel: "gpt-6-luna" };

const candle = (closeMs: number, price: number, wiggle = 5): Candle => ({
  openTime: closeMs - MIN,
  open: price,
  high: price + wiggle,
  low: price - wiggle,
  close: price + (Math.round(closeMs / MIN) % 2 === 0 ? wiggle : -wiggle),
});

/** A trial on disk that can be driven, stopped and reopened. */
class Rig {
  readonly dir = mkdtempSync(join(tmpdir(), "gridbot-trial-"));
  now = T0;
  price = P0;
  instances: LabInstance[] = [];
  trials: TrialVariant[] = [];
  readonly variants: LabVariant[];
  constructor(variants: LabVariant[]) {
    this.variants = variants;
  }
  open(variants = this.variants): void {
    this.instances = [];
    this.trials = openTrial({
      variants,
      instances: this.instances,
      price: this.price,
      closes24h: Array.from({ length: 1440 }, (_, n) => candle(this.now - n * MIN, this.price).close),
      nowMs: this.now,
      baseRaw: BASE_RAW,
      filters: FILTERS,
      seedCandles: Array.from({ length: 500 }, (_, n) => candle(this.now - (500 - n) * MIN, this.price)),
      onEvent: () => {},
      dbPathFor: (label) => join(this.dir, `${label}.db`),
      nowFn: () => this.now,
    });
  }
  async start(): Promise<void> {
    this.open();
    for (const t of this.trials) t.onBook(this.price, this.price + 1);
    for (const i of this.instances) await startInstance(i, this.price, this.price + 1);
  }
  async tick(price: number): Promise<void> {
    this.price = price;
    for (const t of this.trials) t.onBook(price, price + 1);
    fanOut(this.instances).onBookTicker(price, price + 1);
    await this.settle();
  }
  /** One closed minute; `wholeHour` lands it on the hourly re-centre check. */
  async minute(wholeHour = false): Promise<void> {
    this.now = wholeHour ? Math.ceil((this.now + 1) / HOUR) * HOUR : this.now + MIN;
    const c = candle(this.now, this.price);
    fanOut(this.instances).onCandleClose(c);
    await this.settle();
    for (const t of this.trials) await t.onCandle(c, this.now);
    await this.settle();
  }
  async settle(): Promise<void> {
    for (const i of this.instances) await i.engine.runExclusive(async () => {});
  }
  close(): void {
    for (const i of this.instances) i.store.close();
  }
}

const open = (i: LabInstance, side: "BUY" | "SELL"): { price: string }[] =>
  i.store.openOrders().filter((o) => o.side === side);

/** Holds one lot bought at 48,000, with its SELL resting at 50,000. */
async function holdingOneLot(variant = WIDE): Promise<{ rig: Rig; t: TrialVariant }> {
  const rig = new Rig([variant]);
  await rig.start();
  await rig.tick(P0);
  await rig.tick(48_500);
  await rig.tick(47_900); // ±20% steps are 2,000 apart: fills the 48,000 buy only
  const t = rig.trials[0]!;
  assert.equal(t.instance.store.filledOrders().length, 1);
  assert.deepEqual(
    open(t.instance, "SELL").map((o) => Number(o.price)),
    [50_000],
  );
  return { rig, t };
}

test("trial: held coin keeps exactly one SELL across a restart, a range change and a pause", async () => {
  const { rig, t } = await holdingOneLot();
  const oneSell = (trial: TrialVariant, what: string): void => {
    const sells = open(trial.instance, "SELL");
    assert.equal(sells.length, 1, `${what}: exactly one SELL`);
    assert.ok(Number(sells[0]!.price) > 48_000 * 1.001, `${what}: never offered below cost`);
    assert.equal(trial.instance.store.pendingPairs().length, 0, `${what}: no second claim on the lot`);
  };

  rig.close();
  await rig.start();
  const reopened = rig.trials[0]!;
  await rig.tick(47_900);
  oneSell(reopened, "restart");
  assert.notEqual(reopened, t);

  assert.deepEqual(await reopened.recentre(8, "agent", rig.now), { applied: true, why: "" });
  await rig.tick(47_901);
  oneSell(reopened, "range change");
  assert.equal(reopened.instance.config.upperBound, 51_732.54, "8% above the 47,900.5 mid price");

  assert.deepEqual(await reopened.pauseBuys(), { applied: true, why: "" });
  await rig.tick(47_900);
  oneSell(reopened, "pause");
  assert.equal(open(reopened.instance, "BUY").length, 0, "a pause leaves no resting buys");
  const filled = reopened.instance.store.filledOrders().length;
  await rig.tick(46_000);
  assert.equal(reopened.instance.store.filledOrders().length, filled, "nothing can be bought while paused");
  await rig.tick(51_000);
  assert.equal(reopened.instance.store.realizedSince(0).cycles, 1, "held coin still sells while paused");

  // The pause and the new width survive a restart, and lifting it re-arms.
  rig.price = 48_500;
  rig.close();
  await rig.start();
  const again = rig.trials[0]!;
  await rig.tick(48_500);
  await rig.minute();
  assert.equal(again.state.halfWidthPct, 8);
  assert.equal(open(again.instance, "BUY").length, 0);
  assert.deepEqual(await again.resumeBuys(), { applied: true, why: "" });
  await rig.minute();
  assert.ok(open(again.instance, "BUY").length > 0, "resuming re-arms at the next candle");
  rig.close();
});

test("trial: a lot the new range cannot sell at a profit is held, not sold", async () => {
  const { rig, t } = await holdingOneLot();
  await rig.tick(39_000);
  // RR5 refuses this for a real request, so drive the rebuild the way a restart would.
  const state = { ...t.state, halfWidthPct: 8, lowerBound: 35_880, upperBound: 42_120 };
  t.instance.store.setMeta("trialState", JSON.stringify(state));
  rig.close();
  await rig.start();
  await rig.tick(39_001);
  const held = rig.trials[0]!.instance.store.pendingPairs();
  assert.ok(held.length > 0, "the 48,000 lot is still owed a SELL");
  for (const o of open(rig.trials[0]!.instance, "SELL")) assert.ok(Number(o.price) > 40_000);
  rig.close();
});

test("trial: the rules re-centre after a day out of range; the agent cannot bypass RR3 to RR6", async () => {
  const rig = new Rig([WIDE]);
  await rig.start();
  const t = rig.trials[0]!;
  await rig.minute(true);
  assert.equal(t.state.reranges.length, 0, "in range: no automatic re-centre");

  rig.price = 65_000;
  rig.close();
  await rig.start(); // seeded with a day of closes at 65,000, above the 60,000 top
  const out = rig.trials[0]!;
  await rig.tick(65_000);
  assert.equal(open(out.instance, "BUY").length, 0, "out of range at startup: buys paused");
  await rig.minute(true);
  assert.equal(out.state.reranges.length, 1);
  assert.ok(Math.abs(out.instance.config.upperBound - 78_000.6) < 0.02);
  assert.ok(open(out.instance, "BUY").length > 0);

  const refused = await out.recentre(12, "agent", rig.now + 47 * HOUR);
  assert.equal(refused.applied, false);
  assert.match(refused.why, /RR3 dwell/);
  assert.equal(out.state.halfWidthPct, 20);
  assert.equal((await out.recentre(12, "agent", rig.now + 49 * HOUR)).applied, true);
  rig.close();
});

test("trial: a price that crosses orders during a rebuild fills nothing in the old or the new grid", async () => {
  const { rig, t } = await holdingOneLot();
  const fills = (): number =>
    t.instance.store.eventsByKind("shadow", 1000).filter((e) => e.message.startsWith("SHADOW fill")).length;
  assert.equal(fills(), 1);
  const pausing = t.pauseBuys();
  await Promise.resolve(); // the rebuild has begun and is waiting on the engine queue
  fanOut(rig.instances).onBookTicker(41_000, 41_001);
  assert.equal((await pausing).applied, true);
  assert.equal(fills(), 1);
  assert.equal(t.instance.store.filledOrders().length, 1);
  rig.close();
});

test("trial: every fill pays its fee, also after a rebuild and a restart", async () => {
  const { rig, t } = await holdingOneLot();
  const fees = (): number[] => rig.trials[0]!.instance.store.filledOrders().map((o) => o.feeQuote);
  await t.recentre(20, "agent", rig.now);
  await rig.tick(47_800);
  await rig.tick(42_000);
  const afterRebuild = fees().length;
  assert.ok(afterRebuild > 1);
  rig.close();
  await rig.start();
  await rig.tick(42_000);
  await rig.tick(39_000);
  await rig.tick(60_000);
  assert.ok(fees().length > afterRebuild);
  assert.ok(
    fees().every((fee) => fee > 0),
    `a fill without its fee: ${fees().join(", ")}`,
  );
  rig.close();
});

test("trial: a loss halt is final, and a rebuild is not a halt", async () => {
  const { rig, t } = await holdingOneLot();
  assert.equal((await t.pauseBuys()).applied, true);
  assert.equal(t.halted, false, "a rebuild must not end the variant");
  await t.instance.engine.haltNow("unrealized loss breaches the limit");
  rig.close();
  await rig.start();
  const after = rig.trials[0]!;
  assert.equal(after.halted, true);
  await rig.tick(47_900);
  await rig.minute(true);
  assert.equal(after.instance.store.openOrders().length, 0);
  assert.deepEqual(await after.recentre(8, "agent", rig.now), { applied: false, why: "halted" });
  // Still valued at the market price to the end.
  const equity = JSON.parse(after.instance.store.getMeta("trialEquity")!) as { pnl: number; atMs: number };
  assert.equal(equity.atMs, rig.now);
  assert.ok(equity.pnl < 0);
  rig.close();
});

test("trial: checkpoints are frozen once, and the trial refuses a changed or partial definition", async () => {
  const rig = new Rig([{ ...WIDE, label: "rules", halfWidthPct: 8 }, WIDE]);
  await rig.start();
  const { store } = rig.trials[1]!.instance;
  rig.now = T0 + 89 * DAY;
  await rig.minute();
  assert.equal(store.getMeta("trialResult90"), undefined);
  rig.now = T0 + 90 * DAY;
  await rig.minute();
  const frozen = store.getMeta("trialResult90");
  assert.ok(frozen);
  assert.equal(store.getMeta("trialResult120"), undefined);
  await rig.minute();
  const daily = JSON.parse(store.getMeta("trialDaily")!) as [number, number][];
  assert.deepEqual(
    daily.map(([day]) => day),
    [89, 90],
    "one profit reading a day",
  );
  await rig.tick(45_000);
  await rig.minute();
  assert.equal(store.getMeta("trialResult90"), frozen);
  rig.close();

  assert.throws(() => rig.open([{ ...WIDE, halfWidthPct: 12 }]), /not from this trial definition/);
  assert.throws(() => rig.open([...rig.variants, AGENT]), /did not start together/);
  assert.throws(
    () => rig.open([WIDE, { ...AGENT, overrides: { totalQuoteCapital: 200 } }]),
    /must share capital/,
  );
});

test("trial verdict: day 90, one extension to 120, and every pass condition", () => {
  const row = (label: string, r90?: Partial<TrialResult>, r120?: Partial<TrialResult>): TrialSummary => {
    const full = (r?: Partial<TrialResult>): TrialResult | undefined =>
      r && { pnl: 0, maxDrawdown: 5, cycles: 30, apiCostUsd: 0, ...r };
    return {
      label,
      agent: label === "agent",
      startedAtMs: 0,
      widthPct: 20,
      reranges: 0,
      halt: undefined,
      now: full({})!,
      checkpoints: [full(r90), full(r120)],
      calls: { total: 0, failed: 0, refused: 0 },
      daily: [],
    };
  };
  const verdict = (...rows: TrialSummary[]): string => trialVerdict(rows).join("\n");
  assert.match(verdict(row("rules"), row("wide")), /read at day 90/);
  assert.match(verdict(row("rules", {}), row("wide", { pnl: 2 })), /day 90: wide PASSES/);
  assert.match(verdict(row("rules", {}), row("wide", { pnl: 2, maxDrawdown: 6 })), /wide does not pass/);
  const few = { pnl: 2, cycles: 29 };
  assert.match(verdict(row("rules", {}), row("wide", few)), /no verdict yet: the result is read at day 120/);
  assert.match(verdict(row("rules", {}, {}), row("wide", few, { pnl: 2 })), /day 120: wide PASSES/);
  assert.match(verdict(row("rules", {}, {}), row("wide", few, few)), /no result/);
  // The agent must win after its API cost.
  const wide = row("wide", { pnl: 2 });
  assert.match(verdict(row("rules", {}), wide, row("agent", { pnl: 29, apiCostUsd: 26 })), /agent PASSES/);
  assert.match(
    verdict(row("rules", {}), wide, row("agent", { pnl: 28, apiCostUsd: 27 })),
    /agent does not pass/,
  );
});

test("trial: the report says whether a profit gap could be luck", () => {
  const series = (step: (day: number) => number, days = 90): [number, number][] => {
    let total = 0;
    return Array.from({ length: days }, (_, i) => [i + 1, (total += step(i))]);
  };
  const flat = series(() => 0);
  const steady = luckRange(
    series((i) => 0.1 + (i % 2 ? 0.05 : -0.05)),
    flat,
  )!;
  assert.ok(Math.abs(steady.gap - 9) < 1e-9);
  assert.ok(steady.low > 0, "a gap earned a little every week is not luck");
  const oneGoodDay = luckRange(
    series((i) => (i === 40 ? 9 : 0)),
    flat,
  )!;
  assert.ok(Math.abs(oneGoodDay.gap - 9) < 1e-9);
  assert.ok(oneGoodDay.low <= 0 && oneGoodDay.high > 9, "the same gap from one day could be");
  assert.equal(
    luckRange(
      series(() => 1, 27),
      flat,
    ),
    null,
    "too short to say",
  );
  assert.deepEqual(luckRange(flat.slice(0, 40), flat), { gap: 0, low: 0, high: 0 });
});

// ---------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------

const message = (part: object): object => ({ type: "message", role: "assistant", content: [part] });
const answer = (decision: unknown, over: Record<string, unknown> = {}): Response =>
  Response.json({
    status: "completed",
    model: "gpt-6-luna",
    output: [
      { type: "reasoning", summary: [] },
      message({
        type: "output_text",
        text: typeof decision === "string" ? decision : JSON.stringify(decision),
      }),
    ],
    usage: { input_tokens: 4000, output_tokens: 3000 },
    ...over,
  });

interface Harness {
  rig: Rig;
  t: TrialVariant;
  requests: { url: string; init: RequestInit }[];
  /** Moves to the next six-hour slot and lets the agent decide. */
  slot(reply: () => Response | Promise<Response>): Promise<Record<string, unknown>>;
}

async function agentHarness(): Promise<Harness> {
  const rig = new Rig([AGENT]);
  await rig.start();
  await rig.tick(P0);
  const t = rig.trials[0]!;
  const requests: Harness["requests"] = [];
  let reply: () => Response | Promise<Response> = () => assert.fail("no call expected");
  const agent = new Agent({
    trial: t,
    model: "gpt-6-luna",
    apiKey: `${KEY}\n`,
    candles: async (_interval, limit) => Array.from({ length: limit }, () => candle(rig.now, rig.price)),
    log: (m) => assert.ok(!m.includes(KEY)),
    fetchFn: async (url, init) => {
      requests.push({ url: url as string, init: init! });
      return reply();
    },
  });
  await agent.onCandle(rig.now); // opens the first slot under the rules, without a call
  assert.equal(requests.length, 0);
  return {
    rig,
    t,
    requests,
    slot: async (next) => {
      reply = next;
      rig.now += 6 * HOUR;
      await Promise.all([agent.onCandle(rig.now), agent.onCandle(rig.now)]);
      await agent.onCandle(rig.now + MIN); // the same slot is never paid for twice
      return JSON.parse(t.instance.store.eventsByKind("agent", 1)[0]!.message) as Record<string, unknown>;
    },
  };
}

test("agent: an answer is applied, recorded and costed; the request carries no pair and no price", async () => {
  const h = await agentHarness();
  const paused = await h.slot(() => answer({ action: "pause_buys", widthPct: null, reason: "falling" }));
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0]!.url, "https://api.openai.com/v1/responses");
  const body = h.requests[0]!.init.body as string;
  assert.doesNotMatch(body, /BTC|USDT|50000|50,000|sk-test/);
  assert.equal(new Headers(h.requests[0]!.init.headers).get("authorization"), `Bearer ${KEY}`);
  const { instructions, input, text, ...sent } = JSON.parse(body) as Record<string, unknown>;
  assert.deepEqual(sent, {
    model: "gpt-6-luna",
    max_output_tokens: 25_000,
    reasoning: { effort: "medium" },
    store: false,
    service_tier: "default",
  });
  assert.ok(typeof instructions === "string" && typeof input === "string");
  assert.equal((text as { format: { strict: boolean } }).format.strict, true);
  assert.equal(paused["outcome"], "applied");
  assert.equal(paused["reason"], "falling");
  assert.ok(paused["input"]);
  assert.ok(Math.abs((paused["costUsd"] as number) - 0.0019) < 1e-9);
  assert.equal(open(h.t.instance, "BUY").length, 0);

  const wide = await h.slot(() => answer({ action: "set_range", widthPct: 12, reason: "narrower" }));
  assert.equal(wide["outcome"], "applied");
  assert.equal(h.t.state.halfWidthPct, 12);
  assert.equal(h.t.state.paused, true, "a range change does not lift the pause");
  const refused = await h.slot(() => answer({ action: "set_range", widthPct: 8, reason: "again" }));
  assert.equal(refused["outcome"], "refused");
  assert.equal(h.t.state.halfWidthPct, 12);
  const spend = JSON.parse(h.t.instance.store.getMeta("agentSpend")!) as { totalUsd: number };
  assert.ok(Math.abs(spend.totalUsd - 3 * 0.0019) < 1e-9, "spend survives the rebuilds");
  h.rig.close();
});

test("agent: every failure means keep, and three in a row lift its pause", async () => {
  const good = { action: "set_range", widthPct: 8, reason: "x" };
  const failures: [string, () => Response | Promise<Response>][] = [
    ["timeout", () => Promise.reject(new DOMException(`timed out ${KEY}`, "TimeoutError"))],
    ["server error", () => new Response("", { status: 529 })],
    ["bad key", () => new Response(KEY, { status: 401 })],
    ["refusal", () => answer(good, { output: [message({ type: "refusal", refusal: "no" })] })],
    [
      "refusal beside an answer",
      () =>
        answer(good, {
          output: [
            message({ type: "refusal", refusal: "no" }),
            message({ type: "output_text", text: JSON.stringify(good) }),
          ],
        }),
    ],
    ["failed", () => answer(good, { status: "failed" })],
    ["cut short", () => answer(good, { status: "incomplete" })],
    ["not JSON", () => answer("buy everything")],
    ["empty", () => answer(good, { output: [] })],
    ["unknown action", () => answer({ ...good, action: "sell_all" })],
    ["width not offered", () => answer({ ...good, widthPct: 50 })],
  ];
  const h = await agentHarness();
  const before = JSON.stringify(h.t.state);
  const orders = h.t.instance.store.openOrders().length;
  for (const [name, reply] of failures) {
    const record = await h.slot(reply);
    assert.equal(record["outcome"], "failed", name);
    assert.equal(JSON.stringify(h.t.state), before, name);
    assert.equal(h.t.instance.store.openOrders().length, orders, name);
  }

  await h.slot(() => answer({ action: "pause_buys", widthPct: null, reason: "x" }));
  for (const stillPaused of [true, true, false]) {
    await h.slot(() => new Response("", { status: 500 }));
    assert.equal(h.t.state.paused, stillPaused);
  }
  const file = readFileSync(join(h.rig.dir, "agent.db"), "latin1");
  const wal = readFileSync(join(h.rig.dir, "agent.db-wal"), "latin1");
  assert.ok(!file.includes(KEY) && !wal.includes(KEY), "the key never reaches the database");
  h.rig.close();
});

test("agent: the monthly cap stops the call, an unknown outcome stays charged, a rejected call does not", async () => {
  const h = await agentHarness();
  const spent = (): number =>
    (JSON.parse(h.t.instance.store.getMeta("agentSpend")!) as { monthUsd: number }).monthUsd;
  await h.slot(() => new Response("", { status: 400 }));
  assert.ok(Math.abs(spent()) < 1e-9);
  await h.slot(() => Promise.reject(new Error("socket hang up")));
  assert.ok(spent() > 0.0125, "charged at its maximum");

  const month = new Date(h.rig.now).toISOString().slice(0, 7);
  h.t.instance.store.setMeta("agentSpend", JSON.stringify({ month, monthUsd: 4.99, totalUsd: 4.99 }));
  const calls = h.requests.length;
  const capped = await h.slot(() => assert.fail("must not call"));
  assert.match(capped["why"] as string, /spending cap/);
  assert.equal(h.requests.length, calls);
  h.rig.now += 31 * DAY;
  assert.equal(
    (await h.slot(() => answer({ action: "keep", widthPct: null, reason: "" })))["outcome"],
    "kept",
  );
  h.rig.now = T0 + 120 * DAY;
  const last = h.requests.length;
  await h.slot(() => assert.fail("the trial is over"));
  assert.equal(h.requests.length, last);
  h.rig.close();
});

test("agent: setup refuses a missing key or an unpriced model, and parsing keeps the menu closed", () => {
  assert.throws(() => checkAgentSetup("gpt-6-luna", " "), /OPENAI_API_KEY is not set/);
  assert.throws(() => checkAgentSetup("some-model", KEY), /agentModel must be one of/);
  assert.throws(() => parseDecision('{"action":"set_range","widthPct":null,"reason":""}'), /allowed width/);
  assert.throws(() => parseDecision("null"), /unknown action/);
});

test("matrix: the shipped trial parses in the lab and is refused by the backtester's parser", () => {
  const shipped = readFileSync(join(import.meta.dirname, "..", "lab.trial.json"), "utf8");
  const variants = parseMatrix(shipped, { allowTrial: true });
  assert.deepEqual(
    variants.map((v) => [v.label, v.halfWidthPct, v.agentModel]),
    [
      ["rules", 8, undefined],
      ["wide", 20, undefined],
      ["agent", 20, "gpt-6-luna"],
    ],
  );
  assert.throws(() => parseMatrix(shipped), /run only in/);
  const entry = (over: object): string => JSON.stringify([{ label: "x", overrides: {}, ...over }]);
  for (const bad of [
    { halfWidthPct: 50 },
    { agentModel: "gpt-6-luna" },
    { halfWidthPct: 8, overrides: { lowerBound: 1 } },
  ]) {
    assert.throws(() => parseMatrix(entry(bad), { allowTrial: true }));
  }
});

test("only the lab can load the agent: no other entry point imports it", () => {
  const src = join(import.meta.dirname, "..", "src");
  const reach = (entry: string): Set<string> => {
    const seen = new Set<string>();
    const todo = [entry];
    for (let f = todo.pop(); f !== undefined; f = todo.pop()) {
      if (seen.has(f)) continue;
      seen.add(f);
      const text = readFileSync(join(src, f), "utf8");
      for (const m of text.matchAll(
        /^(?:import|export)(?! type)[^;]*?from "\.\/([\w-]+)\.js"|import\("\.\/([\w-]+)\.js"\)/gm,
      )) {
        const name = (m[1] ?? m[2])!;
        for (const ext of [".ts", ".tsx"]) if (existsSync(join(src, name + ext))) todo.push(name + ext);
      }
    }
    return seen;
  };
  assert.ok(reach("lab.ts").has("agent.ts"), "the walk follows dynamic imports");
  for (const entry of ["index.ts", "app.tsx", "rotate.ts", "flatten.ts", "setup.ts"]) {
    assert.ok(!reach(entry).has("agent.ts"), `${entry} must not reach the agent`);
  }
});

test("agent: a rebuild that breaks is raised, never recorded as a kept decision", async () => {
  const h = await agentHarness();
  const events = h.t.instance.store.eventsByKind("agent", 10).length;
  h.t.pauseBuys = () => Promise.reject(new Error("disk full"));
  await assert.rejects(
    h.slot(() => answer({ action: "pause_buys", widthPct: null, reason: "x" })),
    /disk full/,
  );
  assert.equal(h.t.instance.store.eventsByKind("agent", 10).length, events);
  h.rig.close();
});
