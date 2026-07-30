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
import { pathToFileURL } from "node:url";

import { buildConfig } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { createInstances, parseMatrix, type LabInstance, type LabVariant } from "./lab.js";
import { buildDailyStats, type LedgerConfig } from "./report.js";
import type { Candle } from "./regime.js";
import type { DayKline } from "./dailyStats.js";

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

async function fetchHistory(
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

  const endMs = Date.now();
  const startMs = endMs - days * DAY_MS - SEED_CANDLES * MIN_MS;
  console.log(`[backtest] fetching ~${days}d of 1m klines for ${baseCfg.symbol}...`);
  const history = await fetchHistory(rest, baseCfg.symbol, startMs, endMs);
  if (history.length < SEED_CANDLES + 60) throw new Error(`not enough history: got ${history.length} klines`);
  const seed = history.slice(0, SEED_CANDLES);
  const replayKlines = history.slice(SEED_CANDLES);
  console.log(`[backtest] ${replayKlines.length} candles to replay (${seed.length} seed the gate)`);

  let virtualNow = seed[seed.length - 1]!.openTime + MIN_MS;
  const instances = createInstances({
    variants,
    baseRaw,
    filters,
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
      rmSync(path, { force: true }); // reproducible artifact: always start clean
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
  console.log(
    `[backtest] replayed ${replayKlines.length} candles in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );

  // Same ledger, same comparison, source='backtest' — klines served from memory.
  const byDay = new Map<string, DayKline[]>();
  for (const k of replayKlines) {
    const day = new Date(k.openTime).toISOString().slice(0, 10);
    let arr = byDay.get(day);
    if (!arr) byDay.set(day, (arr = []));
    arr.push(k);
  }
  console.log("\n=== backtest comparison (fills are optimistic — rank parameters, never project income) ===");
  for (const i of instances) {
    const lc: LedgerConfig = i.config;
    const rows = await buildDailyStats(i.store, lc, {
      maxDays: days + 1,
      nowMs: virtualNow,
      firstActivityMs: replayKlines[0]!.openTime,
      source: "backtest",
      klinesFor: async (_symbol, dayStartMs) =>
        byDay.get(new Date(dayStartMs).toISOString().slice(0, 10)) ?? [],
    });
    const all = i.store.realizedSince(0);
    const captures = rows.map((r) => r.stats.captureRatio).filter((c): c is number => c !== null);
    const meanCapture = captures.length > 0 ? captures.reduce((s, c) => s + c, 0) / captures.length : null;
    const worstDd = Math.min(0, ...rows.map((r) => r.stats.inventoryDrawdownQuote));
    console.log(
      `\n${i.label}: ${all.cycles} cycle(s), net ${all.pnlQuote >= 0 ? "+" : ""}${all.pnlQuote.toFixed(4)} over ${rows.length} day(s)` +
        ` | mean capture ${meanCapture === null ? "-" : meanCapture.toFixed(2)} | worst inventory dd ${worstDd.toFixed(2)}` +
        `${i.engine.halted ? " | ended HALTED: " + (i.engine.haltReason ?? "?") : ""}`,
    );
    for (const r of rows) {
      const cap = r.stats.captureRatio === null ? "-" : r.stats.captureRatio.toFixed(2);
      console.log(
        `  ${r.day}: cycles ${r.stats.cycles}, net ${r.stats.netQuote >= 0 ? "+" : ""}${r.stats.netQuote.toFixed(4)}, ` +
          `capture ${cap} (${r.stats.zigzagReversals} offered), oor ${r.stats.outOfRangePct.toFixed(0)}%, dd ${r.stats.inventoryDrawdownQuote.toFixed(2)}`,
      );
    }
    i.store.close();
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
