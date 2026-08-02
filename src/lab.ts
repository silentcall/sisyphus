// Shadow lab (BUILD_SPEC.md 12.2, step 18): N shadow engines with different
// configs running SIMULTANEOUSLY against the same live market stream, each
// writing to its own gridbot.shadow.<label>.db. One WebSocket, fanned out
// internally — no extra connections, no API weight, read-only wrt exchange.
//
//   npm run lab -- --matrix lab.config.json     run the variants
//   npm run lab -- --matrix lab.config.json --live-data
//                                                 same, but market data (klines,
//                                                 bookTicker, websocket) is pulled
//                                                 from mainnet instead of testnet.
//                                                 Fills stay 100% simulated via
//                                                 ShadowGateway — no real orders,
//                                                 ever. gridbot.config.json and the
//                                                 real bot are untouched. Live-data
//                                                 runs write to a separate
//                                                 gridbot.shadow.<label>.live.db so
//                                                 histories can never mix.
//   npm run lab -- --report                     compare variants (daily ledger)
//
// Decision rule (12.2, stated in advance — no p-hacking): a variant must beat
// the incumbent config's net PnL over >= 14 days AND >= 30 completed cycles
// before its parameters are adopted, and adoption is a manual config change.
//
// Honest caveat: shadow fills are simulated by price-cross and ignore queue
// position, so fill rates are slightly optimistic — uniformly across variants.
// Valid for COMPARING variants, weak for absolute projection.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { buildConfig, configFingerprint, type GridBotConfig } from "./config.js";
import { GridStore, ledgerEnvironment } from "./state.js";
import { Engine, type GateLike } from "./engine.js";
import { parseSymbolFilters, type SymbolFilters } from "./exchangeFilters.js";
import { RiskMonitor } from "./risk.js";
import { RegimeGate, type Candle } from "./regime.js";
import { BinanceRest } from "./binanceRest.js";
import { MarketStream } from "./binanceWs.js";
import { ShadowGateway, parseKlines } from "./index.js";
import { FileLogger } from "./logger.js";
import { buildDailyStats, type LedgerConfig } from "./report.js";
import type { DayKline } from "./dailyStats.js";

// ---------------------------------------------------------------------------
// Matrix parsing and per-variant config (pure, tested)
// ---------------------------------------------------------------------------

export interface LabVariant {
  label: string;
  overrides: Record<string, unknown>;
}

export function parseMatrix(text: string): LabVariant[] {
  const raw = JSON.parse(text) as unknown;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("matrix must be a non-empty JSON array of { label, overrides }");
  }
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const e = entry as { label?: unknown; overrides?: unknown };
    if (typeof e.label !== "string" || !/^[a-z0-9-]{1,24}$/.test(e.label)) {
      throw new Error(
        `matrix entry ${idx}: label must be kebab-case [a-z0-9-], max 24 chars (it names the DB file)`,
      );
    }
    if (seen.has(e.label)) throw new Error(`duplicate label "${e.label}"`);
    seen.add(e.label);
    const overrides = e.overrides ?? {};
    if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
      throw new Error(`matrix entry "${e.label}": overrides must be an object of config keys`);
    }
    return { label: e.label, overrides: overrides as Record<string, unknown> };
  });
}

/** Variant config = base config file + overrides, forced into shadow mode and
 *  validated by the same rules the real bot enforces. */
export function variantConfig(baseRaw: Record<string, unknown>, v: LabVariant): GridBotConfig {
  if ("symbol" in v.overrides && v.overrides["symbol"] !== baseRaw["symbol"]) {
    throw new Error(`variant "${v.label}": all variants share ONE market stream — symbol cannot differ`);
  }
  if ("useTestnet" in v.overrides) {
    throw new Error(`variant "${v.label}": useTestnet is fixed by the base config`);
  }
  // Stage B is meaningless inside a shadow variant — never inherit it.
  return buildConfig({ ...baseRaw, ...v.overrides, shadowMode: true, autopilotEnabled: false });
}

export function shadowDbPath(label: string, useTestnet: boolean): string {
  return useTestnet ? `gridbot.shadow.${label}.db` : `gridbot.shadow.${label}.live.db`;
}

// ---------------------------------------------------------------------------
// Instances and fan-out
// ---------------------------------------------------------------------------

export interface LabInstance {
  label: string;
  config: GridBotConfig;
  store: GridStore;
  engine: Engine;
  gateway: ShadowGateway;
}

export function createInstances(opts: {
  variants: readonly LabVariant[];
  baseRaw: Record<string, unknown>;
  filters: SymbolFilters;
  seedCandles: readonly Candle[];
  onEvent: (label: string, kind: string, message: string) => void;
  gateFactory?: (config: GridBotConfig) => GateLike;
  dbPathFor?: (label: string, useTestnet: boolean) => string;
  /** Virtual clock for the backtester; every DB timestamp goes through it. */
  nowFn?: () => number;
}): LabInstance[] {
  const nowFn = opts.nowFn ?? Date.now;
  return opts.variants.map((v) => {
    const config = variantConfig(opts.baseRaw, v);
    const store = new GridStore((opts.dbPathFor ?? shadowDbPath)(v.label, config.useTestnet));
    const previousLabConfig = store.getMeta("labConfig");
    if (previousLabConfig !== undefined) {
      let previousUseTestnet: unknown;
      try {
        previousUseTestnet = (JSON.parse(previousLabConfig) as { useTestnet?: unknown }).useTestnet;
      } catch (e) {
        store.close();
        throw e;
      }
      if (previousUseTestnet !== config.useTestnet) {
        store.close();
        throw new Error(
          `variant "${v.label}": existing DB was recorded under useTestnet=${String(previousUseTestnet)}, ` +
            `this run resolves to useTestnet=${config.useTestnet} — pick a different label or remove the DB file`,
        );
      }
    }

    // Shadow orders never survive a restart (same rule as index.ts).
    const leftovers = store.openOrders();
    for (const row of leftovers) store.closeOrder(row.clientOrderId, "EXPIRED");

    // Generation bookkeeping identical to the real bot: a changed variant
    // config starts a fresh grid generation in that variant's DB.
    const fingerprint = configFingerprint(config);
    let generation = Number(store.getMeta("generation") ?? "1");
    const previousFp = store.getMeta("configFingerprint");
    if (previousFp !== undefined && previousFp !== fingerprint) generation += 1;
    store.setMeta("generation", String(generation));
    store.setMeta("configFingerprint", fingerprint);
    store.setMeta(
      "labConfig",
      JSON.stringify({
        label: v.label,
        overrides: v.overrides,
        symbol: config.symbol,
        lowerBound: config.lowerBound,
        upperBound: config.upperBound,
        numGrids: config.numGrids,
        totalQuoteCapital: config.totalQuoteCapital,
        useTestnet: config.useTestnet,
        shadowMode: config.shadowMode,
      }),
    );

    const onEvent = (kind: string, message: string): void => {
      store.addEvent(kind, message, nowFn());
      opts.onEvent(v.label, kind, message);
    };
    let engineRef: Engine | null = null;
    const gateway = new ShadowGateway({
      symbol: config.symbol,
      feePctPerSide: config.feePctPerSide,
      onReport: (r) => void engineRef?.onExecutionReport(r),
      onEvent: (m) => onEvent("shadow", m),
    });
    const gate =
      opts.gateFactory?.(config) ??
      ((): GateLike => {
        const g = new RegimeGate(config);
        g.seed(opts.seedCandles);
        return g;
      })();
    const engine = new Engine({
      config,
      filters: opts.filters,
      store,
      gate,
      risk: new RiskMonitor(config, store),
      gateway,
      alert: () => {}, // the lab never sends Telegram — it is an experiment, not operations
      onEvent,
      generation,
      nowFn,
    });
    engineRef = engine;
    return { label: v.label, config, store, engine, gateway };
  });
}

/** One market stream feeds every variant. Gateway first (simulated fills for
 *  resting shadow orders), then the engine tick — same order as index.ts. */
export function fanOut(instances: readonly LabInstance[]): {
  onBookTicker: (bid: number, ask: number) => void;
  onCandleClose: (c: Candle) => void;
  haltAll: (reason: string) => void;
} {
  return {
    onBookTicker: (bid, ask) => {
      for (const i of instances) {
        i.gateway.onBookTicker(bid, ask);
        void i.engine.onBookTicker(bid, ask);
      }
    },
    onCandleClose: (c) => {
      for (const i of instances) void i.engine.onCandleClose(c);
    },
    haltAll: (reason) => {
      for (const i of instances) void i.engine.haltNow(reason);
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface RunLabOptions {
  liveData?: boolean;
}

export async function runLab(matrixPath: string, opts: RunLabOptions = {}): Promise<void> {
  const variants = parseMatrix(readFileSync(matrixPath, "utf8"));
  const baseRaw = JSON.parse(readFileSync("gridbot.config.json", "utf8")) as Record<string, unknown>;
  const effectiveRaw = opts.liveData ? { ...baseRaw, useTestnet: false } : baseRaw;
  const baseCfg = buildConfig({ ...effectiveRaw, shadowMode: true, autopilotEnabled: false });

  if (opts.liveData) {
    console.log(
      "[lab] LIVE MARKET DATA (mainnet prices) — fills are still 100% simulated, no real orders will ever be placed",
    );
  }

  const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet: baseCfg.useTestnet });
  const info = (await rest.exchangeInfo(baseCfg.symbol)) as { symbols?: unknown[] };
  const filters = parseSymbolFilters(info.symbols?.[0]);
  const seedCandles = parseKlines(await rest.klines(baseCfg.symbol, "1m", 500));
  const book = (await rest.publicGet("/api/v3/ticker/bookTicker", { symbol: baseCfg.symbol })) as {
    bidPrice: string;
    askPrice: string;
  };

  const logger = new FileLogger("gridbot.lab.log");
  const out = (s: string): void => {
    console.log(`[lab] ${s}`);
    logger.line("lab", s);
  };

  const instances = createInstances({
    variants,
    baseRaw: effectiveRaw,
    filters,
    seedCandles,
    onEvent: (label, kind, message) => logger.line(`lab:${label}`, `${kind}: ${message}`),
  });
  for (const i of instances) await i.engine.start(Number(book.bidPrice), Number(book.askPrice));
  const fan = fanOut(instances);

  const market = new MarketStream({
    symbol: baseCfg.symbol,
    useTestnet: baseCfg.useTestnet,
    staleDataHaltSec: baseCfg.staleDataHaltSec,
    onCandleClose: (c) => fan.onCandleClose(c),
    onBookTicker: (bid, ask) => fan.onBookTicker(bid, ask),
    // A dead feed would make every variant look calm — halt them all so the
    // ledger records an honest gap instead of fake quiet.
    onStale: (ms) => {
      out(`market stale ${(ms / 1000).toFixed(0)}s — halting all variants`);
      fan.haltAll("lab market data stale");
    },
    onFatal: (reason) => {
      out(`ws fatal: ${reason}`);
      fan.haltAll(reason);
    },
    onEvent: (m) => logger.line("lab:ws", m),
  });
  market.start();
  out(
    `running ${instances.length} shadow variant(s) on ${baseCfg.symbol}: ${instances.map((i) => i.label).join(", ")}`,
  );
  out("Ctrl+C stops the lab; npm run lab -- --report compares variants");

  const status = setInterval(() => {
    for (const i of instances) {
      const all = i.store.realizedSince(0, {
        symbol: i.config.symbol,
        environment: ledgerEnvironment(i.config),
      });
      out(
        `${i.label}: cycles ${all.cycles} net ${all.pnlQuote.toFixed(4)} | resting ${i.gateway.openCount}${i.engine.halted ? " | HALTED" : ""}`,
      );
    }
  }, 60_000);
  status.unref();

  process.on("SIGINT", () => {
    clearInterval(status);
    market.stop();
    for (const i of instances) i.store.close();
    out("stopped — npm run lab -- --report for the comparison");
    process.exit(0);
  });
}

export interface LabReportOptions {
  directory?: string;
  nowMs?: number;
  restFactory?: (useTestnet: boolean) => BinanceRest;
  fetchKlines?: (
    rest: BinanceRest,
    symbol: string,
    dayStartMs: number,
    dayEndMs: number,
  ) => Promise<DayKline[]>;
  log?: (message: string) => void;
}

export async function labReport(opts: LabReportOptions = {}): Promise<void> {
  const directory = opts.directory ?? ".";
  const log = opts.log ?? console.log;
  const files = readdirSync(directory).filter((f) => /^gridbot\.shadow\.[a-z0-9-]+(\.live)?\.db$/.test(f));
  if (files.length === 0) {
    log("no gridbot.shadow.<label>.db files found — run the lab first");
    return;
  }
  const clients = new Map<boolean, BinanceRest>();
  const restFor = (useTestnet: boolean): BinanceRest => {
    let c = clients.get(useTestnet);
    if (!c) {
      c = opts.restFactory?.(useTestnet) ?? new BinanceRest({ apiKey: "", apiSecret: "", useTestnet });
      clients.set(useTestnet, c);
    }
    return c;
  };
  const cache = new Map<string, Promise<DayKline[]>>();
  const cachedKlines =
    (useTestnet: boolean) =>
    (symbol: string, s: number, e: number): Promise<DayKline[]> => {
      const key = `${useTestnet}:${symbol}:${s}:${e}`;
      let hit = cache.get(key);
      if (!hit) {
        hit = (opts.fetchKlines ?? fetchDayKlines)(restFor(useTestnet), symbol, s, e);
        cache.set(key, hit);
      }
      return hit;
    };

  log("=== lab comparison (shadow fills are optimistic — compare variants, never project income) ===");
  for (const f of files) {
    const store = new GridStore(join(directory, f));
    try {
      const metaRaw = store.getMeta("labConfig");
      if (metaRaw === undefined) {
        log(`${f}: no labConfig meta — skipped`);
        continue;
      }
      const stored = JSON.parse(metaRaw) as Partial<LedgerConfig> & { label: string };
      const lc = { ...stored, shadowMode: stored.shadowMode ?? true } as LedgerConfig & { label: string };
      if (typeof lc.useTestnet !== "boolean") {
        log(`${f}: labConfig.useTestnet is missing or non-boolean — skipped`);
        continue;
      }
      const rows = await buildDailyStats(store, lc, {
        maxDays: 14,
        nowMs: opts.nowMs,
        source: "shadow",
        klinesFor: cachedKlines(lc.useTestnet),
      });
      const all = store.realizedSince(0, {
        symbol: lc.symbol,
        environment: ledgerEnvironment(lc),
      });
      log(`\n${lc.label}  (${JSON.stringify((JSON.parse(metaRaw) as { overrides: unknown }).overrides)})`);
      log(`  total: ${all.cycles} cycle(s), net ${all.pnlQuote >= 0 ? "+" : ""}${all.pnlQuote.toFixed(4)}`);
      for (const r of rows) {
        const cap = r.stats.captureRatio === null ? "-" : r.stats.captureRatio.toFixed(2);
        log(
          `  ${r.day}: cycles ${r.stats.cycles}, net ${r.stats.netQuote >= 0 ? "+" : ""}${r.stats.netQuote.toFixed(4)}, ` +
            `capture ${cap} (${r.stats.zigzagReversals} offered)`,
        );
      }
    } finally {
      store.close();
    }
  }
  log(
    "\nDecision rule (12.2): adopt a variant only after it beats the incumbent's net PnL over >= 14 days" +
      " AND >= 30 completed cycles; adoption is a manual config change.",
  );
}

/** Same chunked fetch report.ts uses (kept here to avoid exporting internals). */
async function fetchDayKlines(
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

export interface LabCliArgs {
  report: boolean;
  matrixPath: string;
  liveData: boolean;
}

export function parseLabArgs(args: readonly string[]): LabCliArgs {
  const mIdx = args.indexOf("--matrix");
  return {
    report: args.includes("--report"),
    matrixPath: mIdx >= 0 ? (args[mIdx + 1] ?? "lab.config.json") : "lab.config.json",
    liveData: args.includes("--live-data"),
  };
}

async function main(): Promise<void> {
  const args = parseLabArgs(process.argv.slice(2));
  if (args.report) {
    await labReport();
    return;
  }
  await runLab(args.matrixPath, { liveData: args.liveData });
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`lab failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
