// Fee reality check (measurement pass, 2026-08-07).
//
// `feePctPerSide` is an ASSUMPTION the operator types into the config, and
// the whole strategy leans on it: Section 3's step floor refuses a grid whose
// spacing does not clear 4x the round-trip fee, the capture ratio is measured
// against that spacing, and every PnL figure is net of it. If the real rate is
// higher than the configured one, the bot keeps trading a grid that no longer
// clears its own costs and every report agrees with it.
//
// engine.ts already checks the commission ASSET — it notices when fees stop
// being paid in BNB, or when the config assumes the discount and the exchange
// disagrees. What nothing checked is the RATE. A fee-tier change, a VIP level
// that is not what was assumed, or taker fills on a grid meant to be maker-only
// all move the rate without touching the asset.
//
// Nothing here halts or trades. It reads closed cycles and reports.

import type { CycleRow } from "./state.js";

/** Cycles with real fee data needed before a drift verdict is trustworthy. */
export const MIN_FEE_SAMPLE = 20;

/**
 * How far above the configured rate the measured rate may sit before it is
 * called drift. Fees are exact numbers, not estimates, so this is small — it
 * exists for rounding and for cycles that straddle a fee-tier change, not to
 * excuse a genuine mismatch.
 */
export const FEE_DRIFT_TOLERANCE = 0.1;

export type FeeAuditStatus = "no-fee-data" | "insufficient" | "ok" | "drift";

export interface FeeAudit {
  status: FeeAuditStatus;
  /** Measured fee per side as a fraction, or null when nothing was charged. */
  measuredPerSide: number | null;
  configuredPerSide: number;
  /** Cycles that actually carried a fee — the sample the verdict rests on. */
  sampleCycles: number;
  totalCycles: number;
  totalFeeQuote: number;
  totalNotionalQuote: number;
  message: string;
}

const pct = (rate: number): string => `${(rate * 100).toFixed(4)}%`;

/**
 * Compare the configured fee against what the exchange actually charged.
 *
 * A cycle's `feeQuote` is the whole round trip, and its notional is the buy
 * plus the sell, so dividing the two gives a per-side rate directly comparable
 * to `feePctPerSide`.
 *
 * Testnet charges no commission, so a zero total is reported as "no fee data"
 * rather than as a spectacular saving. Treating it as a measurement would make
 * every testnet run claim its fees had collapsed to zero.
 */
export function auditFees(
  cycles: readonly CycleRow[],
  configuredPerSide: number,
  opts: { minSample?: number; tolerance?: number } = {},
): FeeAudit {
  const minSample = opts.minSample ?? MIN_FEE_SAMPLE;
  const tolerance = opts.tolerance ?? FEE_DRIFT_TOLERANCE;

  let totalFeeQuote = 0;
  let totalNotionalQuote = 0;
  let sampleCycles = 0;
  for (const c of cycles) {
    const notional = c.buyQuote + c.sellQuote;
    if (!Number.isFinite(notional) || notional <= 0) continue;
    if (!Number.isFinite(c.feeQuote) || c.feeQuote <= 0) continue;
    totalFeeQuote += c.feeQuote;
    totalNotionalQuote += notional;
    sampleCycles += 1;
  }

  const base = {
    configuredPerSide,
    sampleCycles,
    totalCycles: cycles.length,
    totalFeeQuote,
    totalNotionalQuote,
  };

  if (sampleCycles === 0) {
    return {
      ...base,
      status: "no-fee-data",
      measuredPerSide: null,
      message:
        `no commission has been recorded on ${cycles.length} cycle(s), so ${pct(configuredPerSide)}/side ` +
        `is still an unverified assumption — testnet charges nothing, and this check only becomes ` +
        `meaningful on live fills`,
    };
  }

  const measuredPerSide = totalFeeQuote / totalNotionalQuote;

  if (sampleCycles < minSample) {
    return {
      ...base,
      status: "insufficient",
      measuredPerSide,
      message:
        `${sampleCycles} of ${minSample} fee-bearing cycles needed before the measured rate is ` +
        `trustworthy (so far ${pct(measuredPerSide)}/side against ${pct(configuredPerSide)} configured)`,
    };
  }

  // Only an UNDERSTATED config is dangerous. Paying less than assumed leaves
  // the step floor conservative, which costs opportunity but never solvency.
  if (measuredPerSide > configuredPerSide * (1 + tolerance)) {
    const over = configuredPerSide > 0 ? (measuredPerSide / configuredPerSide - 1) * 100 : Infinity;
    return {
      ...base,
      status: "drift",
      measuredPerSide,
      message:
        `fees are ${pct(measuredPerSide)}/side but feePctPerSide is ${pct(configuredPerSide)} — ` +
        `${over.toFixed(0)}% higher than assumed over ${sampleCycles} cycles. The step floor, the ` +
        `capture ratio and every net figure are computed from the assumption, so raise ` +
        `feePctPerSide to match and re-check that the grid still clears the floor`,
    };
  }

  return {
    ...base,
    status: "ok",
    measuredPerSide,
    message:
      `measured ${pct(measuredPerSide)}/side over ${sampleCycles} cycles, against ` +
      `${pct(configuredPerSide)} configured`,
  };
}

export interface MakerRejectStats {
  rejected: number;
  accepted: number;
  /** Share of placement attempts the exchange refused, 0..1. */
  rate: number;
}

/**
 * How often LIMIT_MAKER placement was refused for crossing the book.
 *
 * The strategy is maker-only by design, so a rejection is not an error — the
 * engine re-places. But a HIGH rate means the grid is repeatedly trying to
 * rest inside the spread, which is a sign the step is too tight for the
 * symbol's tick and spread, and it delays every replacement.
 */
export function makerRejectStats(
  counts: readonly { symbol?: string; status: string; n: number }[],
  symbol?: string,
): MakerRejectStats {
  const rows = symbol === undefined ? counts : counts.filter((r) => r.symbol === symbol);
  let rejected = 0;
  let accepted = 0;
  for (const r of rows) {
    if (r.status === "REJECTED") rejected += r.n;
    else if (r.status !== "PENDING_NEW") accepted += r.n;
  }
  const total = rejected + accepted;
  return { rejected, accepted, rate: total === 0 ? 0 : rejected / total };
}

/** Report block. Empty string when there is nothing worth saying. */
export function formatFeeAudit(audit: FeeAudit, maker: MakerRejectStats): string {
  const lines = ["Fee reality (measured against feePctPerSide)"];
  const mark = audit.status === "drift" ? "WARNING: " : "";
  lines.push(`  ${mark}${audit.message}`);
  if (audit.status === "ok" || audit.status === "insufficient" || audit.status === "drift") {
    lines.push(
      `  ${audit.totalFeeQuote.toFixed(4)} quote of commission on ` +
        `${audit.totalNotionalQuote.toFixed(2)} quote of notional`,
    );
  }
  if (maker.rejected + maker.accepted > 0) {
    lines.push(
      `  maker placement refused ${maker.rejected}/${maker.rejected + maker.accepted} ` +
        `(${(maker.rate * 100).toFixed(1)}%) — a high rate means the step is tight for this spread`,
    );
  }
  return lines.join("\n");
}
