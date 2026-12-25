// The ±20% range trial (BUILD_SPEC.md Amendment 2026-12-23b): shadow-lab
// variants whose range is a fixed width around the price and re-centres under
// the 13.3 rules. A range change and a pause are both "halt and rebuild": the
// halt cancels orders and keeps held coin as PENDING_PAIR, and the variant is
// rebuilt from its own database. Simulated fills only.

import { evaluateRerangeRules } from "./autopilot.js";
import type { GridBotConfig } from "./config.js";
import type { GateLike } from "./engine.js";
import { floorToStep } from "./exchangeFilters.js";
import { emaSlopePctPerHour, outOfRangePct } from "./health.js";
import {
  createInstances,
  finalHalt,
  REBUILD_HALT_PREFIX,
  shadowDbPath,
  startInstance,
  variantConfig,
  type CreateInstancesOptions,
  type LabInstance,
  type LabVariant,
} from "./lab.js";
import { RegimeGate, type Candle, type GateStatus } from "./regime.js";
import { GridStore } from "./state.js";

export const TRIAL_WIDTHS_PCT = [8, 12, 20] as const;
export type TrialWidth = (typeof TRIAL_WIDTHS_PCT)[number];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The result is read once, at the first checkpoint, or the second if too few cycles. */
export const TRIAL_CHECKPOINT_DAYS = [90, 120] as const;
const MIN_CYCLES = 30;

interface TrialState {
  halfWidthPct: TrialWidth;
  lowerBound: number;
  upperBound: number;
  paused: boolean;
  /** Times of every re-centre in the last 30 days, automatic or by the agent. */
  reranges: number[];
}

interface Equity {
  pnl: number;
  peak: number;
  maxDrawdown: number;
  atMs: number;
}

/** [day since the start, profit so far after API cost], one per day the lab ran. */
type DailyProfit = [number, number][];

/** What the trial is judged on, frozen at a checkpoint or read live. */
export interface TrialResult {
  pnl: number;
  maxDrawdown: number;
  cycles: number;
  apiCostUsd: number;
}

export interface ActionResult {
  applied: boolean;
  why: string;
}

function readJson<T>(store: Pick<GridStore, "getMeta">, key: string): T | undefined {
  const raw = store.getMeta(key);
  return raw === undefined ? undefined : (JSON.parse(raw) as T);
}

export function boundsAround(price: number, halfWidthPct: number, tickSize: string): [number, number] {
  const at = (factor: number): number => Number(floorToStep(price * factor, tickSize));
  return [at(1 - halfWidthPct / 100), at(1 + halfWidthPct / 100)];
}

/** Leaving the range must pause buys, not halt: a halt is final, and re-centring
 *  exists for exactly that moment (the same precondition Stage B has). */
function trialOverrides(v: LabVariant, lowerBound: number, upperBound: number): Record<string, unknown> {
  return { ...v.overrides, lowerBound, upperBound, pauseBuysOnRangeExit: true };
}

/** The regime gate plus the agent's pause. Outlives rebuilds, so a range change
 *  does not send the gate back into warm-up. */
class PausableGate implements GateLike {
  paused = false;
  readonly #inner: RegimeGate;
  constructor(inner: RegimeGate) {
    this.#inner = inner;
  }
  onCandleClose(c: Candle): void {
    this.#inner.onCandleClose(c);
  }
  onBookTicker(bid: number, ask: number): void {
    this.#inner.onBookTicker(bid, ask);
  }
  evaluate(nowMs: number): GateStatus {
    const s = this.#inner.evaluate(nowMs);
    return this.paused ? { ...s, green: false, reasons: ["buys paused by the agent", ...s.reasons] } : s;
  }
}

type SharedOptions = Pick<
  CreateInstancesOptions,
  "baseRaw" | "filters" | "seedCandles" | "onEvent" | "dbPathFor" | "nowFn"
>;

export class TrialVariant {
  readonly variant: LabVariant;
  readonly #opts: SharedOptions;
  readonly #instances: LabInstance[];
  readonly #index: number;
  #gate: PausableGate | null = null;
  #state: TrialState;
  #closes24h: number[];
  #bid = 0;
  #ask = 0;
  /** Rebuilds run one at a time; the rules and the agent can both ask for one. */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    variant: LabVariant;
    state: TrialState;
    closes24h: readonly number[];
    instances: LabInstance[];
    shared: SharedOptions;
  }) {
    this.variant = opts.variant;
    this.#opts = opts.shared;
    this.#state = opts.state;
    this.#closes24h = [...opts.closes24h];
    this.#instances = opts.instances;
    this.#index = opts.instances.length;
    this.#instances.push(this.#create());
  }

  /** The live instance. Never keep it across an await: a rebuild replaces it. */
  get instance(): LabInstance {
    return this.#instances[this.#index]!;
  }

  get state(): Readonly<TrialState> {
    return this.#state;
  }

  get price(): number {
    return (this.#bid + this.#ask) / 2;
  }

  get halted(): boolean {
    return finalHalt(this.instance.store) !== undefined;
  }

  startedAtMs(): number {
    return Number(this.instance.store.getMeta("trialStartedAt"));
  }

  gateStatus(nowMs: number): GateStatus {
    return this.#gate!.evaluate(nowMs);
  }

  onBook(bid: number, ask: number): void {
    this.#bid = bid;
    this.#ask = ask;
  }

  async onCandle(c: Candle, nowMs: number): Promise<void> {
    this.#closes24h.push(c.close);
    if (this.#closes24h.length > 1440) this.#closes24h.splice(0, this.#closes24h.length - 1440);
    this.#recordEquity(c.close, nowMs);
    if ((c.openTime + 60_000) % HOUR_MS === 0) await this.recentre(this.#state.halfWidthPct, "rules", nowMs);
  }

  /** 13.3 RR1–RR6 for the automatic re-centre. The agent supplies its own
   *  judgement in place of RR1 (out of range) and RR2 (trend), nothing else. */
  recentre(halfWidthPct: TrialWidth, by: "rules" | "agent", nowMs: number): Promise<ActionResult> {
    return this.#serial(async () => {
      if (this.halted) return { applied: false, why: "halted" };
      const i = this.instance;
      const price = this.price;
      const [lowerBound, upperBound] = boundsAround(price, halfWidthPct, this.#opts.filters.tickSize);
      const reranges = this.#state.reranges.filter((t) => nowMs - t < 30 * DAY_MS);
      const held = i.risk.unrealized(price);
      const failing = evaluateRerangeRules(
        {
          outOfRangePct24h: outOfRangePct(this.#closes24h, this.#state.lowerBound, this.#state.upperBound),
          trendSlopePctPerHour: emaSlopePctPerHour(this.#closes24h, i.config.emaPeriod),
          lastRerangeAtMs: this.#state.reranges.at(-1) ?? null,
          reranges30d: reranges.length,
          inventoryCostQuote: held.costQuote,
          inventoryBase: held.inventoryBase,
          targetUpperBound: upperBound,
          unrealizedPnlQuote: held.pnlQuote,
          haltedNow: i.engine.halted,
          pendingPairCount: i.store.pendingPairs(i.config.symbol).length,
          nowMs,
        },
        i.config,
      ).filter((r) => !r.ok && (by === "rules" || !/^RR[12] /.test(r.name)));
      if (failing.length > 0) return { applied: false, why: failing.map((r) => r.name).join("; ") };
      return this.#rebuild(
        { ...this.#state, halfWidthPct, lowerBound, upperBound, reranges: [...reranges, nowMs] },
        `${by} re-centre to ±${halfWidthPct}% [${lowerBound}, ${upperBound}]`,
      );
    });
  }

  /** A real pause: the rebuild cancels resting buys, which a red gate alone leaves to fill. */
  pauseBuys(): Promise<ActionResult> {
    return this.#serial(async () => {
      if (this.halted) return { applied: false, why: "halted" };
      if (this.#state.paused) return { applied: false, why: "already paused" };
      return this.#rebuild({ ...this.#state, paused: true }, "agent paused buys");
    });
  }

  /** No rebuild: the engine re-arms at the next candle if the regime gate is green. */
  resumeBuys(): Promise<ActionResult> {
    return this.#serial(async () => {
      if (!this.#state.paused) return { applied: false, why: "not paused" };
      this.#save({ ...this.#state, paused: false });
      this.#gate!.paused = false;
      return { applied: true, why: "" };
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(work);
    this.#chain = run.catch(() => {});
    return run;
  }

  #save(state: TrialState): void {
    this.instance.store.setMeta("trialState", JSON.stringify(state));
    this.#state = state;
  }

  #create(): LabInstance {
    const { lowerBound, upperBound, paused } = this.#state;
    const [instance] = createInstances({
      ...this.#opts,
      variants: [
        {
          label: this.variant.label,
          overrides: trialOverrides(this.variant, lowerBound, upperBound),
        },
      ],
      gateFactory: (config) => {
        if (!this.#gate) {
          const inner = new RegimeGate(config);
          inner.seed(this.#opts.seedCandles);
          this.#gate = new PausableGate(inner);
        }
        this.#gate.paused = paused;
        return this.#gate;
      },
    });
    return instance!;
  }

  async #rebuild(next: TrialState, why: string): Promise<ActionResult> {
    const old = this.instance;
    old.detached = true; // synchronously: no tick may fill an order the engine will not hear about
    await old.engine.stopForRotation();
    if (this.halted) return { applied: false, why: "halted" };
    await old.engine.haltNow(REBUILD_HALT_PREFIX + why);
    this.#save(next);
    old.store.close();
    const fresh = this.#create();
    fresh.detached = true;
    this.#instances[this.#index] = fresh;
    await startInstance(fresh, this.#bid, this.#ask);
    fresh.detached = false;
    return { applied: true, why: "" };
  }

  #recordEquity(price: number, nowMs: number): void {
    const { store, risk } = this.instance;
    const before = readJson<Equity>(store, "trialEquity");
    const pnl = store.realizedSince(0).pnlQuote + risk.unrealized(price).pnlQuote;
    const peak = Math.max(before?.peak ?? 0, pnl);
    const maxDrawdown = Math.max(before?.maxDrawdown ?? 0, peak - pnl);
    store.setMeta("trialEquity", JSON.stringify({ pnl, peak, maxDrawdown, atMs: nowMs } satisfies Equity));
    const today = Math.floor((nowMs - this.startedAtMs()) / DAY_MS);
    const daily = readJson<DailyProfit>(store, "trialDaily") ?? [];
    if (today > (daily.at(-1)?.[0] ?? 0) && today <= TRIAL_CHECKPOINT_DAYS.at(-1)!) {
      store.setMeta("trialDaily", JSON.stringify([...daily, [today, net(currentResult(store))]]));
    }
    for (const day of TRIAL_CHECKPOINT_DAYS) {
      if (nowMs - this.startedAtMs() < day * DAY_MS || store.getMeta(`trialResult${day}`) !== undefined) {
        continue;
      }
      store.setMeta(`trialResult${day}`, JSON.stringify(currentResult(store)));
    }
  }
}

function currentResult(store: GridStore): TrialResult {
  const equity = readJson<Equity>(store, "trialEquity");
  return {
    pnl: equity?.pnl ?? 0,
    maxDrawdown: equity?.maxDrawdown ?? 0,
    cycles: store.realizedSince(0).cycles,
    apiCostUsd: readJson<{ totalUsd: number }>(store, "agentSpend")?.totalUsd ?? 0,
  };
}

/** Settings that must be equal across the variants and constant for the whole trial. */
const SHARED_SETTINGS = [
  "symbol",
  "numGrids",
  "quotePerOrder",
  "totalQuoteCapital",
  "feePctPerSide",
  "maxDailyLossQuote",
  "maxUnrealizedLossQuote",
  "rerangeMaxUnrealizedPct",
  "volWindowMin",
  "volBaselineMin",
  "volRatioMax",
  "spikeCandlePct",
  "spikeCooldownMin",
  "spreadMaxRatio",
  "emaPeriod",
  "emaSlopeMaxPct",
  "unhealthyOutOfRangePct",
  "rerangeDwellHours",
  "maxRerangesPer30d",
] as const satisfies readonly (keyof GridBotConfig)[];

function sharedDefinition(config: GridBotConfig): string {
  return JSON.stringify(SHARED_SETTINGS.map((k) => [k, config[k]]));
}

/** Open every trial variant, all new or all resumed, and append them to
 *  `instances`. Nothing is started and nothing is written if it refuses. */
export function openTrial(
  opts: SharedOptions & {
    variants: readonly LabVariant[];
    instances: LabInstance[];
    price: number;
    closes24h: readonly number[];
    nowMs: number;
  },
): TrialVariant[] {
  const { variants, instances, price, closes24h, nowMs, ...shared } = opts;
  const pathFor = shared.dbPathFor ?? shadowDbPath;
  const plans = variants.map((variant) => {
    const halfWidthPct = variant.halfWidthPct as TrialWidth;
    const [lowerBound, upperBound] = boundsAround(price, halfWidthPct, shared.filters.tickSize);
    const config = variantConfig(shared.baseRaw, {
      label: variant.label,
      overrides: trialOverrides(variant, lowerBound, upperBound),
    });
    const common = sharedDefinition(config);
    const store = new GridStore(pathFor(variant.label, config.useTestnet));
    try {
      return {
        variant,
        common,
        definition: JSON.stringify([common, halfWidthPct, variant.agentModel ?? null]),
        fresh: { halfWidthPct, lowerBound, upperBound, paused: false, reranges: [] } as TrialState,
        saved: readJson<TrialState>(store, "trialState"),
        savedDefinition: store.getMeta("trialDefinition"),
        startedAt: store.getMeta("trialStartedAt"),
        usedBefore: store.getMeta("labConfig") !== undefined,
      };
    } finally {
      store.close();
    }
  });
  const restart = "to begin a new trial, move the trial's gridbot.shadow.*.db files away";
  if (new Set(plans.map((p) => p.common)).size > 1) {
    throw new Error("trial variants must share capital, order size, grids, fee, limits and gate settings");
  }
  if (new Set(plans.map((p) => p.startedAt)).size > 1) {
    throw new Error(`trial variants did not start together — ${restart}`);
  }
  for (const p of plans) {
    if (p.startedAt === undefined ? p.usedBefore : p.savedDefinition !== p.definition) {
      throw new Error(
        `variant "${p.variant.label}": its database is not from this trial definition — ${restart}`,
      );
    }
  }
  const trials = plans.map(
    (p) =>
      new TrialVariant({
        variant: p.variant,
        state: p.saved ?? p.fresh,
        closes24h,
        instances,
        shared,
      }),
  );
  for (const [n, t] of trials.entries()) {
    if (plans[n]!.startedAt !== undefined) continue;
    const { store } = t.instance;
    store.transaction(() => {
      store.setMeta("trialState", JSON.stringify(t.state));
      store.setMeta("trialDefinition", plans[n]!.definition);
      store.setMeta("trialStartedAt", String(nowMs));
    });
  }
  return trials;
}

// ---------------------------------------------------------------------------
// Report and decision rule
// ---------------------------------------------------------------------------

export interface TrialSummary {
  label: string;
  agent: boolean;
  startedAtMs: number;
  widthPct: number;
  reranges: number;
  halt: string | undefined;
  now: TrialResult;
  checkpoints: (TrialResult | undefined)[];
  calls: { total: number; failed: number; refused: number };
  daily: DailyProfit;
}

export function readTrialSummary(store: GridStore): TrialSummary | null {
  const startedAt = store.getMeta("trialStartedAt");
  if (startedAt === undefined) return null;
  const { label } = JSON.parse(store.getMeta("labConfig")!) as { label: string };
  const outcomes = store
    .eventsByKind("agent", 10_000)
    .map((e) => (JSON.parse(e.message) as { outcome: string }).outcome);
  return {
    label,
    agent: (JSON.parse(store.getMeta("trialDefinition")!) as unknown[])[2] !== null,
    startedAtMs: Number(startedAt),
    widthPct: readJson<TrialState>(store, "trialState")!.halfWidthPct,
    reranges: store.eventsByKind("halt", 10_000).filter((e) => / re-centre to /.test(e.message)).length,
    halt: finalHalt(store),
    now: currentResult(store),
    checkpoints: TRIAL_CHECKPOINT_DAYS.map((d) => readJson<TrialResult>(store, `trialResult${d}`)),
    daily: readJson<DailyProfit>(store, "trialDaily") ?? [],
    calls: {
      total: outcomes.length,
      failed: outcomes.filter((o) => o === "failed").length,
      refused: outcomes.filter((o) => o === "refused").length,
    },
  };
}

const net = (r: TrialResult): number => r.pnl - r.apiCostUsd;

const BLOCK_DAYS = 7;
const MIN_LUCK_DAYS = 4 * BLOCK_DAYS;
const RESAMPLES = 2000;

/** How far the profit gap between two variants could move by luck: the middle
 *  90% of gaps when the trial's own weeks are redrawn at random. Whole weeks,
 *  because one day's result is tied to the next. Null before four weeks. */
export function luckRange(a: DailyProfit, b: DailyProfit): { gap: number; low: number; high: number } | null {
  const other = new Map(b);
  const gaps = a.flatMap(([day, profit]) => (other.has(day) ? [profit - other.get(day)!] : []));
  if (gaps.length < MIN_LUCK_DAYS) return null;
  const steps = gaps.map((g, i) => g - (gaps[i - 1] ?? 0));
  let seed = 1; // fixed, so the same data always gives the same report
  const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const totals = Array.from({ length: RESAMPLES }, () => {
    let total = 0;
    for (let n = 0; n < steps.length;) {
      const start = Math.floor(random() * steps.length);
      for (let k = 0; k < BLOCK_DAYS && n < steps.length; k++, n++)
        total += steps[(start + k) % steps.length]!;
    }
    return total;
  }).sort((x, y) => x - y);
  return { gap: gaps.at(-1)!, low: totals[RESAMPLES * 0.05]!, high: totals[RESAMPLES * 0.95 - 1]! };
}

function luckLines(rows: readonly TrialSummary[]): string[] {
  const f = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
  const wide = rows.find((r) => r.label === "wide");
  const pairs = [
    [wide, rows.find((r) => r.label === "rules")],
    [rows.find((r) => r.agent), wide],
  ];
  return pairs.flatMap(([a, b]) => {
    const luck = a && b && luckRange(a.daily, b.daily);
    if (!luck) return [];
    const could = luck.low <= 0 && luck.high >= 0;
    return [
      `${a.label} minus ${b.label} to date: ${f(luck.gap)}, 90% range ${f(luck.low)} to ${f(luck.high)} — ` +
        (could ? "could be luck" : "unlikely to be luck alone, on this pair and period"),
    ];
  });
}

/** The rule fixed before the start: which checkpoint counts, and who passed. */
export function trialVerdict(rows: readonly TrialSummary[]): string[] {
  const rules = rows.find((r) => r.label === "rules");
  const wide = rows.find((r) => r.label === "wide");
  const agent = rows.find((r) => r.agent);
  if (!rules || !wide) return ['no verdict: it needs variants labelled "rules" and "wide"'];
  for (const [n, day] of TRIAL_CHECKPOINT_DAYS.entries()) {
    const at = (r: TrialSummary): TrialResult | undefined => r.checkpoints[n];
    if (rows.some((r) => at(r) === undefined)) return [`no verdict yet: the result is read at day ${day}`];
    const leader = rows.map((r) => at(r)!).reduce((a, b) => (net(b) > net(a) ? b : a));
    if (leader.cycles < MIN_CYCLES) continue;
    const r = at(rules)!;
    const w = at(wide)!;
    const widePass = w.pnl > r.pnl && w.maxDrawdown <= r.maxDrawdown && w.cycles >= MIN_CYCLES;
    const lines = [`read at day ${day}: wide ${widePass ? "PASSES" : "does not pass"} against rules`];
    if (agent) {
      const a = at(agent)!;
      const agentPass =
        net(a) > w.pnl && net(a) > r.pnl && a.maxDrawdown <= w.maxDrawdown && a.cycles >= MIN_CYCLES;
      lines.push(
        `read at day ${day}: ${agent.label} ${agentPass ? "PASSES" : "does not pass"} after API cost (a pass allows a second trial, not live use)`,
      );
    }
    return lines;
  }
  return [`no result: the leader has under ${MIN_CYCLES} cycles at day ${TRIAL_CHECKPOINT_DAYS.at(-1)}`];
}

export function trialReportLines(rows: readonly TrialSummary[], nowMs: number): string[] {
  if (rows.length === 0) return [];
  const f = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
  const lines = [`\n=== range trial, day ${Math.floor((nowMs - rows[0]!.startedAtMs) / DAY_MS)} ===`];
  for (const r of rows) {
    const haltedDays = r.halt ? (nowMs - Date.parse(r.halt.split(" ")[0]!)) / DAY_MS : 0;
    lines.push(
      `${r.label}: total ${f(r.now.pnl)} (realized + unrealized), largest drawdown ${r.now.maxDrawdown.toFixed(2)}, ` +
        `${r.now.cycles} cycle(s), ${r.reranges} re-range(s), now ±${r.widthPct}%, halted ${haltedDays.toFixed(1)} day(s)` +
        (r.halt ? ` — ${r.halt}` : ""),
    );
    if (r.agent) {
      lines.push(
        `  after API cost ${f(net(r.now))} (${r.now.apiCostUsd.toFixed(2)} USD); ` +
          `${r.calls.total} call(s), ${r.calls.failed} failed, ${r.calls.refused} refused`,
      );
    }
  }
  return [...lines, ...luckLines(rows), ...trialVerdict(rows)];
}
