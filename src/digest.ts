// Weekly KPI digest (BUILD_SPEC.md 19.4). Section 18.3 names five KPIs that
// gate maturity decisions; every one is already measured by dailyStats.ts and
// the events table. This module aggregates them over a week and formats one
// Telegram message, so 18.4's "weekly: read the daily ledger" cadence actually
// happens instead of depending on someone remembering to run `npm run report`.
//
// Pure functions only — the CLI wires DB rows in and alerts.ts sends the text.
// No dashboard, no new UI, no inbound surface.

const DAY_MS = 86_400_000;

/** One persisted `daily_stats` row, narrowed to what the KPIs need. */
export interface DigestDay {
  day: string; // YYYY-MM-DD (UTC)
  cycles: number;
  netQuote: number;
  feeQuote: number;
  zigzagReversals: number;
  /** Worst intraday mark-to-market on inventory that day (≤ 0). */
  inventoryDrawdownQuote: number;
}

export interface DigestEvent {
  ts: number;
  message: string;
}

export interface DigestInputs {
  symbol: string;
  weekStartMs: number;
  weekEndMs: number;
  days: readonly DigestDay[];
  /** `halt`-kind events in the window (cleanup chatter is filtered here). */
  haltEvents: readonly DigestEvent[];
  /** `reconcile`-kind events in the window. */
  reconcileEvents: readonly DigestEvent[];
  totalQuoteCapital: number;
  maxUnrealizedLossQuote: number;
}

/** 18.3's causes. The split is the point: infra halts argue for ops work,
 *  risk halts argue the regime filter is earning its keep. */
export type HaltCause = "risk" | "data" | "reconcile" | "manual" | "infra";

/**
 * Bucket a halt event by its reason text. Cleanup follow-ups ("cancel-all
 * issued …") share the `halt` kind but are not halts — counting them would
 * inflate every reading, so they return null and are dropped.
 */
export function classifyHalt(message: string): HaltCause | null {
  const m = message.toLowerCase();
  if (m.startsWith("cancel-all") || m.includes("cancel-all issued") || m.includes("cancel-all attempt")) {
    return null;
  }
  if (m.includes("kill switch")) return "manual";
  if (m.includes("stale")) return "data";
  if (m.includes("reconcil")) return "reconcile";
  if (
    m.includes("daily realized loss") ||
    m.includes("unrealized loss") ||
    m.includes("outside grid range")
  ) {
    return "risk";
  }
  // Everything left is an engine/network/exchange failure: outcome-unknown
  // placements, cancel failures, internal errors, unhandled rejections.
  return "infra";
}

/** A reconcile event that represents a genuine FAULT (18.3: always zero).
 *  Routine reconcile chatter — adoptions, retroactive fills — is not a fault. */
export function isReconcileFault(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("failed") || m.includes("unresolved") || m.includes("errored");
}

export interface WeeklyDigest {
  symbol: string;
  weekStartMs: number;
  weekEndMs: number;
  daysObserved: number;
  // KPI 1 — the skill KPI
  cycles: number;
  reversals: number;
  captureRatio: number | null;
  // KPI 2 — the money KPI
  netQuote: number;
  feeQuote: number;
  /** Net PnL over the window, scaled to 30 days, as % of deployed capital. */
  netYieldPct30d: number | null;
  // KPI 3 — the survival KPI
  worstDrawdownQuote: number;
  drawdownUtilizationPct: number | null;
  // KPI 4 — must be zero
  reconcileFaults: number;
  // KPI 5
  halts: Record<HaltCause, number>;
  haltTotal: number;
}

/** Aggregate one week of persisted daily rows + events into the five KPIs. */
export function buildWeeklyDigest(i: DigestInputs): WeeklyDigest {
  const days = i.days;
  const cycles = days.reduce((s, d) => s + d.cycles, 0);
  const reversals = days.reduce((s, d) => s + d.zigzagReversals, 0);
  const netQuote = days.reduce((s, d) => s + d.netQuote, 0);
  const feeQuote = days.reduce((s, d) => s + d.feeQuote, 0);

  // Worst SINGLE-DAY drawdown, not the sum: the KPI asks how close inventory
  // came to the Layer-2 limit, and that limit is evaluated at a point in time.
  const worstDrawdownQuote = days.reduce((worst, d) => Math.min(worst, d.inventoryDrawdownQuote), 0);

  const observedMs = Math.max(0, i.weekEndMs - i.weekStartMs);
  const observedDays = observedMs / DAY_MS;

  const halts: Record<HaltCause, number> = { risk: 0, data: 0, reconcile: 0, manual: 0, infra: 0 };
  let haltTotal = 0;
  for (const e of i.haltEvents) {
    const cause = classifyHalt(e.message);
    if (cause === null) continue;
    halts[cause]++;
    haltTotal++;
  }

  return {
    symbol: i.symbol,
    weekStartMs: i.weekStartMs,
    weekEndMs: i.weekEndMs,
    daysObserved: days.length,
    cycles,
    reversals,
    // Null, never 0: "the market offered nothing" and "we caught nothing of
    // what was offered" are different findings and must not look alike.
    captureRatio: reversals > 0 ? cycles / reversals : null,
    netQuote,
    feeQuote,
    netYieldPct30d:
      i.totalQuoteCapital > 0 && observedDays >= 1
        ? ((netQuote / i.totalQuoteCapital) * 100 * 30) / observedDays
        : null,
    worstDrawdownQuote,
    drawdownUtilizationPct:
      i.maxUnrealizedLossQuote > 0 ? (Math.abs(worstDrawdownQuote) / i.maxUnrealizedLossQuote) * 100 : null,
    reconcileFaults: i.reconcileEvents.filter((e) => isReconcileFault(e.message)).length,
    halts,
    haltTotal,
  };
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Plain-text digest for Telegram. Each line states the reading AND what it
 *  would mean, because a number nobody can interpret changes no decisions. */
export function formatWeeklyDigest(d: WeeklyDigest): string {
  const lines: string[] = [];
  lines.push(`Weekly KPI digest — ${d.symbol}`);
  lines.push(`${isoDay(d.weekStartMs)} → ${isoDay(d.weekEndMs - 1)} (${d.daysObserved} day(s) of data)`);
  lines.push("");

  lines.push(
    d.captureRatio === null
      ? `Capture ratio: n/a — the market offered 0 reversals at our step (${d.cycles} cycles)`
      : `Capture ratio: ${(d.captureRatio * 100).toFixed(0)}% (${d.cycles} cycles / ${d.reversals} reversals offered)`,
  );

  lines.push(
    `Net: ${d.netQuote >= 0 ? "+" : ""}${d.netQuote.toFixed(2)} quote after ${d.feeQuote.toFixed(2)} fees` +
      (d.netYieldPct30d === null
        ? ""
        : ` — ${d.netYieldPct30d >= 0 ? "+" : ""}${d.netYieldPct30d.toFixed(2)}%/30d on deployed capital`),
  );

  if (d.drawdownUtilizationPct === null) {
    lines.push(`Drawdown budget: n/a (no unrealized-loss limit configured)`);
  } else {
    const pct = d.drawdownUtilizationPct;
    lines.push(
      `Drawdown budget: ${pct.toFixed(0)}% used (worst day ${d.worstDrawdownQuote.toFixed(2)})` +
        (pct > 60 ? " — sustained >60% argues for de-risking one level" : ""),
    );
  }

  lines.push(
    d.reconcileFaults === 0
      ? "Reconcile faults: 0"
      : `Reconcile faults: ${d.reconcileFaults} — MUST be zero; root-cause before any maturity step`,
  );

  if (d.haltTotal === 0) {
    lines.push("Halts: none");
  } else {
    const by = (Object.entries(d.halts) as [HaltCause, number][])
      .filter(([, n]) => n > 0)
      .map(([cause, n]) => `${cause} ${n}`)
      .join(", ");
    lines.push(`Halts: ${d.haltTotal} (${by})`);
    if (d.halts.infra > 0) lines.push("  infra halts argue for ops work, not strategy changes");
  }

  return lines.join("\n");
}
