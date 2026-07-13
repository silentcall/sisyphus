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
  sMinFraction, opportunityScore, scoreImprovementRatio, eligibilityReasons, deriveRange,
  type DerivedRange, type OpportunityScore,
} from "./scanner.js";
import { evaluateHealth, gateRedPct, type GateTransition, type HealthVerdict } from "./health.js";

const HOUR = 3_600_000;

interface SymbolReport {
  symbol: string;
  eligible: boolean;
  reasons: string[];
  score: OpportunityScore;
  range: DerivedRange | null;
  lastClose: number;
  quoteVolume24h: number;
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

async function main(): Promise<void> {
  const cfg = loadConfigFile();
  const base = baseUrl(cfg);
  const store = new GridStore(cfg.shadowMode ? "gridbot.shadow.db" : "gridbot.db");
  const now = Date.now();
  const sMin = sMinFraction(cfg);
  const out = (s: string): void => console.log(s);

  try {
    // ---- universe ----------------------------------------------------------
    const info = (await getJson(`${base}/api/v3/exchangeInfo`)) as { symbols: Record<string, unknown>[] };
    const tickers = (await getJson(`${base}/api/v3/ticker/24hr`)) as { symbol: string; quoteVolume: string }[];
    const volume = new Map(tickers.map((t) => [t.symbol, Number(t.quoteVolume)]));
    const incumbentInfo = info.symbols.find((s) => s["symbol"] === cfg.symbol);
    const quoteAsset = (incumbentInfo?.["quoteAsset"] as string) ?? "USDT";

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
            const score = opportunityScore(closes, sMin);
            const reasons = eligibilityReasons(
              {
                symbol, status: s["status"] as string, quoteAsset: s["quoteAsset"] as string,
                baseAsset: s["baseAsset"] as string, quoteVolume24h: volume.get(symbol) ?? 0,
                minNotional: Number(filters.minNotional), livenessValue: score.liveness,
              },
              cfg, quoteAsset,
            );
            const lastClose = closes.at(-1) ?? 0;
            const range = deriveRange({ mid: lastClose, high24h: high, low24h: low }, cfg, filters);
            if (range === null) reasons.push("no valid range derivable");
            reports.push({ symbol, eligible: reasons.length === 0, reasons, score, range, lastClose, quoteVolume24h: volume.get(symbol) ?? 0 });
          } catch (e) {
            reports.push({
              symbol, eligible: false, reasons: [`scan failed: ${(e as Error).message}`],
              score: { revPerDay: 0, liveness: 0, score: 0 }, range: null, lastClose: 0, quoteVolume24h: 0,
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
          quoteVolume24h: r.quoteVolume24h, sMin, ...(isInc ? { health } : {}),
        }),
      });
    }

    // ---- R1-R6 checklist ----------------------------------------------------
    const candidates = reports.filter((r) => r.eligible && r.symbol !== cfg.symbol).sort((a, b) => b.score.score - a.score.score);
    const best = candidates[0];
    const incScore = inc?.score.score ?? 0;
    const streakMs = unhealthyStreakMs(store.incumbentScans(now - 14 * 24 * HOUR), cfg.symbol, now);
    const lastRotationAt = store.getMeta("lastRotationAt");
    const rotations30d = store.eventsByKind("rotation", 100).filter((e) => e.ts >= now - 30 * 24 * HOUR).length;
    const lastHalt = store.getMeta("lastHalt");
    const lastStartAt = Number(store.getMeta("lastStartAt") ?? "0");
    const haltedNow = lastHalt !== undefined && Date.parse(lastHalt.split(" ")[0] ?? "") > lastStartAt;
    const heartbeat = Number(store.getMeta("heartbeatTs") ?? "0");

    const rules: [string, boolean, string][] = [
      ["R1 persistence", health.unhealthy && streakMs >= cfg.unhealthyPersistHours * HOUR,
        health.unhealthy ? `unhealthy streak ${(streakMs / HOUR).toFixed(1)}h of ${cfg.unhealthyPersistHours}h required` : "incumbent is healthy"],
      ["R2 improvement", best !== undefined && scoreImprovementRatio(best.score.score, incScore) >= cfg.minScoreImprovement,
        best ? `best ${best.symbol} ${best.score.score.toFixed(1)} vs incumbent ${incScore.toFixed(1)} = ${scoreImprovementRatio(best.score.score, incScore).toFixed(2)}x (need ${cfg.minScoreImprovement}x)` : "no eligible candidate"],
      ["R3 dwell", lastRotationAt === undefined || now - Number(lastRotationAt) >= cfg.dwellDays * 24 * HOUR,
        lastRotationAt ? `last rotation ${((now - Number(lastRotationAt)) / (24 * HOUR)).toFixed(1)}d ago (need ${cfg.dwellDays}d)` : "no rotations yet"],
      ["R4 budget", rotations30d < cfg.maxRotationsPer30d, `${rotations30d}/${cfg.maxRotationsPer30d} rotations in 30d (Stage B only — manual is never blocked)`],
      ["R5 inventory", unrealized.costQuote <= cfg.maxRotateInventoryQuote,
        `held inventory ${unrealized.costQuote.toFixed(2)} quote at cost (max ${cfg.maxRotateInventoryQuote})`],
      ["R6 sane state", !haltedNow && store.pendingPairs().length === 0,
        haltedNow ? "bot is HALTED — resolve the halt first, halts dominate rotation" : store.pendingPairs().length > 0 ? "PENDING_PAIR outstanding" : "no halt, no pending pairs"],
    ];

    // ---- output -------------------------------------------------------------
    out(`\n=== candidates (eligible ${candidates.length}, sMin ${(sMin * 100).toFixed(2)}%) ===`);
    for (const r of candidates.slice(0, 10)) {
      out(
        `  ${r.symbol.padEnd(12)} score ${r.score.score.toFixed(1).padStart(6)}` +
        ` (${r.score.revPerDay.toFixed(1)} rev/day x ${(r.score.liveness * 100).toFixed(0)}% live)` +
        (r.range ? ` range ${r.range.lowerBound}-${r.range.upperBound} step ${r.range.stepPctAtTop.toFixed(2)}%` : ""),
      );
    }
    out(`\n=== incumbent ${cfg.symbol} ===`);
    out(`  score ${incScore.toFixed(1)} (${(inc?.score.revPerDay ?? 0).toFixed(1)} rev/day x ${((inc?.score.liveness ?? 0) * 100).toFixed(0)}% live)`);
    out(health.unhealthy ? `  UNHEALTHY:\n${health.reasons.map((r) => `    ${r}`).join("\n")}` : "  healthy — all H rules green");
    out(`\n=== rotation checklist ===`);
    for (const [name, ok, detail] of rules) out(`  ${ok ? "PASS" : "no  "} ${name}: ${detail}`);
    const allPass = rules.every(([, ok]) => ok);
    out("");
    if (heartbeat > now - 90_000) out("note: the bot is RUNNING (fresh heartbeat) — rotate requires stopping it first.");
    out(allPass && best
      ? `RECOMMENDATION: rotate to ${best.symbol} (range ${best.range?.lowerBound}-${best.range?.upperBound}) — npm run rotate`
      : `RECOMMENDATION: stay on ${cfg.symbol} — ${rules.filter(([, ok]) => !ok).map(([n]) => n).join(", ")} not met`);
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
