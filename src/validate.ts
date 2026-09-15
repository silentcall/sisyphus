// `npm run validate` — the offline validation harness (BUILD_SPEC.md Section
// 22, steps 50/51). Answers the two questions Section 12 does not: was the
// return worth the risk, and would doing nothing have beaten it.
//
// Two paths, one set of metrics:
//   npm run validate                        — this ledger's own days
//   npm run validate -- --matrix lab.config.json --days 180 --folds 4
//                                           — backtest sweep + walk-forward
//
// This command is offline and read-only with respect to the bot: it ranks and
// disqualifies, it never adopts a parameter (22.4). It is deliberately NOT
// wired into `npm run report` — Sharpe on the daily operational report would
// be read as a live KPI, which 18.3 declined to make it (22.6).

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { BinanceRest } from "./binanceRest.js";
import { type BacktestKline, runBacktest } from "./backtest.js";
import { buildConfig, loadConfigFile } from "./config.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { parseMatrix, type LabVariant } from "./lab.js";
import { buildDailyStats, dailyStatsSourceFor, dayKlines, type LedgerConfig } from "./report.js";
import { GridStore, ledgerDatabasePath, ledgerEnvironment, modeLabel } from "./state.js";
import type { DayKline } from "./dailyStats.js";
import {
  DISCLAIMER,
  MIN_OBS,
  buildEquityCurve,
  buyAndHoldCurve,
  decayPct,
  riskAdjusted,
  splitFolds,
  stabilityVerdict,
  type DayEquityInput,
  type EquityPoint,
  type Ratio,
  type RiskAdjusted,
} from "./validation.js";

// ---------------------------------------------------------------------------
// Formatting (pure)
// ---------------------------------------------------------------------------

/** A ratio prints its number or the reason it has none — never a blank. */
export function formatRatio(r: Ratio): string {
  return r.value === null ? (r.note ?? "unavailable") : r.value.toFixed(2);
}

function signed(n: number, digits = 2): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;
}

export function formatRiskAdjusted(label: string, m: RiskAdjusted): string {
  const dd = m.drawdown;
  const recovery =
    dd.quote === 0
      ? ""
      : dd.daysToRecovery === null
        ? ", never recovered in-window"
        : `, recovered in ${dd.daysToRecovery}d`;
  return [
    `${label}`,
    `  total return      ${signed(m.totalReturnPct)}% of allocation (equity ${signed(m.finalEquityQuote, 4)} quote)`,
    `  Sharpe (n=${m.n})      ${formatRatio(m.sharpe)}`,
    `  Sortino (n=${m.n})     ${formatRatio(m.sortino)}`,
    `  max drawdown      ${dd.quote.toFixed(4)} quote (${dd.pct.toFixed(2)}% of allocation)` +
      `${dd.troughDay === null ? "" : ` — peak ${dd.peakDay} to trough ${dd.troughDay}${recovery}`}`,
  ].join("\n");
}

/** The equity-drawdown figure above and `inventoryDrawdownQuote` are different
 *  metrics; 22.2 forbids printing them adjacent without saying so. */
const DRAWDOWN_NOTE =
  "Note: 'max drawdown' above is peak-to-trough of the daily EQUITY curve. It is\n" +
  "not the daily report's 'inventory drawdown', which is one day's worst intraday\n" +
  "mark on held inventory. Different metric, different unit.";

const RATIO_HEADER =
  `Risk-free rate is assumed 0. Ratios are annualized by sqrt(365) (crypto has no\n` +
  `weekends) and are withheld entirely below ${MIN_OBS} daily observations.`;

export function footer(): string {
  return `\n${DRAWDOWN_NOTE}\n\n${RATIO_HEADER}\n\n${DISCLAIMER}\n`;
}

// ---------------------------------------------------------------------------
// Shared analysis (pure)
// ---------------------------------------------------------------------------

export interface WindowAnalysis {
  ok: boolean;
  reason?: string;
  /** False when the window's first day had to serve as its own baseline. */
  originKnown?: boolean;
  points?: EquityPoint[];
  bot?: RiskAdjusted;
  benchmark?: RiskAdjusted;
  benchmarkReason?: string;
}

/**
 * Build the bot's equity curve for a window and, when an entry price exists,
 * the buy-and-hold curve over the same days. A missing end-of-day mark or a
 * missing entry price produces a stated refusal, never a fabricated zero.
 */
export function analyseWindow(args: {
  days: readonly DayEquityInput[];
  closes: readonly { day: string; close: number }[];
  entryPrice: number | null;
  totalQuoteCapital: number;
  feePctPerSide: number;
  benchmarkBlockedReason?: string;
  /** The bot's equity when the window began, when KNOWN (0 for a backtest
   *  or a generation's first day). Omitted = the first day is the baseline
   *  and its own move is excluded from every figure. */
  originEquityQuote?: number;
}): WindowAnalysis {
  const curve = buildEquityCurve(args.days);
  if (!curve.ok) return { ok: false, reason: curve.reason };

  const bot = riskAdjusted(curve.points, args.totalQuoteCapital, 0, args.originEquityQuote);

  // The two curves must span the SAME days or the head-to-head compares two
  // different windows. Align the benchmark to the bot's days and refuse it
  // outright if any of them has no close to mark against.
  const closeByDay = new Map(args.closes.map((c) => [c.day, c.close]));
  const aligned = curve.points.map((p) => ({ day: p.day, close: closeByDay.get(p.day) }));
  const missingCloses = aligned.filter((c) => c.close === undefined).map((c) => c.day);
  const blocked =
    args.benchmarkBlockedReason ??
    (missingCloses.length > 0
      ? `no closing price for ${missingCloses.length} of the window's ${aligned.length} day(s) ` +
        `(${missingCloses.slice(0, 3).join(", ")}${missingCloses.length > 3 ? ", ..." : ""})`
      : undefined);

  const bh =
    blocked !== undefined
      ? ({ ok: false, reason: blocked } as const)
      : buyAndHoldCurve({
          entryPrice: args.entryPrice,
          closes: aligned.map((c) => ({ day: c.day, close: c.close! })),
          totalQuoteCapital: args.totalQuoteCapital,
          feePctPerSide: args.feePctPerSide,
        });
  return {
    ok: true,
    points: curve.points,
    bot,
    ...(bh.ok
      ? {
          // The benchmark starts at its ENTRY (minus the fee) only when the
          // bot's window starts at its own origin; otherwise both curves use
          // their first-day close so the head-to-head spans the same days.
          benchmark: riskAdjusted(
            bh.points,
            args.totalQuoteCapital,
            0,
            args.originEquityQuote === undefined ? undefined : bh.originEquityQuote,
          ),
        }
      : { benchmarkReason: bh.reason }),
    originKnown: args.originEquityQuote !== undefined,
  };
}

function printWindow(a: WindowAnalysis): void {
  if (!a.ok || !a.bot) {
    console.log(`  cannot compute: ${a.reason ?? "unknown"}`);
    return;
  }
  console.log(formatRiskAdjusted("  bot", a.bot));
  if (a.benchmark) {
    console.log(formatRiskAdjusted("  buy & hold", a.benchmark));
    const diff = a.bot.totalReturnPct - a.benchmark.totalReturnPct;
    console.log(
      `  head to head      bot ${signed(diff)}pp vs buy & hold` +
        `${diff < 0 ? " — doing nothing would have paid better over this window" : ""}`,
    );
  } else {
    console.log(`  buy & hold        ${a.benchmarkReason ?? "not computable"}`);
  }
  if (a.originKnown === false) {
    console.log(
      "  note              window starts mid-run: its first day is the baseline and that day's move is excluded",
    );
  }
}

function dailyCloses(klines: readonly DayKline[]): { day: string; close: number }[] {
  const byDay = new Map<string, number>();
  for (const k of klines) byDay.set(new Date(k.openTime).toISOString().slice(0, 10), k.close);
  return [...byDay.entries()]
    .map(([day, close]) => ({ day, close }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

// ---------------------------------------------------------------------------
// Ledger path
// ---------------------------------------------------------------------------

async function validateLedger(days: number, sourceOverride: string | undefined): Promise<void> {
  const config = loadConfigFile();
  const source = sourceOverride ?? dailyStatsSourceFor(ledgerEnvironment(config));
  const dbPath = ledgerDatabasePath(config);
  const store = new GridStore(dbPath);
  try {
    console.log(`=== validation harness (22) — ${modeLabel(config)} ${config.symbol} — ${dbPath} ===\n`);
    const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet: config.useTestnet });
    const closes: { day: string; close: number }[] = [];
    const rows = await buildDailyStats(store, config as LedgerConfig, {
      maxDays: days,
      source,
      klinesFor: async (symbol, s, e) => {
        const ks = await dayKlines(rest, symbol, s, e);
        closes.push(...dailyCloses(ks));
        return ks;
      },
    });
    if (rows.length === 0) {
      console.log("no days with activity in this ledger — nothing to validate");
      return;
    }

    // The benchmark needs ONE entry price, so a window spanning generations is
    // refused rather than answered with whichever generation happened to be
    // last. A re-range is a different market entry (22.3).
    const generations = [...new Set(rows.map((r) => r.generation))];
    const environment = ledgerEnvironment(config);
    const start =
      generations.length === 1 ? store.generationStart(generations[0]!, config.symbol, environment) : null;
    const blocked =
      generations.length > 1
        ? `window spans generations ${generations.join(", ")} — no single market entry to compare against`
        : start === null
          ? `no recorded entry price for generation ${generations[0]} (it armed before this was recorded, or the capture failed)`
          : undefined;

    const firstOrderTs = generations.length === 1 ? store.firstOrderTsForGeneration(generations[0]!) : null;
    const startsAtOrigin =
      firstOrderTs !== null && new Date(firstOrderTs).toISOString().slice(0, 10) === rows[0]!.day;

    console.log(`${rows.length} day(s), ${rows[0]!.day} .. ${rows.at(-1)!.day}\n`);
    printWindow(
      analyseWindow({
        ...(startsAtOrigin ? { originEquityQuote: 0 } : {}),
        days: rows.map((r) => ({
          day: r.day,
          netQuote: r.stats.netQuote,
          inventoryMtmQuote: r.stats.inventoryMtmQuote,
        })),
        closes,
        entryPrice: start === null ? null : Number(start.entryPrice),
        totalQuoteCapital: config.totalQuoteCapital,
        feePctPerSide: config.feePctPerSide,
        ...(blocked === undefined ? {} : { benchmarkBlockedReason: blocked }),
      }),
    );
    console.log(footer());
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// Backtest + walk-forward path
// ---------------------------------------------------------------------------

async function validateMatrix(matrixPath: string, days: number, folds: number): Promise<void> {
  const variants: LabVariant[] = parseMatrix(readFileSync(matrixPath, "utf8"));
  const baseRaw = JSON.parse(readFileSync("gridbot.config.json", "utf8")) as Record<string, unknown>;
  const baseCfg = buildConfig({ ...baseRaw, shadowMode: true, autopilotEnabled: false });
  const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet: baseCfg.useTestnet });
  const info = (await rest.exchangeInfo(baseCfg.symbol)) as { symbols?: unknown[] };
  const filters = parseSymbolFilters(info.symbols?.[0]);

  let replay: readonly BacktestKline[] = [];
  const runs = await runBacktest({
    variants,
    baseRaw,
    filters,
    symbol: baseCfg.symbol,
    days,
    rest,
    log: (s) => console.log(s),
    onHistory: (ks) => (replay = ks),
  });

  const closes = dailyCloses(replay);
  const entryPrice = replay[0]?.open ?? null;
  console.log(`\n=== validation harness (22) — ${baseCfg.symbol}, ${runs.length} variant(s) ===\n`);

  const curves: WalkForwardVariant[] = [];
  for (const run of runs) {
    console.log(`${run.label}${run.halted ? ` — ended HALTED: ${run.haltReason ?? "?"}` : ""}`);
    const analysis = analyseWindow({
      originEquityQuote: 0, // a replay starts flat; the benchmark enters at the first replayed candle
      days: run.rows.map((r) => ({
        day: r.day,
        netQuote: r.stats.netQuote,
        inventoryMtmQuote: r.stats.inventoryMtmQuote,
      })),
      closes,
      entryPrice,
      totalQuoteCapital: run.config.totalQuoteCapital,
      feePctPerSide: baseCfg.feePctPerSide,
    });
    printWindow(analysis);
    if (analysis.points) curves.push({ label: run.label, points: analysis.points });
    console.log("");
  }

  if (folds > 1) {
    if (curves.length < runs.length) {
      console.log(
        `=== walk-forward: skipped — ${runs.length - curves.length} variant(s) have no equity curve, ` +
          `and ranking the rest would compare an incomplete matrix ===\n`,
      );
    } else {
      console.log(walkForwardReport(curves, folds));
    }
  }
  console.log(footer());
}

export interface WalkForwardVariant {
  label: string;
  /** The variant's equity curve, one point per day it has data for. */
  points: readonly EquityPoint[];
}

/**
 * In-sample ranking, out-of-sample reporting, and a verdict in words (22.4).
 *
 * Variants are ranked on the change in EQUITY across the fold, never on
 * realized PnL. Ranking on realized PnL is the exact mistake 22.0 names: it
 * would hand every fold to the variant that churned the most cycles while its
 * unsold inventory sank, which is what a sweep already over-selects for.
 */
export function walkForwardReport(variants: readonly WalkForwardVariant[], k: number): string {
  const dayList = [...new Set(variants.flatMap((v) => v.points.map((p) => p.day)))].sort();
  const folds = splitFolds(dayList.length, k);
  const out: string[] = [`=== walk-forward: ${k} fold(s) over ${dayList.length} day(s) ===\n`];
  if (folds.length === 0) {
    out.push(`not enough days (${dayList.length}) to split into ${k} folds with both halves non-empty\n`);
    return out.join("\n");
  }

  /** Equity change across [from, to) — the last point in the window minus the
   *  point just before it (or the window's own first point when the variant
   *  has no earlier day). */
  const equityDelta = (v: WalkForwardVariant, from: number, to: number): number | null => {
    const window = new Set(dayList.slice(from, to));
    const inside = v.points.filter((p) => window.has(p.day));
    if (inside.length === 0) return null;
    const firstIdx = v.points.indexOf(inside[0]!);
    const before = firstIdx > 0 ? v.points[firstIdx - 1]!.equityQuote : 0;
    return inside.at(-1)!.equityQuote - before;
  };

  const winners: string[] = [];
  for (const [i, f] of folds.entries()) {
    const scored = variants
      .map((v) => ({ v, is: equityDelta(v, f.start, f.isEnd) }))
      .filter((s): s is { v: WalkForwardVariant; is: number } => s.is !== null)
      .sort((a, b) => b.is - a.is);
    if (scored.length === 0) {
      out.push(`fold ${i + 1} (${dayList[f.start]} .. ${dayList[f.end - 1]}): no variant has data in-sample`);
      continue;
    }
    const { v: winner, is } = scored[0]!;
    winners.push(winner.label);
    const oos = equityDelta(winner, f.isEnd, f.end);
    const decay = oos === null ? null : decayPct(is, oos);
    out.push(
      `fold ${i + 1} (${dayList[f.start]} .. ${dayList[f.end - 1]}): in-sample winner ${winner.label}` +
        ` | IS equity ${signed(is, 4)} | OOS equity ${oos === null ? "no data" : signed(oos, 4)}` +
        ` | decay ${decay === null ? "-" : `${signed(decay, 0)}%`}`,
    );
  }
  out.push(`\nVerdict: ${stabilityVerdict(winners)}.`);
  out.push(
    "This harness ranks and disqualifies; it never adopts. Adoption remains the\n" +
      "12.2 decision rule (>=14 days AND >=30 cycles of superiority on live data).\n",
  );
  return out.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const days = Number(arg("--days") ?? 30);
  if (!Number.isFinite(days) || days < 1 || days > 180) throw new Error("--days must be 1..180");
  const folds = Number(arg("--folds") ?? 1);
  if (!Number.isInteger(folds) || folds < 1 || folds > 12)
    throw new Error("--folds must be an integer 1..12");

  const matrix = arg("--matrix");
  if (matrix !== undefined) await validateMatrix(matrix, days, folds);
  else await validateLedger(days, arg("--source"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e: unknown) => {
    console.error(`validate failed: ${(e as Error).message}`);
    process.exitCode = 1;
  });
}
