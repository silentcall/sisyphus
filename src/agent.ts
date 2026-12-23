// The paper trading agent (BUILD_SPEC.md Amendment 2026-12-23b). An LLM picks one
// action from a short menu for ONE shadow-lab variant, four times a day. It never
// sets a price or a size, holds no exchange access, and every failure means "keep".
// Loaded only by the lab, and only when a variant names a model.

import { createHash } from "node:crypto";

import type { Candle } from "./regime.js";
import { TRIAL_CHECKPOINT_DAYS, TRIAL_WIDTHS_PCT, type TrialVariant, type TrialWidth } from "./trial.js";

const SLOT_MS = 6 * 3_600_000; // 00:00, 06:00, 12:00, 18:00 UTC
const TIMEOUT_MS = 120_000;
const MAX_TOKENS = 25_000; // includes the reasoning, which would otherwise cut the answer off
const EFFORT = "medium";
const MONTHLY_CAP_USD = 5;
const FAILURES_BEFORE_RESUME = 3;
const MAX_REASON_CHARS = 500;

/** USD per million tokens. A model without a price here is refused: the cap needs one. */
const PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, output: 0.5 },
};

const ACTIONS = ["keep", "pause_buys", "resume_buys", "set_range"] as const;

export interface Decision {
  action: (typeof ACTIONS)[number];
  widthPct: TrialWidth | null;
  reason: string;
}

const SYSTEM = `You steer one simulated grid trading bot on a single spot pair. No real money is involved.

The bot places buy orders at fixed steps in a price range and sells each lot one step higher. It earns from price moving up and down inside the range. It loses when price falls and it is left holding coin. It never sells held coin below cost.

Your goal is the highest total profit (realized plus unrealized) over 90 days with the smallest drawdown. Each change has a cost: a re-range gives up resting orders and is limited to one per 48 hours and four per 30 days, shared with automatic ones. When you see no clear reason to act, choose keep.

Choose one action:
- keep: change nothing.
- pause_buys: cancel resting buys and place no new ones. Held coin can still sell.
- resume_buys: allow buys again.
- set_range: centre the range on the current price at widthPct either side: 8, 12 or 20.

Set widthPct only for set_range, otherwise null. Give the reason in at most two sentences.

Prices are percentages of the current price (100 = now). Money is a percentage of capital.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "widthPct", "reason"],
  properties: {
    action: { type: "string", enum: ACTIONS },
    widthPct: { anyOf: [{ type: "integer", enum: TRIAL_WIDTHS_PCT }, { type: "null" }] },
    reason: { type: "string" },
  },
};

/** The schema is enforced by the provider; this is the check we rely on. */
export function parseDecision(text: string): Decision {
  const d = JSON.parse(text) as Partial<Record<keyof Decision, unknown>> | null;
  const action = ACTIONS.find((a) => a === d?.action);
  if (!action) throw new Error("unknown action");
  if (typeof d?.reason !== "string") throw new Error("missing reason");
  const widthPct = TRIAL_WIDTHS_PCT.find((w) => w === d.widthPct) ?? null;
  if (action === "set_range" && widthPct === null) throw new Error("set_range without an allowed width");
  return { action, widthPct, reason: d.reason.slice(0, MAX_REASON_CHARS) };
}

/** One call, as stored in the variant's events. */
interface CallRecord extends Partial<Decision> {
  model: string;
  outcome: "kept" | "applied" | "refused" | "failed";
  why: string;
  input?: unknown;
  answer?: unknown;
  status?: unknown;
  /** The model that answered: an alias can start pointing at a newer one. */
  servedModel?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

interface Spend {
  month: string;
  monthUsd: number;
  totalUsd: number;
}

export interface AgentOptions {
  trial: TrialVariant;
  model: string;
  apiKey: string;
  candles: (interval: string, limit: number) => Promise<Candle[]>;
  log: (message: string) => void;
  fetchFn?: typeof fetch;
}

/** Checked before a trial is opened, so a missing key cannot start its clock. */
export function checkAgentSetup(model: string, apiKey: string): { input: number; output: number } {
  const price = PRICES[model];
  if (!price) throw new Error(`agentModel must be one of ${Object.keys(PRICES).join(", ")}`);
  if (apiKey.trim() === "") throw new Error("OPENAI_API_KEY is not set — the agent variant needs it");
  return price;
}

export class Agent {
  readonly #o: AgentOptions;
  readonly #price: { input: number; output: number };
  #running = false;

  constructor(opts: AgentOptions) {
    this.#price = checkAgentSetup(opts.model, opts.apiKey);
    this.#o = { ...opts, apiKey: opts.apiKey.trim() };
    // The model is part of the trial definition; the instructions are too.
    const { store } = opts.trial.instance;
    const version = createHash("sha256")
      .update(JSON.stringify([SYSTEM, SCHEMA, MAX_TOKENS, EFFORT]))
      .digest("hex")
      .slice(0, 12);
    const before = store.getMeta("agentInstructions");
    if (before !== undefined && before !== version) {
      throw new Error("the agent's instructions changed during the trial — start a new trial");
    }
    store.setMeta("agentInstructions", version);
  }

  /** Once per six-hour slot. The slot is recorded before the call, so a crash or
   *  a restart can never pay for the same slot twice. */
  async onCandle(nowMs: number): Promise<void> {
    const { trial } = this.#o;
    if (this.#running || trial.halted) return;
    if (nowMs - trial.startedAtMs() >= TRIAL_CHECKPOINT_DAYS.at(-1)! * 86_400_000) return;
    const slot = Math.floor(nowMs / SLOT_MS);
    const last = trial.instance.store.getMeta("agentSlot");
    if (last !== undefined && slot <= Number(last)) return;
    trial.instance.store.setMeta("agentSlot", String(slot));
    if (last === undefined) return; // the trial starts under the rules; first call at the next slot
    this.#running = true;
    try {
      await this.#decide(nowMs);
    } finally {
      this.#running = false;
    }
  }

  async #decide(nowMs: number): Promise<void> {
    const { trial, model } = this.#o;
    const record: CallRecord = { model, outcome: "failed", why: "" };
    let decision: Decision | undefined;
    try {
      const input = await this.#input(nowMs);
      record.input = input;
      decision = parseDecision(await this.#ask(JSON.stringify(input), nowMs, record));
      Object.assign(record, decision);
      trial.instance.store.setMeta("agentFailures", "0");
    } catch (e) {
      record.outcome = "failed";
      record.why = (e as Error).message.replaceAll(this.#o.apiKey, "[key]").slice(0, 300);
      const failures = Number(trial.instance.store.getMeta("agentFailures") ?? "0") + 1;
      trial.instance.store.setMeta("agentFailures", String(failures));
      if (failures >= FAILURES_BEFORE_RESUME && trial.state.paused) {
        await trial.resumeBuys();
        record.why += ` — pause lifted after ${failures} failures`;
      }
    }
    // Outside the catch: a rebuild that breaks half way must stop the lab, not
    // pass as "keep" with the variant left detached.
    if (decision?.action === "keep") {
      record.outcome = "kept";
    } else if (decision) {
      const result = await this.#apply(decision, nowMs);
      record.outcome = result.applied ? "applied" : "refused";
      record.why = result.why;
    }
    trial.instance.store.addEvent("agent", JSON.stringify(record), nowMs);
    this.#o.log(
      `${trial.variant.label} agent: ${record.action ?? "keep"} ${record.outcome}${record.why ? ` — ${record.why}` : ""}`,
    );
  }

  #apply(d: Decision, nowMs: number): Promise<{ applied: boolean; why: string }> {
    const { trial } = this.#o;
    if (d.action === "pause_buys") return trial.pauseBuys();
    if (d.action === "resume_buys") return trial.resumeBuys();
    return trial.recentre(d.widthPct!, "agent", nowMs);
  }

  async #ask(content: string, nowMs: number, record: CallRecord): Promise<string> {
    // One token per character over-reserves: a token is at least one character.
    const worst = this.#cost(SYSTEM.length + JSON.stringify(SCHEMA).length + content.length, MAX_TOKENS);
    if (this.#spend(nowMs).monthUsd + worst > MONTHLY_CAP_USD)
      throw new Error("monthly spending cap reached");
    // Charged before the call and settled after it: a call whose outcome is
    // unknown (a timeout, a crash) stays charged at its maximum.
    this.#charge(worst, nowMs);
    const res = await (this.#o.fetchFn ?? fetch)("https://api.openai.com/v1/responses", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.#o.apiKey}`,
      },
      body: JSON.stringify({
        model: this.#o.model,
        max_output_tokens: MAX_TOKENS,
        instructions: SYSTEM,
        input: content,
        reasoning: { effort: EFFORT },
        text: { format: { type: "json_schema", name: "decision", strict: true, schema: SCHEMA } },
        store: false,
        service_tier: "default", // the tier PRICES is for, whatever the project's setting
      }),
    });
    if (!res.ok) {
      if (res.status < 500) this.#charge(-worst, nowMs); // rejected, so not billed
      throw new Error(`HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      model?: unknown;
      status?: unknown;
      output?: { type?: unknown; content?: { type?: unknown; text?: unknown }[] }[];
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
    };
    const inputTokens = body.usage?.input_tokens;
    const outputTokens = body.usage?.output_tokens;
    if (typeof inputTokens === "number" && typeof outputTokens === "number") {
      const cost = this.#cost(inputTokens, outputTokens);
      this.#charge(cost - worst, nowMs);
      Object.assign(record, { inputTokens, outputTokens, costUsd: cost });
    }
    // Reasoning items come first, and a refusal is a content part of its own.
    const parts = body.output?.filter((o) => o.type === "message").flatMap((o) => o.content ?? []);
    const text = parts?.filter((p) => p.type === "output_text").at(-1)?.text;
    record.answer = text;
    record.status = body.status;
    record.servedModel = body.model;
    if (body.status !== "completed") throw new Error(`stopped: ${String(body.status)}`);
    if (parts?.some((p) => p.type === "refusal")) throw new Error("the model refused");
    if (typeof text !== "string") throw new Error("no text in the answer");
    return text;
  }

  #cost(inputTokens: number, outputTokens: number): number {
    return (inputTokens * this.#price.input + outputTokens * this.#price.output) / 1_000_000;
  }

  #spend(nowMs: number): Spend {
    const month = new Date(nowMs).toISOString().slice(0, 7);
    const raw = this.#o.trial.instance.store.getMeta("agentSpend");
    const s = raw === undefined ? { month, monthUsd: 0, totalUsd: 0 } : (JSON.parse(raw) as Spend);
    return s.month === month ? s : { month, monthUsd: 0, totalUsd: s.totalUsd };
  }

  #charge(usd: number, nowMs: number): void {
    const s = this.#spend(nowMs);
    const next = { ...s, monthUsd: s.monthUsd + usd, totalUsd: s.totalUsd + usd };
    this.#o.trial.instance.store.setMeta("agentSpend", JSON.stringify(next));
  }

  /** Relative numbers only: no pair, no account, no absolute price or amount. */
  async #input(nowMs: number): Promise<Record<string, unknown>> {
    const { trial } = this.#o;
    const [daily, hourly] = await Promise.all([this.#o.candles("1d", 90), this.#o.candles("1h", 48)]);
    const { config, risk, store } = trial.instance;
    const price = trial.price;
    const round = (n: number): number => Math.round(n * 100) / 100;
    const rel = (p: number): number => round((p / price) * 100);
    const share = (quote: number): number => round((quote / config.totalQuoteCapital) * 100);
    const hlc = (c: Candle): number[] => [rel(c.high), rel(c.low), rel(c.close)];
    const held = risk.unrealized(price);
    const { halfWidthPct, lowerBound, upperBound, paused, reranges } = trial.state;
    const recent = reranges.filter((t) => nowMs - t < 30 * 86_400_000);
    const gate = trial.gateStatus(nowMs);
    return {
      dailyHighLowClose: daily.map(hlc),
      hourlyHighLowClose: hourly.map(hlc),
      gate: { green: gate.green, ...gate.metrics },
      state: {
        widthPct: halfWidthPct,
        rangeLow: rel(lowerBound),
        rangeHigh: rel(upperBound),
        buysPaused: paused,
        gridSteps: config.numGrids,
        feePctPerSide: config.feePctPerSide * 100,
        heldCostPct: share(held.costQuote),
        averageCost: held.inventoryBase > 0 ? rel(held.costQuote / held.inventoryBase) : null,
        unrealizedPct: share(held.pnlQuote),
        realizedPct: share(store.realizedSince(0).pnlQuote),
        rangeChangesLeft30d: Math.max(0, config.maxRerangesPer30d - recent.length),
        hoursSinceRangeChange: recent.length > 0 ? round((nowMs - recent.at(-1)!) / 3_600_000) : null,
      },
      lastDecisions: store.eventsByKind("agent", 5).map((e) => {
        const d = JSON.parse(e.message) as Record<string, unknown>;
        const { action, widthPct, reason, outcome, why } = d;
        return { hoursAgo: round((nowMs - e.ts) / 3_600_000), action, widthPct, reason, outcome, why };
      }),
    };
  }
}
