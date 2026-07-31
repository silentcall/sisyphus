// npm run advise (BUILD_SPEC.md 20.4) — wires 20.1-20.3 into one report:
// ranked eligible pairs, suggested sizing, and historical evidence with the
// disclaimed extrapolation for the top candidate(s).
//
//   npm run advise -- --balance 1000 --riskPct 12 [--days 30] [--gate G2]
//                     [--top 1] [--numGrids N] [--no-backtest]
//
// Advisory only. It places no orders, edits no config, and does NOT persist
// scan snapshots — an advisory run must not add evidence to the autopilot's
// R1 unhealthy-streak history (11.2). The operator reads the numbers and
// types them into gridbot.config.json themselves.

import { pathToFileURL } from "node:url";

import { loadConfigFile, loadCredentials, type GridBotConfig } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { GridStore } from "./state.js";
import { performScan, type SymbolReport } from "./scan.js";
import { formatCandidateTable, formatRejectedSection } from "./scanReport.js";
import { adviseSizing, formatSizingAdvice, isGate, GATES, type Gate, type SizingAdvice } from "./advisor.js";
import { buildEvidence, formatEvidenceReport, type CandidateEvidence } from "./evidence.js";
import { runBacktest } from "./backtest.js";
import type { LabVariant } from "./lab.js";

export interface AdviseArgs {
  balanceQuote: number;
  riskPct: number;
  days: number;
  top: number;
  numGrids: number | null;
  gate: Gate | null;
  backtest: boolean;
}

function numberAfter(args: readonly string[], flag: string): number | null {
  const i = args.indexOf(flag);
  if (i < 0) return null;
  const v = Number(args[i + 1]);
  if (!Number.isFinite(v)) throw new Error(`${flag} needs a number (got ${args[i + 1] ?? "nothing"})`);
  return v;
}

export function parseAdviseArgs(args: readonly string[]): AdviseArgs {
  const balanceQuote = numberAfter(args, "--balance");
  const riskPct = numberAfter(args, "--riskPct");
  if (balanceQuote === null || riskPct === null) {
    throw new Error("usage: npm run advise -- --balance <quote> --riskPct <n> [--days 30] [--gate G2]");
  }
  const days = numberAfter(args, "--days") ?? 30;
  if (!Number.isInteger(days) || days < 1 || days > 180) throw new Error("--days must be an integer 1..180");
  const top = numberAfter(args, "--top") ?? 1;
  if (!Number.isInteger(top) || top < 1 || top > 5) throw new Error("--top must be an integer 1..5");
  const numGrids = numberAfter(args, "--numGrids");
  const gIdx = args.indexOf("--gate");
  let gate: Gate | null = null;
  if (gIdx >= 0) {
    const raw = (args[gIdx + 1] ?? "").toUpperCase();
    if (!isGate(raw)) throw new Error(`--gate must be one of ${GATES.join(", ")} (got "${args[gIdx + 1]}")`);
    gate = raw;
  }
  return {
    balanceQuote,
    riskPct,
    days,
    top,
    numGrids,
    gate,
    backtest: !args.includes("--no-backtest"),
  };
}

/** Eligible candidates, best first, then the incumbent as a fallback: with a
 *  tiny testnet universe there may be no eligible alternative at all, and
 *  sizing advice for the pair actually being traded is still worth printing. */
export function rankCandidates(reports: readonly SymbolReport[], incumbent: string): SymbolReport[] {
  const eligible = reports
    .filter((r) => r.eligible && r.range !== null && r.filters !== null)
    .sort((a, b) => b.score.score - a.score.score);
  if (eligible.length > 0) return eligible;
  const inc = reports.find((r) => r.symbol === incumbent && r.range !== null && r.filters !== null);
  return inc ? [inc] : [];
}

/** One lab variant per candidate, pinned to the suggested sizing and the
 *  scanner's derived range — the evidence must describe the configuration
 *  actually being recommended, not the one currently running.
 *
 *  The symbol is deliberately NOT an override: the lab fans one market stream
 *  out to every variant and rejects a per-variant symbol. It goes in the base
 *  config instead, which is why each candidate gets its own backtest run. */
export function variantFor(candidate: SymbolReport, sizing: SizingAdvice): LabVariant {
  return {
    label: candidate.symbol
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 24),
    overrides: {
      lowerBound: candidate.range!.lowerBound,
      upperBound: candidate.range!.upperBound,
      numGrids: sizing.numGrids,
      quotePerOrder: sizing.quotePerOrder,
      totalQuoteCapital: sizing.totalQuoteCapital,
    },
  };
}

export interface AdviseDeps {
  cfg: GridBotConfig;
  store: GridStore;
  rest: BinanceRest;
  out: (s: string) => void;
  args: AdviseArgs;
}

export async function runAdvise(deps: AdviseDeps): Promise<void> {
  const { cfg, store, rest, out, args } = deps;
  const numGrids = args.numGrids ?? cfg.numGrids;

  // 20.1 — ranked pairs. persist:false: advice is not evidence.
  out(`=== 1. pair candidates (${cfg.useTestnet ? "TESTNET" : "LIVE"}) ===`);
  const scan = await performScan(cfg, store, () => {}, rest, { persist: false });
  const candidates = rankCandidates(scan.reports, cfg.symbol);
  for (const line of formatCandidateTable(candidates)) out(line);
  const rejected = scan.reports.filter((r) => !r.eligible);
  out(`\n=== 2. rejected (${rejected.length} of ${scan.reports.length} scanned) ===`);
  for (const line of formatRejectedSection(rejected)) out(line);

  if (candidates.length === 0) {
    out("\nno pair passed the eligibility floors and the incumbent has no derivable range —");
    out("nothing to size. Widen the universe or fix the floor named above, then re-run.");
    return;
  }

  // 20.2 — sizing, per candidate (minNotional is per symbol, so the warnings are too).
  const chosen = candidates.slice(0, args.top);
  const sized: { candidate: SymbolReport; sizing: SizingAdvice }[] = [];
  out(`\n=== 3. suggested sizing ===`);
  for (const c of chosen) {
    const sizing = adviseSizing({
      balanceQuote: args.balanceQuote,
      riskPct: args.riskPct,
      numGrids,
      filters: c.filters!,
      gate: args.gate ?? undefined,
    });
    sized.push({ candidate: c, sizing });
    for (const line of formatSizingAdvice(sizing, c.symbol)) out(line);
    out("");
  }

  // 20.3 — historical evidence at that sizing, with the disclaimed figure.
  if (!args.backtest) {
    out("=== 4. historical evidence — skipped (--no-backtest) ===");
    return;
  }
  out(`=== 4. historical evidence over the last ${args.days} days ===`);
  const evidence: CandidateEvidence[] = [];
  for (const { candidate, sizing } of sized) {
    try {
      const runs = await runBacktest({
        variants: [variantFor(candidate, sizing)],
        baseRaw: {
          ...cfg,
          symbol: candidate.symbol,
          shadowMode: true,
          autopilotEnabled: false,
        } as unknown as Record<string, unknown>,
        filters: candidate.filters!,
        symbol: candidate.symbol,
        days: args.days,
        rest,
        log: (s) => out(`  ${s}`),
      });
      for (const run of runs) {
        evidence.push(
          buildEvidence({
            label: run.label,
            symbol: run.symbol,
            days: run.rows.map((r) => ({
              day: r.day,
              cycles: r.stats.cycles,
              netQuote: r.stats.netQuote,
              captureRatio: r.stats.captureRatio,
              inventoryDrawdownQuote: r.stats.inventoryDrawdownQuote,
              zigzagReversals: r.stats.zigzagReversals,
            })),
            totalQuoteCapital: sizing.totalQuoteCapital,
            quotePerOrder: sizing.quotePerOrder,
            halted: run.halted,
            haltReason: run.haltReason,
          }),
        );
      }
    } catch (e) {
      // One candidate without enough history must not sink the whole report.
      out(`  ${candidate.symbol}: no evidence — ${(e as Error).message}`);
    }
  }
  out("");
  for (const line of formatEvidenceReport(evidence)) out(line);
  out("");
  out("Nothing above was applied. Edit gridbot.config.json yourself, and follow 11.7's");
  out("flatten-then-reconcile procedure if this changes the traded symbol.");
}

async function main(): Promise<void> {
  const args = parseAdviseArgs(process.argv.slice(2));
  const cfg = loadConfigFile();
  const creds = loadCredentials(cfg);
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: cfg.useTestnet,
  });
  const store = new GridStore(cfg.shadowMode ? "gridbot.shadow.db" : "gridbot.db");
  try {
    await runAdvise({ cfg, store, rest, out: (s) => console.log(s), args });
  } finally {
    store.close();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`advise failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
