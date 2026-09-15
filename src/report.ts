// Offline performance report: `npm run report` reads the SQLite DB and prints
// the numbers the Section 9 promotion gates are judged on — cycles/day, net
// PnL, hold times, inventory, order outcomes. Never talks to the exchange,
// never touches the engine; safe to run while the bot trades.

import { pathToFileURL } from "node:url";

import { loadConfigFile, type GridBotConfig } from "./config.js";
import {
  GridStore,
  ledgerDatabasePath,
  ledgerEnvironment,
  modeLabel,
  type CycleRow,
  type LedgerEnvironment,
  type OrderRow,
} from "./state.js";
import { BinanceRest } from "./binanceRest.js";
import { computeDailyStats, type DayKline, type DailyStats } from "./dailyStats.js";
import { parseGateTransitions } from "./scan.js";
import { utcMidnight } from "./risk.js";
import { auditFees, formatFeeAudit, makerRejectStats } from "./feeAudit.js";

// ---------------------------------------------------------------------------
// Pure aggregation helpers (exported for tests)
// ---------------------------------------------------------------------------

export interface CycleTotals {
  cycles: number;
  unvaluedCycles: number;
  grossQuote: number;
  feeQuote: number;
  netQuote: number;
}

export function cycleTotals(cycles: readonly CycleRow[]): CycleTotals {
  let gross = 0;
  let fees = 0;
  const valued = cycles.filter((c) => !c.unvalued);
  for (const c of valued) {
    gross += c.pnlQuote + c.feeQuote;
    fees += c.feeQuote;
  }
  return {
    cycles: valued.length,
    unvaluedCycles: cycles.length - valued.length,
    grossQuote: gross,
    feeQuote: fees,
    netQuote: gross - fees,
  };
}

export function cyclesByLedgerBucket(
  cycles: readonly CycleRow[],
): { key: string; cycles: CycleRow[]; totals: CycleTotals }[] {
  const groups = new Map<string, CycleRow[]>();
  for (const cycle of cycles) {
    const key = `${cycle.environment}/${cycle.symbol}`;
    const rows = groups.get(key) ?? [];
    rows.push(cycle);
    groups.set(key, rows);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, rows]) => ({ key, cycles: rows, totals: cycleTotals(rows) }));
}

export function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Cycles grouped by UTC day, oldest day first. */
export function cyclesByDay(cycles: readonly CycleRow[]): { day: string; totals: CycleTotals }[] {
  const byDay = new Map<string, CycleRow[]>();
  for (const c of cycles) {
    const day = utcDay(c.closedAt);
    const bucket = byDay.get(day);
    if (bucket) bucket.push(c);
    else byDay.set(day, [c]);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, rows]) => ({ day, totals: cycleTotals(rows) }));
}

/** Cycles grouped by generation+level ("g2 L6"), most cycles first. */
export function cyclesByLevel(cycles: readonly CycleRow[]): { key: string; totals: CycleTotals }[] {
  const byLevel = new Map<string, CycleRow[]>();
  for (const c of cycles) {
    const key = `g${c.generation} L${c.level}`;
    const bucket = byLevel.get(key);
    if (bucket) bucket.push(c);
    else byLevel.set(key, [c]);
  }
  return [...byLevel.entries()]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([key, rows]) => ({ key, totals: cycleTotals(rows) }));
}

/**
 * Hold time per cycle: paired BUY's fill time (its final update) -> cycle close.
 * Cycles whose buy row is missing (adopted "unknown") are skipped.
 */
export function holdMinutes(
  cycles: readonly CycleRow[],
  getOrder: (clientOrderId: string) => OrderRow | undefined,
): number[] {
  const out: number[] = [];
  for (const c of cycles) {
    const buy = getOrder(c.buyClientOrderId);
    if (!buy || buy.updatedAt <= 0 || c.closedAt < buy.updatedAt) continue;
    out.push((c.closedAt - buy.updatedAt) / 60_000);
  }
  return out;
}

/** Base bought and not yet sold back, with its cost basis, from open SELL rows. */
export function openInventory(
  openOrders: readonly OrderRow[],
  getOrder: (clientOrderId: string) => OrderRow | undefined,
): { base: number; costQuote: number; sells: number } {
  let base = 0;
  let costQuote = 0;
  let sells = 0;
  for (const row of openOrders) {
    if (row.side !== "SELL") continue;
    const remaining = Number(row.origQty) - Number(row.executedQty);
    if (!(remaining > 0)) continue;
    sells++;
    base += remaining;
    const buy = row.pairClientOrderId ? getOrder(row.pairClientOrderId) : undefined;
    costQuote +=
      buy && Number(buy.executedQty) > 0
        ? ((Number(buy.cummulativeQuoteQty) + buy.feeQuote) / Number(buy.executedQty)) * remaining
        : Number(row.price) * remaining;
  }
  return { base, costQuote, sells };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const q = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(4)}`;

export function formatReport(input: {
  mode: string;
  symbol: string;
  /** CLI-only provenance. HTTP callers omit it because client responses must
   *  never disclose host filesystem layout (21.3a). */
  dbPath?: string;
  nowMs: number;
  firstActivityMs: number | null;
  cycles: readonly CycleRow[];
  holds: readonly number[];
  inventory: { base: number; costQuote: number; sells: number };
  orderCounts: readonly { symbol: string; side: string; status: string; n: number }[];
  totalQuoteCapital: number;
  feesRecordedZero: boolean;
  /** The configured assumption the measured rate is judged against. */
  feePctPerSide: number;
  bankedQuote?: number;
  cycleScopeLabel?: string;
}): string {
  const lines: string[] = [];
  const all = cycleTotals(input.cycles);
  const days =
    input.firstActivityMs !== null
      ? Math.max((input.nowMs - input.firstActivityMs) / 86_400_000, 1 / 24)
      : null;

  lines.push(
    `GridBot report — ${input.mode} ${input.symbol}` +
      (input.dbPath === undefined ? "" : ` (${input.dbPath})`),
  );
  if (days !== null)
    lines.push(`period: ${new Date(input.firstActivityMs!).toISOString()} -> now (${days.toFixed(1)} days)`);
  lines.push("");

  lines.push(`Realized cycles (net of recorded fees)`);
  lines.push(
    `  ${input.cycleScopeLabel ?? "all-time"}: ${all.cycles} cycle(s), net ${q(all.netQuote)} (gross ${q(all.grossQuote)}, fees ${all.feeQuote.toFixed(4)})`,
  );
  if (all.unvaluedCycles > 0) {
    lines.push(`  unvalued: ${all.unvaluedCycles} cycle(s), excluded from realized and banking totals`);
  }
  if ((input.bankedQuote ?? 0) > 0) {
    lines.push(`  banked: ${q(input.bankedQuote!)} (Section 11.8 ledger — move it off the exchange)`);
  }
  for (const { day, totals } of cyclesByDay(input.cycles))
    lines.push(`  ${day}: ${totals.cycles} cycle(s), net ${q(totals.netQuote)}`);
  for (const { key, totals } of cyclesByLevel(input.cycles))
    lines.push(`  ${key}: ${totals.cycles} cycle(s), net ${q(totals.netQuote)}`);
  if (input.holds.length > 0) {
    const sorted = [...input.holds].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    lines.push(
      `  hold time (buy fill -> cycle close): median ${median.toFixed(0)} min over ${sorted.length} cycle(s)`,
    );
  }
  lines.push("");

  lines.push(`Open inventory (from resting sell orders)`);
  lines.push(
    input.inventory.sells === 0
      ? `  none — no base held awaiting a paired sell`
      : `  ${input.inventory.base.toFixed(8)} base across ${input.inventory.sells} resting sell(s), cost basis ${input.inventory.costQuote.toFixed(4)} quote`,
  );
  lines.push("");

  lines.push(`Orders by symbol`);
  const bySymbol = new Map<string, string[]>();
  for (const c of input.orderCounts) {
    const bucket = bySymbol.get(c.symbol) ?? [];
    bucket.push(`${c.side} ${c.status} ×${c.n}`);
    bySymbol.set(c.symbol, bucket);
  }
  for (const [sym, parts] of bySymbol) lines.push(`  ${sym}: ${parts.join(", ")}`);
  lines.push("");

  // feePctPerSide is an assumption the step floor and capture ratio are both
  // computed from. Measuring it against what was actually charged is the only
  // way a wrong one ever surfaces.
  lines.push(
    formatFeeAudit(
      auditFees(
        input.cycles.filter((c) => !c.unvalued),
        input.feePctPerSide,
      ),
      makerRejectStats(input.orderCounts, input.symbol),
    ),
  );
  lines.push("");

  if (days !== null && all.cycles > 0) {
    const perDay = all.netQuote / days;
    const pctMonth = ((perDay * 30) / input.totalQuoteCapital) * 100;
    lines.push(`Run rate (informational, small sample)`);
    lines.push(
      `  ${q(perDay)} quote/day -> ~${q(perDay * 30)}/month = ${pctMonth.toFixed(2)}%/month on ${input.totalQuoteCapital} capital`,
    );
  }
  if (input.feesRecordedZero) {
    lines.push(`  NOTE: recorded fees are zero (testnet charges no commission) — live fees would`);
    lines.push(`  cost ~0.2% of notional per cycle, so subtract ~0.02 quote per 10-quote cycle.`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Daily ledger (BUILD_SPEC.md 12.1, step 17)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 3_600_000;

/** One line per (day, generation): the metrics that tell us WHY a day was
 *  slow — capture ratio above all. */
export function formatDailyStats(rows: { day: string; generation: number; stats: DailyStats }[]): string {
  const lines = ["", "Daily ledger (12.1) — capture = cycles / reversals the market offered at our step"];
  if (rows.length === 0) {
    lines.push("  (no complete data yet)");
    return lines.join("\n");
  }
  for (const { day, generation, stats: s } of rows) {
    const capture =
      s.captureRatio === null ? `-/-${""}` : `${s.cycles}/${s.zigzagReversals}=${s.captureRatio.toFixed(2)}`;
    lines.push(
      `  ${day}  g${generation}  cycles ${s.cycles}  net ${q(s.netQuote)}  capture ${capture}  ` +
        `gate-red ${s.gateRedPct.toFixed(0)}%  out-of-range ${s.outOfRangePct.toFixed(0)}%  ` +
        `inventory ${s.inventoryPctTW.toFixed(0)}%tw  worst-dd ${s.inventoryDrawdownQuote.toFixed(2)}` +
        (s.medianFillLatencyMin !== null ? `  fill-lat ${s.medianFillLatencyMin.toFixed(0)}m` : ""),
    );
  }
  lines.push("  capture near 0 with reversals > 0 = OUR step/range missed a market that was cycling.");
  return lines.join("\n");
}

/** Fetch one UTC day of 1m klines (two chunks — the API caps at 1000). */
export async function dayKlines(
  rest: BinanceRest,
  symbol: string,
  dayStartMs: number,
  dayEndMs: number,
): Promise<DayKline[]> {
  const out: DayKline[] = [];
  for (let cursor = dayStartMs; cursor < dayEndMs;) {
    const raw = (await rest.publicGet("/api/v3/klines", {
      symbol,
      interval: "1m",
      startTime: cursor,
      endTime: dayEndMs - 1,
      limit: 1000,
    })) as [number, string, string, string, string][];
    if (!Array.isArray(raw) || raw.length === 0) break;
    for (const k of raw)
      out.push({ openTime: k[0], high: Number(k[2]), low: Number(k[3]), close: Number(k[4]) });
    cursor = raw[raw.length - 1]![0] + 60_000;
    if (raw.length < 1000) break;
  }
  return out;
}

/** The config slice the ledger needs — the lab report passes a stored subset. */
/** The daily_stats `source` tag a ledger environment writes under. ONE rule
 *  for the CLI report, the in-process ledger and the validation harness, so
 *  their rows are the same rows (23.3). */
export function dailyStatsSourceFor(environment: LedgerEnvironment): "live" | "shadow" {
  return environment === "shadow" || environment === "shadow-live" ? "shadow" : "live";
}

export type LedgerConfig = Pick<
  GridBotConfig,
  "symbol" | "lowerBound" | "upperBound" | "numGrids" | "totalQuoteCapital" | "useTestnet" | "shadowMode"
>;

export interface BuildDailyStatsOptions {
  maxDays?: number;
  nowMs?: number;
  /** daily_stats source tag: live (default) | shadow | backtest. */
  source?: string;
  /** Kline supplier override (the lab report shares one cache across variants). */
  klinesFor?: (symbol: string, dayStartMs: number, dayEndMs: number) => Promise<DayKline[]>;
  /** Explicit window start (backtests know theirs; default = first DB activity). */
  firstActivityMs?: number;
  /** 23.3: decide whether a computed day may overwrite what is persisted.
   *  `observed` is the number of klines this pass saw for the day, and
   *  `coverage` that count ÷ the day's elapsed minutes. The in-process ledger
   *  compares on the COUNT: it only grows for a continuously observing
   *  process (a dropped candle cannot lower it, where it would lower the
   *  ratio for the rest of the day), and a restart's hour can never exceed a
   *  whole day's. Default: always persist (REST paths fetch full history). */
  shouldPersist?: (day: string, observed: { klines: number; coverage: number }) => boolean;
}

/** Compute, persist, and return the last `maxDays` UTC days of stats. Kline
 *  history is fetched for the CURRENT symbol only, so days before a symbol
 *  switch are skipped (their cycles live in the archived run anyway). */
export async function buildDailyStats(
  store: GridStore,
  config: LedgerConfig,
  opts: BuildDailyStatsOptions = {},
): Promise<{ day: string; generation: number; stats: DailyStats }[]> {
  const { maxDays = 7, nowMs = Date.now(), source = dailyStatsSourceFor(ledgerEnvironment(config)) } = opts;
  const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet: config.useTestnet });
  const klinesFor = opts.klinesFor ?? ((symbol, s, e) => dayKlines(rest, symbol, s, e));
  const gates = parseGateTransitions(store.eventsByKind("gate", 1_000_000));
  // The inventory timeline must agree with what the ledger says the bot
  // holds: grid fills net of base fees, disposals as sells, imports as buys.
  const fills = store.inventoryFlow(config.symbol);
  const environment = ledgerEnvironment(config);
  const cycles = store.allCycles({ symbol: config.symbol, environment });
  const mid = (config.lowerBound + config.upperBound) / 2;
  const stepFraction = (config.upperBound - config.lowerBound) / config.numGrids / mid;
  const currentGen = Number(store.getMeta("generation") ?? "1");
  const generationStarts = store.generationFirstOrderTimes();
  /** A quiet day belongs to the latest generation that had placed an order
   *  by the day's end — never to the current one merely because the row is
   *  computed now, which would stamp pre-re-range days with the new entry. */
  const generationOnDay = (dayEndMs: number): number => {
    let g: number | null = null;
    for (const s of generationStarts) if (s.firstOrderTs < dayEndMs) g = s.generation;
    return g ?? currentGen;
  };

  const firstActivity =
    opts.firstActivityMs ?? Math.min(...fills.map((f) => f.ts), ...cycles.map((c) => c.closedAt), nowMs);
  const firstDay = Math.max(utcMidnight(firstActivity), utcMidnight(nowMs) - (maxDays - 1) * DAY_MS);

  // This runs every five minutes inside the trading process (23.3), so the
  // per-pass work must not grow with run length: only cycles inside the
  // window are looked up, each BUY order once, before the day loop.
  const windowCycles = cycles.filter((c) => c.closedAt >= firstDay && c.closedAt < nowMs);
  const dayCycleInputs = windowCycles
    .filter((c) => !c.unvalued)
    .map((c) => ({
      closedAt: c.closedAt,
      pnlQuote: c.pnlQuote,
      feeQuote: c.feeQuote,
      buyCreatedAt: store.getOrder(c.buyClientOrderId)?.createdAt ?? null,
    }));

  const rows: { day: string; generation: number; stats: DailyStats }[] = [];
  for (let dayStart = firstDay; dayStart < nowMs; dayStart += DAY_MS) {
    const dayEnd = Math.min(dayStart + DAY_MS, nowMs);
    const klines = await klinesFor(config.symbol, dayStart, dayEnd);
    if (klines.length === 0) continue;
    const dayCycles = windowCycles.filter((c) => c.closedAt >= dayStart && c.closedAt < dayEnd);
    const stats = computeDailyStats({
      dayStartMs: dayStart,
      dayEndMs: dayEnd,
      cycles: dayCycleInputs,
      fills,
      gateTransitions: gates,
      klines,
      stepFraction,
      lowerBound: config.lowerBound,
      upperBound: config.upperBound,
      totalQuoteCapital: config.totalQuoteCapital,
    });
    const generation = dayCycles.at(-1)?.generation ?? generationOnDay(dayEnd);
    const day = new Date(dayStart).toISOString().slice(0, 10);
    const klineCoverage = Math.min(1, klines.length / Math.max(1, (dayEnd - dayStart) / 60_000));
    if (
      opts.shouldPersist === undefined ||
      opts.shouldPersist(day, { klines: klines.length, coverage: klineCoverage })
    ) {
      store.upsertDailyStats({
        day,
        generation,
        source,
        symbol: config.symbol,
        stats,
        klineCoverage,
        klineCount: klines.length,
        now: nowMs,
      });
    }
    rows.push({ day, generation, stats });
  }
  return rows;
}

/**
 * The core report as text, from the database alone.
 *
 * Deliberately excludes the daily ledger: buildDailyStats fetches klines, and
 * this runs inside the process holding live orders when the web panel asks for
 * it. Network in a request handler on the trading event loop is not a trade
 * worth making. The CLI prints the ledger separately, after this.
 */
export function buildReportText(
  store: GridStore,
  config: GridBotConfig,
  nowMs: number,
  dbPath?: string,
): string {
  const environment = ledgerEnvironment(config);
  const cycles = store.allCycles({ symbol: config.symbol, environment });
  const getOrder = (id: string): OrderRow | undefined => store.getOrder(id);
  return formatReport({
    mode: modeLabel(config),
    symbol: config.symbol,
    dbPath,
    nowMs,
    firstActivityMs: store.firstEventTs(),
    feePctPerSide: config.feePctPerSide,
    cycles,
    holds: holdMinutes(cycles, getOrder),
    inventory: openInventory(store.openOrders(), getOrder),
    orderCounts: store.orderCounts(),
    totalQuoteCapital: config.totalQuoteCapital,
    feesRecordedZero: cycles.length > 0 && cycles.every((c) => c.feeQuote === 0),
    bankedQuote: store.bankedTotal(environment),
  });
}

/** The live process refreshes this bounded projection on its heartbeat. HTTP
 * requests only read the resulting string; they never scan history or perform
 * per-cycle SQLite lookups themselves. */
export const WEB_REPORT_CYCLE_LIMIT = 500;

export function buildWebReportText(
  store: GridStore,
  config: GridBotConfig,
  nowMs: number,
  cycleLimit = WEB_REPORT_CYCLE_LIMIT,
): string {
  const environment = ledgerEnvironment(config);
  const boundedLimit = Math.max(1, Math.min(WEB_REPORT_CYCLE_LIMIT, Math.trunc(cycleLimit)));
  const cycles = store.recentCycles(boundedLimit, { symbol: config.symbol, environment });
  const getOrder = (id: string): OrderRow | undefined => store.getOrder(id);
  return formatReport({
    mode: modeLabel(config),
    symbol: config.symbol,
    nowMs,
    // A bounded tail must not masquerade as deployment-wide history or be
    // extrapolated into an all-time run rate.
    firstActivityMs: null,
    feePctPerSide: config.feePctPerSide,
    cycles,
    cycleScopeLabel: `latest ${cycles.length} cycle(s), capped at ${boundedLimit}`,
    holds: holdMinutes(cycles, getOrder),
    inventory: openInventory(store.openOrders(), getOrder),
    orderCounts: store.orderCounts(),
    totalQuoteCapital: config.totalQuoteCapital,
    feesRecordedZero: cycles.length > 0 && cycles.every((c) => c.feeQuote === 0),
    bankedQuote: store.bankedTotal(environment),
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = loadConfigFile();
  const dbPath = ledgerDatabasePath(config);
  const store = new GridStore(dbPath);
  try {
    const allCycleBuckets = cyclesByLedgerBucket(store.allCycles());
    console.log(buildReportText(store, config, Date.now(), dbPath));
    if (allCycleBuckets.length > 0) {
      console.log("\nCycle ledger buckets (environment/symbol)");
      for (const bucket of allCycleBuckets) {
        console.log(
          `  ${bucket.key}: ${bucket.totals.cycles} cycle(s), net ${bucket.totals.netQuote >= 0 ? "+" : ""}${bucket.totals.netQuote.toFixed(4)}`,
        );
      }
    }
    try {
      console.log(formatDailyStats(await buildDailyStats(store, config)));
    } catch (e) {
      // The core report must never die on a kline fetch: the ledger is additive.
      console.log(`\nDaily ledger (12.1): unavailable — ${(e as Error).message}`);
    }
  } finally {
    store.close();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) void main();
