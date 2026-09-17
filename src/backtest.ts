// Backtester (BUILD_SPEC.md 12.3, step 19): the same engine-in-shadow the lab
// runs, fed HISTORICAL 1m klines instead of the live stream, at full speed on
// a virtual clock. Purpose: sweep step sizes and range widths over months of
// history — including the trend periods testnet never showed us.
//
//   npm run backtest -- --days 30 [--matrix lab.config.json]
//
// Output: the same daily_stats schema, tagged source='backtest', in
// gridbot.backtest.<label>.db (recreated fresh each run — a backtest is a
// reproducible artifact, not an accumulating log), plus a printed comparison.
//
// Honest label, printed on every run: backtest fills are optimistic — each
// candle replays as open→low/high→close ticks with zero spread and no queue.
// Use for RANKING parameters, never for projecting income.

import { readFileSync, rmSync } from "node:fs";

/** A SQLite database in WAL mode is three files. Deleting only the .db leaves
 *  a -wal that SQLite replays into the next database of the same name, so a
 *  run killed mid-replay would leak its cycles into the next run. */
export function removeDatabaseFiles(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
}
import { pathToFileURL } from "node:url";

import { buildConfig } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { parseSymbolFilters, type SymbolFilters } from "./exchangeFilters.js";
import { createInstances, parseMatrix, type LabInstance, type LabVariant } from "./lab.js";
import { buildDailyStats, type LedgerConfig } from "./report.js";
import type { Candle } from "./regime.js";
import type { DailyStats, DayKline } from "./dailyStats.js";
import { ledgerEnvironment } from "./state.js";

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
const SEED_CANDLES = 500;

export interface BacktestKline extends DayKline {
  open: number;
}

/** In-candle tick order: open, then the extreme nearer the open first, close
 *  last. Deterministic and side-neutral; zero spread (documented optimism). */
export function candleTicks(k: BacktestKline): number[] {
  const extremes = k.close >= k.open ? [k.low, k.high] : [k.high, k.low];
  return [k.open, ...extremes, k.close];
}

/** Synthetic 1bp half-spread: klines carry no book, but a bid==ask book is
 *  CROSSED and the regime gate correctly refuses to trade on one. 1bp is
 *  tighter than any pair we would trade, so it never trips the spread rule. */
export const REPLAY_SPREAD_REL = 1e-4;

/** Replay klines through every instance on a shared virtual clock. The clock
 *  is advanced BEFORE each candle's ticks so fills are stamped inside their
 *  candle's minute, and candle-close events land on the closing timestamp. */
export async function replay(
  instances: readonly LabInstance[],
  klines: readonly BacktestKline[],
  setNow: (ms: number) => void,
): Promise<void> {
  for (const k of klines) {
    setNow(k.openTime);
    for (const price of candleTicks(k)) {
      const ask = price * (1 + REPLAY_SPREAD_REL);
      for (const i of instances) {
        i.gateway.onBookTicker(price, ask);
        await i.engine.onBookTicker(price, ask);
      }
    }
    setNow(k.openTime + MIN_MS - 1);
    const candle: Candle = { openTime: k.openTime, open: k.open, high: k.high, low: k.low, close: k.close };
    for (const i of instances) await i.engine.onCandleClose(candle);
  }
}

export async function fetchHistory(
  rest: BinanceRest,
  symbol: string,
  startMs: number,
  endMs: number,
): Promise<BacktestKline[]> {
  const out: BacktestKline[] = [];
  for (let cursor = startMs; cursor < endMs;) {
    const raw = (await rest.publicGet("/api/v3/klines", {
      symbol,
      interval: "1m",
      startTime: cursor,
      endTime: endMs - 1,
      limit: 1000,
    })) as [number, string, string, string, string][];
    if (!Array.isArray(raw) || raw.length === 0) break;
    for (const k of raw) {
      out.push({
        openTime: k[0],
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
      });
    }
    cursor = raw[raw.length - 1]![0] + MIN_MS;
    if (raw.length < 1000) break;
  }
  return out;
}

export interface BacktestRun {
  label: string;
  symbol: string;
  config: LedgerConfig;
  rows: { day: string; generation: number; stats: DailyStats }[];
  cycles: number;
  netQuote: number;
  halted: boolean;
  haltReason: string | null;
}

/**
 * Fetch history, replay every variant through it, and return the same
 * daily_stats rows the printed comparison is built from. Extracted from main()
 * unchanged so `npm run advise` (20.3/20.4) reuses this machinery rather than
 * copying it; the CLI below is now a caller like any other.
 */
export async function runBacktest(opts: {
  variants: readonly LabVariant[];
  baseRaw: Record<string, unknown>;
  filters: SymbolFilters;
  symbol: string;
  days: number;
  rest: BinanceRest;
  log?: (s: string) => void;
  /** Keeps the per-variant artifact DBs after the run (default: removed). */
  keepDbs?: boolean;
  /** Receives the replayed candles (Section 22 builds its buy-and-hold
   *  benchmark from them rather than fetching the same history twice). */
  onHistory?: (replayKlines: readonly BacktestKline[]) => void;
}): Promise<BacktestRun[]> {
  const log = opts.log ?? (() => {});
  const endMs = Date.now();
  const startMs = endMs - opts.days * DAY_MS - SEED_CANDLES * MIN_MS;
  log(`[backtest] fetching ~${opts.days}d of 1m klines for ${opts.symbol}...`);
  const history = await fetchHistory(opts.rest, opts.symbol, startMs, endMs);
  if (history.length < SEED_CANDLES + 60) throw new Error(`not enough history: got ${history.length} klines`);
  const seed = history.slice(0, SEED_CANDLES);
  const replayKlines = history.slice(SEED_CANDLES);
  log(`[backtest] ${replayKlines.length} candles to replay (${seed.length} seed the gate)`);
  opts.onHistory?.(replayKlines);

  let virtualNow = seed[seed.length - 1]!.openTime + MIN_MS;
  const dbPaths: string[] = [];
  const instances = createInstances({
    variants: opts.variants,
    baseRaw: opts.baseRaw,
    filters: opts.filters,
    seedCandles: seed.map((k) => ({
      openTime: k.openTime,
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
    })),
    onEvent: () => {}, // per-variant DBs record everything; stdout stays readable
    dbPathFor: (label) => {
      const path = `gridbot.backtest.${label}.db`;
      removeDatabaseFiles(path); // reproducible artifact: always start clean, journal included
      dbPaths.push(path);
      return path;
    },
    nowFn: () => virtualNow,
  });

  const first = replayKlines[0]!;
  for (const i of instances) await i.engine.start(first.open, first.open);

  const t0 = Date.now();
  await replay(instances, replayKlines, (ms) => {
    virtualNow = ms;
  });
  log(`[backtest] replayed ${replayKlines.length} candles in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // Same ledger, same comparison, source='backtest' — klines served from memory.
  const byDay = new Map<string, DayKline[]>();
  for (const k of replayKlines) {
    const day = new Date(k.openTime).toISOString().slice(0, 10);
    let arr = byDay.get(day);
    if (!arr) byDay.set(day, (arr = []));
    arr.push(k);
  }

  const runs: BacktestRun[] = [];
  for (const i of instances) {
    const config: LedgerConfig = i.config;
    const rows = await buildDailyStats(i.store, config, {
      maxDays: opts.days + 1,
      nowMs: virtualNow,
      firstActivityMs: replayKlines[0]!.openTime,
      source: "backtest",
      klinesFor: async (_symbol, dayStartMs) =>
        byDay.get(new Date(dayStartMs).toISOString().slice(0, 10)) ?? [],
    });
    const all = i.store.realizedSince(0, {
      symbol: config.symbol,
      environment: ledgerEnvironment(config),
    });
    runs.push({
      label: i.label,
      symbol: config.symbol,
      config,
      rows,
      cycles: all.cycles,
      netQuote: all.pnlQuote,
      halted: i.engine.halted,
      haltReason: i.engine.haltReason ?? null,
    });
    i.store.close();
  }
  // An advisory run leaves no artifacts behind; `npm run backtest` keeps them.
  if (opts.keepDbs !== true) for (const p of dbPaths) removeDatabaseFiles(p);
  return runs;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dIdx = args.indexOf("--days");
  const days = dIdx >= 0 ? Number(args[dIdx + 1]) : 30;
  if (!Number.isFinite(days) || days < 1 || days > 180) throw new Error("--days must be 1..180");
  const mIdx = args.indexOf("--matrix");
  const matrixPath = mIdx >= 0 ? (args[mIdx + 1] ?? "lab.config.json") : "lab.config.json";

  const variants: LabVariant[] = parseMatrix(readFileSync(matrixPath, "utf8"));
  const baseRaw = JSON.parse(readFileSync("gridbot.config.json", "utf8")) as Record<string, unknown>;
  const baseCfg = buildConfig({ ...baseRaw, shadowMode: true, autopilotEnabled: false });

  const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet: baseCfg.useTestnet });
  const info = (await rest.exchangeInfo(baseCfg.symbol)) as { symbols?: unknown[] };
  const filters = parseSymbolFilters(info.symbols?.[0]);

  const runs = await runBacktest({
    variants,
    baseRaw,
    filters,
    symbol: baseCfg.symbol,
    days,
    rest,
    log: (s) => console.log(s),
    keepDbs: true, // `npm run backtest` leaves its artifact DBs for inspection
  });

  console.log("\n=== backtest comparison (fills are optimistic — rank parameters, never project income) ===");
  for (const run of runs) {
    const { rows } = run;
    const captures = rows.map((r) => r.stats.captureRatio).filter((c): c is number => c !== null);
    const meanCapture = captures.length > 0 ? captures.reduce((s, c) => s + c, 0) / captures.length : null;
    const worstDd = Math.min(0, ...rows.map((r) => r.stats.inventoryDrawdownQuote));
    console.log(
      `\n${run.label}: ${run.cycles} cycle(s), net ${run.netQuote >= 0 ? "+" : ""}${run.netQuote.toFixed(4)} over ${rows.length} day(s)` +
        ` | mean capture ${meanCapture === null ? "-" : meanCapture.toFixed(2)} | worst inventory dd ${worstDd.toFixed(2)}` +
        `${run.halted ? " | ended HALTED: " + (run.haltReason ?? "?") : ""}`,
    );
    for (const r of rows) {
      const cap = r.stats.captureRatio === null ? "-" : r.stats.captureRatio.toFixed(2);
      console.log(
        `  ${r.day}: cycles ${r.stats.cycles}, net ${r.stats.netQuote >= 0 ? "+" : ""}${r.stats.netQuote.toFixed(4)}, ` +
          `capture ${cap} (${r.stats.zigzagReversals} offered), oor ${r.stats.outOfRangePct.toFixed(0)}%, dd ${r.stats.inventoryDrawdownQuote.toFixed(2)}`,
      );
    }
  }
  console.log(
    "\nRanking guidance (12.3): prefer the variant with the best NET over the full window that also" +
      " survived its worst day (drawdown within Layer-2 budget). Backtest ranks; the lab (12.2) confirms.",
  );
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`backtest failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
