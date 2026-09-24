// npm run scan — Stage A advisor (BUILD_SPEC.md Section 11.9). Read-only
// against the exchange (public endpoints only) and
// safe to run while the bot trades: it reads the DB, writes only scan
// snapshots and the H4 first-seen marker. Places no orders, edits no config.

import { pathToFileURL } from "node:url";

import { loadConfigFile, loadCredentials, type GridBotConfig } from "./config.js";
import { BinanceRest, type RequestParams } from "./binanceRest.js";
import { parseSymbolFilters, type SymbolFilters } from "./exchangeFilters.js";
import { GridStore, ledgerDatabasePath, ledgerEnvironment } from "./state.js";
import { fetchAdvisories, formatAdvisories, incumbentWarning } from "./advisories.js";
import { RiskMonitor } from "./risk.js";
import {
  sMinFraction,
  sMinForSymbol,
  opportunityScore,
  eligibilityReasons,
  deriveRange,
  optimalStep,
  type DerivedRange,
  type OpportunityScore,
  type OptimalStep,
} from "./scanner.js";
import {
  evaluateHealth,
  gateRedPct,
  outOfRangePct,
  emaSlopePctPerHour,
  type GateTransition,
  type HealthVerdict,
} from "./health.js";
import {
  capturePctPerDay,
  configuredStepPctAtTop,
  formatCandidateTable,
  formatRejectedSection,
} from "./scanReport.js";
import {
  evaluateRotationRules,
  evaluateRerangeRules,
  stageBEventCount,
  type ScanOutcome,
} from "./autopilot.js";

const HOUR = 3_600_000;

export interface SymbolReport {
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
  /** Exchange filters as parsed for this symbol; null when the scan failed.
   *  20.2's sizing needs the real minNotional, not a re-fetched guess. */
  filters: SymbolFilters | null;
}

export interface ScanResult extends ScanOutcome {
  /** Every scanned symbol, eligible or not — 20.1's report and 20.2's sizing
   *  both read these rather than re-deriving anything. */
  reports: SymbolReport[];
}

export interface ScanOptions {
  /** false = do not write scan snapshot rows. An advisory run (20.4) must not
   *  add evidence to the autopilot's R1 unhealthy-streak history. */
  persist?: boolean;
}

export interface MarketDataClient {
  publicGet(path: string, params?: RequestParams): Promise<unknown>;
}

interface KlineValues {
  openTime: number;
  high: number;
  low: number;
  close: number;
}

/** Most recent `count` 1m closes+extremes, oldest first (two paged calls per 11.2). */
async function fetchCloses(
  rest: MarketDataClient,
  symbol: string,
  count = 1440,
): Promise<{ closes: number[]; high: number; low: number }> {
  const rows: KlineValues[] = [];
  let endTime: number | undefined;
  while (rows.length < count) {
    const limit = Math.min(720, count - rows.length);
    const raw = await rest.publicGet("/api/v3/klines", { symbol, interval: "1m", limit, endTime });
    if (!Array.isArray(raw)) throw new Error(`${symbol}: malformed klines response (expected an array)`);
    if (raw.length === 0) break;
    const page = raw.map((value, i): KlineValues => {
      if (!Array.isArray(value)) throw new Error(`${symbol}: malformed klines row ${i} (expected an array)`);
      const numericValues = [value[0], value[2], value[3], value[4]];
      if (
        numericValues.some(
          (n) =>
            (typeof n !== "string" && typeof n !== "number") || (typeof n === "string" && n.trim() === ""),
        )
      ) {
        throw new Error(`${symbol}: malformed klines row ${i} (missing timestamp/high/low/close)`);
      }
      const parsed = {
        openTime: Number(value[0]),
        high: Number(value[2]),
        low: Number(value[3]),
        close: Number(value[4]),
      };
      if (Object.values(parsed).some((n) => !Number.isFinite(n))) {
        throw new Error(`${symbol}: malformed klines row ${i} (non-finite timestamp/high/low/close)`);
      }
      return parsed;
    });
    rows.unshift(...page);
    endTime = page[0]!.openTime - 1;
    if (page.length < limit) break;
  }
  if (rows.length === 0) throw new Error(`${symbol}: empty klines response`);
  return {
    closes: rows.map((r) => r.close),
    high: Math.max(...rows.map((r) => r.high)),
    low: Math.min(...rows.map((r) => r.low)),
  };
}

/** 'gate' events -> ordered transitions (messages start "gate RED"/"gate GREEN"). */
export function parseGateTransitions(events: readonly { ts: number; message: string }[]): GateTransition[] {
  return [...events].sort((a, b) => a.ts - b.ts).map((e) => ({ ts: e.ts, red: e.message.includes("RED") }));
}

/** R1: incumbent unhealthy on every scan covering the trailing persist window. */
export function unhealthyStreakMs(
  scans: readonly { ts: number; symbol: string; unhealthy: boolean }[],
  symbol: string,
  nowMs: number,
  maxGapMs: number,
): number {
  let streakStart: number | null = null;
  let previousTs: number | null = null;
  const relevant = scans.filter((s) => s.symbol === symbol).sort((a, b) => a.ts - b.ts);
  for (const s of relevant) {
    // Exactly maxGapMs remains continuous; only a strictly larger gap breaks R1 evidence.
    if (previousTs !== null && s.ts - previousTs > maxGapMs) streakStart = null;
    if (s.unhealthy) streakStart ??= s.ts;
    else streakStart = null;
    previousTs = s.ts;
  }
  return streakStart === null ? 0 : nowMs - streakStart;
}

/** Full Stage A scan: fetch, score, persist the snapshot, print the report,
 *  and return the structured outcome (also the Stage B scheduler's input). */
export async function performScan(
  cfg: GridBotConfig,
  store: GridStore,
  out: (s: string) => void,
  rest: MarketDataClient,
  opts: ScanOptions = {},
): Promise<ScanResult> {
  const now = Date.now();
  const sMin = sMinFraction(cfg);

  {
    // ---- universe ----------------------------------------------------------
    const infoRaw = await rest.publicGet("/api/v3/exchangeInfo");
    if (
      typeof infoRaw !== "object" ||
      infoRaw === null ||
      !Array.isArray((infoRaw as { symbols?: unknown }).symbols)
    ) {
      throw new Error("malformed exchangeInfo response");
    }
    const info = infoRaw as { symbols: Record<string, unknown>[] };
    const tickersRaw = await rest.publicGet("/api/v3/ticker/24hr");
    if (!Array.isArray(tickersRaw)) throw new Error("malformed ticker/24hr response");
    const tickers = tickersRaw as { symbol: string; quoteVolume: string }[];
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
    out(
      `scanning ${universe.length} ${quoteAsset} pairs on ${cfg.useTestnet ? "TESTNET" : "LIVE"} (top ${cfg.universeTop} by volume)...`,
    );

    // ---- per-symbol metrics (bounded concurrency, ~4 weight/symbol) --------
    const reports: SymbolReport[] = [];
    const marketData = new Map<string, { closes: number[]; high: number; low: number }>();
    const queue = [...universe];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
          const symbol = s["symbol"] as string;
          try {
            const filters = parseSymbolFilters(s);
            const data = await fetchCloses(rest, symbol);
            marketData.set(symbol, data);
            const { closes, high, low } = data;
            // 13.1: per-symbol sMin — a fee override (e.g. a 0-fee promo pair)
            // lowers the viable step and legitimately raises the score.
            const sMinSym = sMinForSymbol(cfg, symbol);
            const score = opportunityScore(closes, sMinSym);
            // 13.2: s* = argmax Z(s) x (s - roundTripFee) — measured, not predicted.
            const roundTrip = 2 * (cfg.feeOverridesBySymbol[symbol] ?? cfg.feePctPerSide);
            const optimal = optimalStep(closes, sMinSym, roundTrip);
            const reasons = eligibilityReasons(
              {
                symbol,
                status: s["status"] as string,
                quoteAsset: s["quoteAsset"] as string,
                baseAsset: s["baseAsset"] as string,
                quoteVolume24h: volume.get(symbol) ?? 0,
                minNotional: Number(filters.minNotional),
                livenessValue: score.liveness,
              },
              cfg,
              quoteAsset,
            );
            const lastClose = closes.at(-1) ?? 0;
            const range = deriveRange(
              { mid: lastClose, high24h: high, low24h: low },
              cfg,
              filters,
              sMinSym,
              optimal.stepFraction,
            );
            if (range === null) reasons.push("no valid range derivable");
            reports.push({
              symbol,
              eligible: reasons.length === 0,
              reasons,
              score,
              range,
              lastClose,
              quoteVolume24h: volume.get(symbol) ?? 0,
              sMin: sMinSym,
              optimal,
              filters,
            });
          } catch (e) {
            reports.push({
              symbol,
              eligible: false,
              reasons: [`scan failed: ${(e as Error).message}`],
              score: { revPerDay: 0, liveness: 0, score: 0 },
              range: null,
              lastClose: 0,
              quoteVolume24h: 0,
              sMin: sMinForSymbol(cfg, symbol),
              optimal: null,
              filters: null,
            });
          }
        }
      }),
    );

    // ---- incumbent health ---------------------------------------------------
    const inc = reports.find((r) => r.symbol === cfg.symbol);
    const incCloses24h = inc
      ? (marketData.get(cfg.symbol) ?? (await fetchCloses(rest, cfg.symbol, 1440))).closes
      : [];
    const generation = Number(store.getMeta("generation") ?? "1");
    const firstOrderTs = store.firstOrderTsForGeneration(generation);
    const gateEvents = parseGateTransitions(store.eventsByKind("gate", 500));
    const risk = new RiskMonitor(cfg, store);
    const unrealized = risk.unrealized(inc?.lastClose ?? 0);
    const nearHaltSince = store.getMeta("nearHaltSinceMs");

    const health: HealthVerdict = evaluateHealth(
      {
        closes24h: incCloses24h,
        lowerBound: cfg.lowerBound,
        upperBound: cfg.upperBound,
        cyclesLast72h: store.realizedSince(now - 72 * HOUR, {
          symbol: cfg.symbol,
          environment: ledgerEnvironment(cfg),
        }).cycles,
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
    for (const r of opts.persist === false ? [] : reports) {
      const isInc = r.symbol === cfg.symbol;
      store.addScanRow({
        ts: now,
        symbol: r.symbol,
        role: isInc ? "incumbent" : "candidate",
        eligible: r.eligible,
        unhealthy: isInc ? health.unhealthy : null,
        score: r.score.score,
        inputs: JSON.stringify({
          reasons: r.reasons,
          score: r.score,
          range: r.range,
          lastClose: r.lastClose,
          quoteVolume24h: r.quoteVolume24h,
          sMin: r.sMin,
          optimalStep: r.optimal,
          ...(isInc ? { health } : {}),
        }),
      });
    }

    // ---- R1-R6 checklist ----------------------------------------------------
    const candidates = reports
      .filter((r) => r.eligible && r.symbol !== cfg.symbol)
      .sort((a, b) => b.score.score - a.score.score);
    const best = candidates[0];
    const incScore = inc?.score.score ?? 0;
    const streakMs = unhealthyStreakMs(
      store.incumbentScans(now - 14 * 24 * HOUR),
      cfg.symbol,
      now,
      1.5 * cfg.scanIntervalHours * HOUR,
    );
    const lastRotationAt = store.getMeta("lastRotationAt");
    // Issue #4 fix: only [stage_b]-tagged rotations consume the R4 budget.
    const rotations30d = stageBEventCount(store.eventsByKind("rotation", 100), now - 30 * 24 * HOUR);
    const lastHalt = store.getMeta("lastHalt");
    const lastStartAt = Number(store.getMeta("lastStartAt") ?? "0");
    // >=: a halt in the same millisecond as the start marker (a hard-halt
    // restart out of range, Amendment 2026-09-24 B) is still a halt.
    const haltedNow = lastHalt !== undefined && Date.parse(lastHalt.split(" ")[0] ?? "") >= lastStartAt;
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
        inventoryBase: unrealized.inventoryBase,
        // No derivable range means nothing to re-range to; 0 makes RR5 fail
        // whenever inventory is held, which is the honest answer.
        targetUpperBound: inc?.range?.upperBound ?? 0,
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
    for (const line of formatCandidateTable(candidates)) out(line);
    // 20.1: rejected pairs used to be invisible, so "no candidates" and "a
    // floor is misconfigured" looked identical from the output.
    const rejected = reports.filter((r) => !r.eligible && r.symbol !== cfg.symbol);
    out(`\n=== rejected (${rejected.length} of ${reports.length} scanned) ===`);
    for (const line of formatRejectedSection(rejected)) out(line);
    out(`\n=== incumbent ${cfg.symbol} ===`);
    out(
      `  score ${incScore.toFixed(1)} (${(inc?.score.revPerDay ?? 0).toFixed(1)} rev/day x ${((inc?.score.liveness ?? 0) * 100).toFixed(0)}% live)`,
    );
    if (inc?.optimal) {
      const capture = capturePctPerDay(inc);
      out(
        `  optimal step s* ${(inc.optimal.stepFraction * 100).toFixed(2)}% (${inc.optimal.multiple}x sMin, ` +
          `${inc.optimal.candidates.find((c) => c.multiple === inc.optimal!.multiple)?.reversals ?? 0} reversals/24h measured` +
          (capture === null ? "" : `, capture ${capture.toFixed(2)}%/d`) +
          `)`,
      );
      // Configured vs derived: the gap is what a re-range would close.
      if (inc.range) {
        const configuredStepPct = configuredStepPctAtTop(cfg);
        out(
          `  configured step ${configuredStepPct.toFixed(2)}% at top on [${cfg.lowerBound}, ${cfg.upperBound}]` +
            ` vs derived ${inc.range.stepPctAtTop.toFixed(2)}% on [${inc.range.lowerBound}, ${inc.range.upperBound}]`,
        );
      }
    }
    out(
      health.unhealthy
        ? `  UNHEALTHY:\n${health.reasons.map((r) => `    ${r}`).join("\n")}`
        : "  healthy — all H rules green",
    );
    // Advisories: exchange announcements as facts, printed beside the numbers.
    // Outside every decision loop — no rule below consults them, and an
    // unreachable feed is reported and then ignored. The incumbent warning
    // comes first: a removal notice for the pair we are trading RIGHT NOW
    // outranks any suggestion about what to trade next.
    // The asset universe comes from the SAME exchangeInfo this scan used, so
    // matching is environment-dependent: on testnet, assets that exist only on
    // live (AEUR, say) cannot be matched and their notices fall into the
    // "further notices" count instead. That is the conservative direction —
    // unmatched is reported as unmatched, never attributed to the wrong coin.
    const baseAssetOf = (sym: Record<string, unknown> | undefined): string =>
      typeof sym?.["baseAsset"] === "string" ? sym["baseAsset"] : "";
    const knownAssets = new Set(info.symbols.map((sym) => baseAssetOf(sym)).filter((a) => a !== ""));
    const advisory = await fetchAdvisories(knownAssets);
    const incumbentBase = baseAssetOf(incumbentInfo);
    const warning =
      incumbentBase === "" ? null : incumbentWarning(advisory.advisories, incumbentBase, cfg.symbol);
    if (warning !== null) out(`\n${warning}`);
    const advisoryBlock = formatAdvisories(advisory.advisories, advisory.unreachable);
    if (advisoryBlock !== "") out(`\n${advisoryBlock}`);

    out(`\n=== rotation checklist ===`);
    for (const r of rules) out(`  ${r.ok ? "PASS" : "no  "} ${r.name}: ${r.detail}`);
    const allPass = rules.every((r) => r.ok);
    const rerangeAllPass = rerange !== null && rerangeRules.every((r) => r.ok);
    out(`\n=== re-range checklist (13.3) ===`);
    for (const r of rerangeRules) out(`  ${r.ok ? "PASS" : "no  "} ${r.name}: ${r.detail}`);
    out("");
    if (heartbeat > now - 90_000)
      out("note: the bot is RUNNING (fresh heartbeat) — rotate requires stopping it first.");
    out(
      allPass && best
        ? `RECOMMENDATION: rotate to ${best.symbol} (range ${best.range?.lowerBound}-${best.range?.upperBound}) — npm run rotate`
        : rerangeAllPass
          ? `RECOMMENDATION: re-range ${cfg.symbol} to ${rerange.range.lowerBound}-${rerange.range.upperBound} — npm run rotate -- --rerange`
          : `RECOMMENDATION: stay on ${cfg.symbol} — ${rules
              .filter((r) => !r.ok)
              .map((r) => r.name)
              .join(", ")} not met`,
    );

    return {
      ts: now,
      rules,
      best: best && best.range ? { symbol: best.symbol, score: best.score.score, range: best.range } : null,
      unhealthy: health.unhealthy,
      streakMs,
      rerange,
      reports,
    };
  }
}

async function main(): Promise<void> {
  const cfg = loadConfigFile();
  const creds = loadCredentials(cfg);
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: cfg.useTestnet,
  });
  const store = new GridStore(ledgerDatabasePath(cfg));
  try {
    await performScan(cfg, store, (s) => console.log(s), rest);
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
