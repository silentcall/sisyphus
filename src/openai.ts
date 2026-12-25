// One capped call to OpenAI (BUILD_SPEC.md Amendments 2026-12-23d and 2026-12-25), shared by the
// lab's paper agent and the coin analysis. Each caller has its own store, and so its own cap.

import type { GridStore } from "./state.js";

const TIMEOUT_MS = 120_000;
export const MAX_TOKENS = 25_000; // includes the reasoning, which would otherwise cut the answer off
export const EFFORT = "medium";
const MONTHLY_CAP_USD = 5;

interface Price {
  input: number;
  output: number;
}

/** USD per million tokens. A model without a price here is refused: the cap needs one. */
export const PRICES: Record<string, Price> = {
  "gpt-6-luna": { input: 0.1, output: 0.5 },
};

/** What one call cost and answered, filled in as far as it got. */
export interface CallResult {
  answer?: unknown;
  status?: unknown;
  /** The model that answered: an alias can start pointing at a newer one. */
  servedModel?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface OpenAiCall {
  model: string;
  apiKey: string;
  instructions: string;
  schemaName: string;
  schema: object;
  input: string;
  store: Pick<GridStore, "getMeta" | "setMeta">;
  nowMs: number;
  fetchFn?: typeof fetch;
}

interface Spend {
  month: string;
  monthUsd: number;
  totalUsd: number;
}

/** Returns the text of the answer; throws on every other outcome. */
export async function askOpenAi(o: OpenAiCall, record: CallResult = {}): Promise<string> {
  const price = PRICES[o.model];
  if (!price) throw new Error(`no price is known for ${o.model}`);
  const cost = (input: number, output: number): number =>
    (input * price.input + output * price.output) / 1_000_000;
  const spend = (): Spend => {
    const month = new Date(o.nowMs).toISOString().slice(0, 7);
    const raw = o.store.getMeta("agentSpend");
    const s = raw === undefined ? { month, monthUsd: 0, totalUsd: 0 } : (JSON.parse(raw) as Spend);
    return s.month === month ? s : { month, monthUsd: 0, totalUsd: s.totalUsd };
  };
  const charge = (usd: number): void => {
    const s = spend();
    const next = { ...s, monthUsd: s.monthUsd + usd, totalUsd: s.totalUsd + usd };
    o.store.setMeta("agentSpend", JSON.stringify(next));
  };

  // One token per character over-reserves: a token is at least one character.
  const worst = cost(o.instructions.length + JSON.stringify(o.schema).length + o.input.length, MAX_TOKENS);
  if (spend().monthUsd + worst > MONTHLY_CAP_USD) throw new Error("monthly spending cap reached");
  // Charged before the call and settled after it: a call whose outcome is
  // unknown (a timeout, a crash) stays charged at its maximum.
  charge(worst);
  const res = await (o.fetchFn ?? fetch)("https://api.openai.com/v1/responses", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${o.apiKey}`,
    },
    body: JSON.stringify({
      model: o.model,
      max_output_tokens: MAX_TOKENS,
      instructions: o.instructions,
      input: o.input,
      reasoning: { effort: EFFORT },
      text: { format: { type: "json_schema", name: o.schemaName, strict: true, schema: o.schema } },
      store: false,
      service_tier: "default", // the tier PRICES is for, whatever the project's setting
    }),
  });
  if (!res.ok) {
    if (res.status < 500) charge(-worst); // rejected, so not billed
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
    const costUsd = cost(inputTokens, outputTokens);
    charge(costUsd - worst);
    Object.assign(record, { inputTokens, outputTokens, costUsd });
  }
  // Reasoning items come first, and a refusal is a content part of its own.
  const parts = body.output?.filter((x) => x.type === "message").flatMap((x) => x.content ?? []);
  const text = parts?.filter((p) => p.type === "output_text").at(-1)?.text;
  record.answer = text;
  record.status = body.status;
  record.servedModel = body.model;
  if (body.status !== "completed") throw new Error(`stopped: ${String(body.status)}`);
  if (parts?.some((p) => p.type === "refusal")) throw new Error("the model refused");
  if (typeof text !== "string") throw new Error("no text in the answer");
  return text;
}
