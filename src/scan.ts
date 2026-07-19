// npm run scan — Stage A advisor (BUILD_SPEC.md Section 11.9). Read-only
// against the exchange (public endpoints only, no credentials needed) and
// safe to run while the bot trades: it reads the DB, writes only scan
// snapshots and the H4 first-seen marker. Places no orders, edits no config.

import { pathToFileURL } from "node:url";

import { loadConfigFile, type GridBotConfig } from "./config.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { GridStore } from "./state.js";
import { RiskMonitor } from "./risk.js";
import {
  sMinFraction, sMinForSymbol, opportunityScore, eligibilityReasons, deriveRange, optimalStep,
  type DerivedRange, type OpportunityScore, type OptimalStep,
} from "./scanner.js";
import { evaluateHealth, gateRedPct, outOfRangePct, emaSlopePctPerHour, type GateTransition, type HealthVerdict } from "./health.js";
import { evaluateRotationRules, evaluateRerangeRules, stageBEventCount, type ScanOutcome } from "./autopilot.js";

const HOUR = 3_600_000;

interface SymbolReport {
  symbol: string;
  eligible: boolean;
  reasons: string[];
  score: OpportunityScore;
  range: DerivedRange | null;
  lastClose: number;
  quoteVolume24h: number;
  /** The per-symbol viable step actually used for this row (13.1). */
  sMin: number;
  /** 13.2: measured optimal step for this symbol (drives range derivation). */
  optimal: OptimalStep | null;
}

function baseUrl(cfg: GridBotConfig): string {
  return cfg.useTestnet ? "https://testnet.binance.vision" : "https://api.binance.com";
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Most recent `count` 1m closes+extremes, oldest first (two paged calls per 11.2). */
async function fetchCloses(base: string, symbol: string, count = 1440): Promise<{ closes: number[]; high: number; low: number }> {
  const rows: unknown[][] = [];
  let endTime: number | null = null;
  while (rows.length < count) {
    const limit = Math.min(720, count - rows.length);
    const url = `${base}/api/v3/klines?symbol=${symbol}&interval=1m&limit=${limit}` + (endTime ? `&endTime=${endTime}` : "");
    const page = (await getJson(url)) as unknown[][];
    if (!Array.isArray(page) || page.length === 0) break;
    rows.unshift(...page);
    endTime = Number(page[0]![0]) - 1;
    if (page.length < limit) break;
  }
  return {
    closes: rows.map((r) => Number(r[4])),
    high: Math.max(...rows.map((r) => Number(r[2]))),
    low: Math.min(...rows.map((r) => Number(r[3]))),
  };
}

/** 'gate' events -> ordered transitions (messages start "gate RED"/"gate GREEN"). */
export function parseGateTransitions(events: readonly { ts: number; message: string }[]): GateTransition[] {
  return [...events]
    .sort((a, b) => a.ts - b.ts)
    .map((e) => ({ ts: e.ts, red: e.message.includes("RED") }));
}

/** R1: incumbent unhealthy on every scan covering the trailing persist window. */
export function unhealthyStreakMs(
  scans: readonly { ts: number; symbol: string; unhealthy: boolean }[],
  symbol: string,
  nowMs: number,
): number {
  let streakStart: number | null = null;
  for (const s of scans) {
    if (s.symbol !== symbol) continue;
    if (s.unhealthy) streakStart ??= s.ts;
    else streakStart = null;
  }
  return streakStart === null ? 0 : nowMs - streakStart;
}

/** Full Stage A scan: fetch, score, persist the snapshot, print the report,
 *  and return the structured outcome (also the Stage B scheduler's input). */
export async function performScan(
  cfg: GridBotConfig,
  store: GridStore,
  out: (s: string) => void,
): Promise<ScanOutcome> {
  const base = baseUrl(cfg);
  const now = Date.now();
  const sMin = sMinFraction(cfg);

  {
    // ---- universe ----------------------------------------------------------
    const info = (await getJson(`${base}/api/v3/exchangeInfo`)) as { symbols: Record<string, unknown>[] };
    const tickers = (await getJson(`${base}/api/v3/ticker/24hr`)) as { symbol: string; quoteVolume: string }[];
    const volume = new Map(tickers.map((t) => [t.symbol, Number(t.quoteVolume)]));
    const incumbentInfo = info.symbols.find((s) => s["symbol"] === cfg.symbol);
    // 13.1: the universe quote asset comes from config (fee promos are usually
    // FDUSD-quoted); the incumbent stays scanned even if quoted differently.
    const quoteAsset = cfg.quoteAsset;

    const universe = info.symbols
      .filter((s) => s["quoteAsset"] === quoteAsset && s["status"] === "TRADING")
      .sort((a, b) => (volume.get(b["symbol"] as string) ?? 0) - (volume.get(a["symbol"] as string) ?? 0))
      .slice(0, cfg.universeTop);
    if (incumbentInfo && !universe.some((s) => s["symbol"] === cfg.symbol)) universe.push(incumbentInfo);
    out(`scanning ${universe.length} ${quoteAsset} pairs on ${cfg.useTestnet ? "TESTNET" : "LIVE"} (top ${cfg.universeTop} by volume)...`);

    // ---- per-symbol metrics (bounded concurrency, ~4 weight/symbol) --------
    const reports: SymbolReport[] = [];
    const queue = [...universe];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
          const symbol = s["symbol"] as string;
          try {
            const filters = parseSymbolFilters(s);
            const { closes, high, low } = await fetchCloses(base, symbol);
            // 13.1: per-symbol sMin — a fee override (e.g. a 0-fee promo pair)
            // lowers the viable step and legitimately raises the score.
            const sMinSym = sMinForSymbol(cfg, symbol);
            const score = opportunityScore(closes, sMinSym);
            // 13.2: s* = argmax Z(s) x (s - roundTripFee) — measured, not predicted.
            const roundTrip = 2 * (cfg.feeOverridesBySymbol[symbol] ?? cfg.feePctPerSide);
            const optimal = optimalStep(closes, sMinSym, roundTrip);
            const reasons = eligibilityReasons(
              {
                symbol, status: s["status"] as string, quoteAsset: s["quoteAsset"] as string,
                baseAsset: s["baseAsset"] as string, quoteVolume24h: volume.get(symbol) ?? 0,
                minNotional: Number(filters.minNotional), livenessValue: score.liveness,
              },
              cfg, quoteAsset,
            );
            const lastClose = closes.at(-1) ?? 0;
            const range = deriveRange({ mid: lastClose, high24h: high, low24h: low }, cfg, filters, sMinSym, optimal.stepFraction);
            if (range === null) reasons.push("no valid range derivable");
            reports.push({ symbol, eligible: reasons.length === 0, reasons, score, range, lastClose, quoteVolume24h: volume.get(symbol) ?? 0, sMin: sMinSym, optimal });
          } catch (e) {
            reports.push({
              symbol, eligible: false, reasons: [`scan failed: ${(e as Error).message}`],
              score: { revPerDay: 0, liveness: 0, score: 0 }, range: null, lastClose: 0, quoteVolume24h: 0,
              sMin: sMinForSymbol(cfg, symbol), optimal: null,
            });
          }
        }
      }),
    );

    // ---- incumbent health ---------------------------------------------------
    const inc = reports.find((r) => r.symbol === cfg.symbol);
    const incCloses24h = inc ? (await fetchCloses(base, cfg.symbol, 1440)).closes : [];
    const generation = Number(store.getMeta("generation") ?? "1");
    const firstOrderTs = store.firstOrderTsForGeneration(generation);
    const gateEvents = parseGateTransitions(store.eventsByKind("gate", 500));
    const risk = new RiskMonitor(cfg, store);
    const unrealized = risk.unrealized(inc?.lastClose ?? 0);
    const nearHaltSince = store.getMeta("nearHaltSinceMs");

    const health: HealthVerdict = evaluateHealth(
      {
        closes24h: incCloses24h, lowerBound: cfg.lowerBound, upperBound: cfg.upperBound,
        cyclesLast72h: store.realizedSince(now - 72 * HOUR).cycles,
        tenureHours: firstOrderTs === null ? 0 : (now - firstOrderTs) / HOUR,
        gateRedPct24h: gateRedPct(gateEvents, now - 24 * HOUR, now),
        unrealizedPnlQuote: unrealized.pnlQuote,
        nearHaltSinceMs: nearHaltSince ? Number(nearHaltSince) : null,
        nowMs: now,
      },
      cfg,
    );
    if (health.nearHaltNow && !nearHaltSince) store.setMeta("nearHaltSinceMs", String(now));
    if (!health.nearHaltNow && nearHaltSince) store.setMeta("nearHaltSinceMs", "");

    // ---- persist the snapshot (11.2: decisions replay from this) -----------
    for (const r of reports) {
      const isInc = r.symbol === cfg.symbol;
      store.addScanRow({
        ts: now, symbol: r.symbol, role: isInc ? "incumbent" : "candidate",
        eligible: r.eligible, unhealthy: isInc ? health.unhealthy : null, score: r.score.score,
        inputs: JSON.stringify({
          reasons: r.reasons, score: r.score, range: r.range, lastClose: r.lastClose,
          quoteVolume24h: r.quoteVolume24h, sMin: r.sMin, optimalStep: r.optimal, ...(isInc ? { health } : {}),
        }),
      });
    }

    // ---- R1-R6 checklist ----------------------------------------------------
    const candidates = reports.filter((r) => r.eligible && r.symbol !== cfg.symbol).sort((a, b) => b.score.score - a.score.score);
    const best = candidates[0];
    const incScore = inc?.score.score ?? 0;
    const streakMs = unhealthyStreakMs(store.incumbentScans(now - 14 * 24 * HOUR), cfg.symbol, now);
    const lastRotationAt = store.getMeta("lastRotationAt");
    // Issue #4 fix: only [stage_b]-tagged rotations consume the R4 budget.
    const rotations30d = stageBEventCount(store.eventsByKind("rotation", 100), now - 30 * 24 * HOUR);
    const lastHalt = store.getMeta("lastHalt");
    const lastStartAt = Number(store.getMeta("lastStartAt") ?? "0");
    const haltedNow = lastHalt !== undefined && Date.parse(lastHalt.split(" ")[0] ?? "") > lastStartAt;
    const heartbeat = Number(store.getMeta("heartbeatTs") ?? "0");

    const rules = evaluateRotationRules(
      {
        unhealthy: health.unhealthy,
        streakMs,
        bestSymbol: best?.symbol ?? null,
        bestScore: best?.score.score ?? 0,
        incumbentScore: incScore,
        lastRotationAtMs: lastRotationAt === undefined ? null : Number(lastRotationAt),
        rotations30d,
        inventoryCostQuote: unrealized.costQuote,
        haltedNow,
        pendingPairCount: store.pendingPairs().length,
        nowMs: now,
      },
      cfg,
    );

    // ---- 13.3 RERANGE checklist --------------------------------------------
    const lastRerangeAt = store.getMeta("lastRerangeAt");
    const rerangeRules = evaluateRerangeRules(
      {
        outOfRangePct24h: outOfRangePct(incCloses24h, cfg.lowerBound, cfg.upperBound),
        trendSlopePctPerHour: emaSlopePctPerHour(incCloses24h, cfg.emaPeriod),
        lastRerangeAtMs: lastRerangeAt ? Number(lastRerangeAt) : null,
        reranges30d: stageBEventCount(store.eventsByKind("rerange", 100), now - 30 * 24 * HOUR),
        inventoryCostQuote: unrealized.costQuote,
        unrealizedPnlQuote: unrealized.pnlQuote,
        haltedNow,
        pendingPairCount: store.pendingPairs().length,
        nowMs: now,
      },
      cfg,
    );
    const rerange = inc?.range ? { rules: rerangeRules, range: inc.range } : null;

    // ---- output -------------------------------------------------------------
    out(`\n=== candidates (eligible ${candidates.length}, sMin ${(sMin * 100).toFixed(2)}%) ===`);
    for (const r of candidates.slice(0, 10)) {
      out(
        `  ${r.symbol.padEnd(12)} score ${r.score.score.toFixed(1).padStart(6)}` +
        ` (${r.score.revPerDay.toFixed(1)} rev/day x ${(r.score.liveness * 100).toFixed(0)}% live)` +
        (r.optimal ? ` s* ${(r.optimal.stepFraction * 100).toFixed(2)}% (${r.optimal.multiple}x)` : "") +
        (r.range ? ` range ${r.range.lowerBound}-${r.range.upperBound} step ${r.range.stepPctAtTop.toFixed(2)}%` : ""),
      );
    }
    out(`\n=== incumbent ${cfg.symbol} ===`);
    out(`  score ${incScore.toFixed(1)} (${(inc?.score.revPerDay ?? 0).toFixed(1)} rev/day x ${((inc?.score.liveness ?? 0) * 100).toFixed(0)}% live)`);
    if (inc?.optimal) {
      out(
        `  optimal step s* ${(inc.optimal.stepFraction * 100).toFixed(2)}% (${inc.optimal.multiple}x sMin, ` +
        `${inc.optimal.candidates.find((c) => c.multiple === inc.optimal!.multiple)?.reversals ?? 0} reversals/24h measured)`,
      );
    }
    out(health.unhealthy ? `  UNHEALTHY:\n${health.reasons.map((r) => `    ${r}`).join("\n")}` : "  healthy — all H rules green");
    out(`\n=== rotation checklist ===`);
    for (const r of rules) out(`  ${r.ok ? "PASS" : "no  "} ${r.name}: ${r.detail}`);
    const allPass = rules.every((r) => r.ok);
    const rerangeAllPass = rerange !== null && rerangeRules.every((r) => r.ok);
    out(`\n=== re-range checklist (13.3) ===`);
    for (const r of rerangeRules) out(`  ${r.ok ? "PASS" : "no  "} ${r.name}: ${r.detail}`);
    out("");
    if (heartbeat > now - 90_000) out("note: the bot is RUNNING (fresh heartbeat) — rotate requires stopping it first.");
    out(allPass && best
      ? `RECOMMENDATION: rotate to ${best.symbol} (range ${best.range?.lowerBound}-${best.range?.upperBound}) — npm run rotate`
      : rerangeAllPass
        ? `RECOMMENDATION: re-range ${cfg.symbol} to ${rerange.range.lowerBound}-${rerange.range.upperBound} — npm run rotate -- --rerange`
        : `RECOMMENDATION: stay on ${cfg.symbol} — ${rules.filter((r) => !r.ok).map((r) => r.name).join(", ")} not met`);

    return {
      ts: now,
      rules,
      best: best && best.range ? { symbol: best.symbol, score: best.score.score, range: best.range } : null,
      unhealthy: health.unhealthy,
      streakMs,
      rerange,
    };
  }
}

async function main(): Promise<void> {
  const cfg = loadConfigFile();
  const store = new GridStore(cfg.shadowMode ? "gridbot.shadow.db" : "gridbot.db");
  try {
    await performScan(cfg, store, (s) => console.log(s));
  } finally {
    store.close();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`scan failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
