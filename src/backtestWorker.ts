/**
 * Section 24.2 worker: replays history for the Bot page's backtest preview on
 * its own thread, so the engine's event loop never stalls behind it.
 *
 * It reads public market data only (no API key), runs every variant in shadow
 * mode (lab.variantConfig forces it), never alerts, and removes its artifact
 * database when it finishes. It posts back the allow-listed summary or an
 * error message, nothing else.
 */
import { parentPort, workerData } from "node:worker_threads";

import { runBacktest } from "./backtest.js";
import { BinanceRest } from "./binanceRest.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { summarizeBacktestRun, type BacktestField } from "./backtestPreview.js";

export interface BacktestWorkerInput {
  /** Raw config with the EFFECTIVE useTestnet already applied by the parent:
   *  deployment pins live in the environment, not in the file. */
  baseRaw: Record<string, unknown>;
  overrides: Partial<Record<BacktestField, number>>;
  days: number;
}

async function run(input: BacktestWorkerInput): Promise<void> {
  const symbol = String(input.baseRaw["symbol"]);
  const rest = new BinanceRest({
    apiKey: "",
    apiSecret: "",
    useTestnet: input.baseRaw["useTestnet"] === true,
  });
  const info = (await rest.exchangeInfo(symbol)) as { symbols?: unknown[] };
  const filters = parseSymbolFilters(info.symbols?.[0]);
  const runs = await runBacktest({
    variants: [{ label: "web-preview", overrides: input.overrides }],
    baseRaw: input.baseRaw,
    filters,
    symbol,
    days: input.days,
    rest,
    keepDbs: false,
  });
  const first = runs[0];
  if (!first) throw new Error("the backtest produced no result");
  parentPort?.postMessage({ ok: true, summary: summarizeBacktestRun(first) });
}

if (parentPort) {
  run(workerData as BacktestWorkerInput).catch((e: unknown) => {
    parentPort?.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) });
  });
}
