// Position-size advisor (BUILD_SPEC.md 20.2). Pure: no exchange calls, no
// config writes. It suggests numbers and explains what would break — it never
// blocks, and it never edits config.json. The operator types the result in.
//
// `--balance` is manual input on purpose (20.2, 20.6): auto-fetching it needs a
// signed /api/v3/account call, which is authenticated surface this build does
// not have and has not been approved to add.

import { quoteFloorViolation, type SymbolFilters } from "./exchangeFilters.js";

/** Section 14's capital schedule. Ceilings are total deployed quote capital;
 *  null = deliberately unspecified (G5 is "a separate discussion"). */
export const CAPITAL_SCHEDULE = Object.freeze({
  G1: { ceilingQuote: 0, what: "testnet + shadow only — no live capital at this gate" },
  G2: { ceilingQuote: 120, what: "live micro (Phase 3): 120 USDT, BNB discount on" },
  G3: { ceilingQuote: 500, what: "500 USDT on the same single pair, nothing else changes" },
  G4: { ceilingQuote: 2000, what: "multi-pair (2 pairs), 1000-2000 USDT total" },
  G5: { ceilingQuote: null, what: "not specified on purpose — Section 9 Phase 4 discussion" },
} as const);

export type Gate = keyof typeof CAPITAL_SCHEDULE;

export const GATES = Object.keys(CAPITAL_SCHEDULE) as Gate[];

export function isGate(value: string): value is Gate {
  return (GATES as string[]).includes(value);
}

export interface SizingInput {
  balanceQuote: number;
  riskPct: number;
  numGrids: number;
  /** The traded symbol's filters — supplies the real minNotional. */
  filters: SymbolFilters;
  /** The operator's stated current gate; omitted = no schedule cross-check. */
  gate?: Gate;
  /** 1.5x minNotional, matching config.ts's startup floor. */
  floorMultiple?: number;
}

export interface SizingAdvice {
  balanceQuote: number;
  riskPct: number;
  numGrids: number;
  totalQuoteCapital: number;
  quotePerOrder: number;
  /** 1.5 x minNotional: the smallest legal quotePerOrder for this symbol. */
  perOrderFloor: number;
  /** Grids this capital can actually fund at that floor. */
  maxGrids: number;
  /** Balance that would fund the REQUESTED grids at the same riskPct. */
  minBalanceForRequestedGrids: number;
  gate: Gate | null;
  gateCeilingQuote: number | null;
  /** Every problem found. Advisory only — nothing here stops a run. */
  warnings: string[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * totalQuoteCapital = balance x riskPct/100; quotePerOrder = that / numGrids
 * (20.2, verbatim). Everything else is validation of that result.
 */
export function adviseSizing(input: SizingInput): SizingAdvice {
  const { balanceQuote, riskPct, numGrids, filters } = input;
  const floorMultiple = input.floorMultiple ?? 1.5;
  if (!(balanceQuote > 0)) throw new Error(`--balance must be a positive number (got ${balanceQuote})`);
  if (!(riskPct > 0) || riskPct > 100) throw new Error(`--riskPct must be in (0, 100] (got ${riskPct})`);
  if (!Number.isInteger(numGrids) || numGrids < 2) {
    throw new Error(`numGrids must be an integer >= 2 (got ${numGrids})`);
  }

  const totalQuoteCapital = round2(balanceQuote * (riskPct / 100));
  const quotePerOrder = round2(totalQuoteCapital / numGrids);
  const perOrderFloor = round2(floorMultiple * filters.minNotional);
  const maxGrids = Math.floor(totalQuoteCapital / perOrderFloor);
  const minBalanceForRequestedGrids = round2((perOrderFloor * numGrids) / (riskPct / 100));

  const warnings: string[] = [];
  // Reuse the startup check rather than restating the floor (20.2).
  const violation = quoteFloorViolation(quotePerOrder, filters, floorMultiple);
  if (violation !== null) {
    warnings.push(violation);
    warnings.push(
      maxGrids >= 2
        ? `this capital funds at most ${maxGrids} grids at ${perOrderFloor} per order — ` +
            `either drop numGrids to ${maxGrids}, or raise the balance to ${minBalanceForRequestedGrids} ` +
            `to keep ${numGrids} grids at ${riskPct}% risk`
        : `${totalQuoteCapital} quote cannot fund even 2 grids on ${filters.symbol} ` +
            `(floor ${perOrderFloor} per order) — this symbol needs at least ` +
            `${round2((perOrderFloor * 2) / (riskPct / 100))} of balance at ${riskPct}% risk`,
    );
  }

  const gate = input.gate ?? null;
  const gateCeilingQuote = gate === null ? null : CAPITAL_SCHEDULE[gate].ceilingQuote;
  if (gate !== null && gateCeilingQuote !== null && totalQuoteCapital > gateCeilingQuote) {
    // Section 14: one gate at a time. A warning, never a block — the operator
    // owns the promotion decision, this only refuses to let it happen silently.
    warnings.push(
      `${totalQuoteCapital} quote exceeds ${gate}'s ceiling of ${gateCeilingQuote} ` +
        `(${CAPITAL_SCHEDULE[gate].what}) — Section 14 moves one gate at a time`,
    );
  }

  return {
    balanceQuote,
    riskPct,
    numGrids,
    totalQuoteCapital,
    quotePerOrder,
    perOrderFloor,
    maxGrids,
    minBalanceForRequestedGrids,
    gate,
    gateCeilingQuote,
    warnings,
  };
}

export function formatSizingAdvice(a: SizingAdvice, symbol: string): string[] {
  const out = [
    `  balance ${a.balanceQuote} x ${a.riskPct}% risk = totalQuoteCapital ${a.totalQuoteCapital}`,
    `  ${a.totalQuoteCapital} / ${a.numGrids} grids = quotePerOrder ${a.quotePerOrder}`,
    `  ${symbol} floor: ${a.perOrderFloor} per order (1.5x minNotional) — funds up to ${a.maxGrids} grids`,
  ];
  if (a.gate !== null) {
    out.push(
      `  gate ${a.gate}: ${a.gateCeilingQuote === null ? "no ceiling specified" : `ceiling ${a.gateCeilingQuote} quote`}` +
        ` — ${CAPITAL_SCHEDULE[a.gate].what}`,
    );
  }
  out.push("");
  if (a.warnings.length === 0) {
    out.push(`  OK — set quotePerOrder ${a.quotePerOrder}, totalQuoteCapital ${a.totalQuoteCapital}`);
  } else {
    out.push(`  ${a.warnings.length} warning(s) — advisory only, nothing here is enforced:`);
    for (const w of a.warnings) out.push(`    - ${w}`);
  }
  return out;
}
