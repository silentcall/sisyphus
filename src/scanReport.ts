// Scanner output formatting (BUILD_SPEC.md 20.1). PRESENTATION ONLY: nothing
// here computes, adjusts, or re-ranks a score. Every number printed is read
// straight off what scanner.ts already produced. Kept pure and separate from
// scan.ts so `npm run advise` (20.4) can render the same tables without
// re-running a scan, and so the layout is testable without the network.

/** Structural view of scan.ts's SymbolReport — the fields the report renders. */
export interface ScanRowView {
  symbol: string;
  eligible: boolean;
  reasons: readonly string[];
  score: { revPerDay: number; liveness: number; score: number };
  range: { lowerBound: number; upperBound: number; stepPctAtTop: number } | null;
  lastClose: number;
  quoteVolume24h: number;
  sMin: number;
  optimal: { stepFraction: number; multiple: number; netCapture: number } | null;
}

export interface Column {
  header: string;
  align: "left" | "right";
}

/** Fixed-width table. Widths come from the content, so a long symbol never
 *  shifts the columns to its right out of alignment. */
export function renderTable(columns: readonly Column[], rows: readonly (readonly string[])[]): string[] {
  const widths = columns.map((c, i) => Math.max(c.header.length, ...rows.map((r) => (r[i] ?? "").length), 0));
  const pad = (text: string, i: number): string => {
    const w = widths[i] ?? 0;
    return columns[i]?.align === "right" ? text.padStart(w) : text.padEnd(w);
  };
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => pad(c, i))
      .join("  ")
      .trimEnd();
  return [
    line(columns.map((c) => c.header)),
    line(widths.map((w) => "-".repeat(w))),
    ...rows.map((r) => line(columns.map((_, i) => r[i] ?? ""))),
  ];
}

/**
 * Measured net capture at s* over the scanned window, as a percent of deployed
 * capital. `netCapture` is reversals x (step - roundTripFee) with step and fee
 * as fractions, and the scan window is 24h of 1m closes — so this is a per-day
 * figure for the window that was actually measured. It is history, not a rate
 * that will continue; 20.3 governs anything that extrapolates it forward.
 */
export function capturePctPerDay(row: ScanRowView): number | null {
  return row.optimal === null ? null : row.optimal.netCapture * 100;
}

/** The running config's own step at its worst level, in the same units as
 *  DerivedRange.stepPctAtTop, so the two are directly comparable. */
export function configuredStepPctAtTop(cfg: {
  lowerBound: number;
  upperBound: number;
  numGrids: number;
}): number {
  if (!(cfg.upperBound > 0) || cfg.numGrids <= 0) return 0;
  return ((cfg.upperBound - cfg.lowerBound) / cfg.numGrids / cfg.upperBound) * 100;
}

const CAPTURE_NOTE =
  "capture = measured net capture at s* over the scanned 24h window, as % of deployed capital " +
  "(gross of slippage) — what the window offered, not a forecast";

/** Ranked eligible pairs. Rows arrive pre-sorted by the caller; the report
 *  never re-orders them, because ordering is a scoring decision. */
export function formatCandidateTable(rows: readonly ScanRowView[], limit = 10): string[] {
  if (rows.length === 0) return ["  (no eligible candidates)"];
  const columns: readonly Column[] = [
    { header: "symbol", align: "left" },
    { header: "score", align: "right" },
    { header: "rev/day", align: "right" },
    { header: "live", align: "right" },
    { header: "s*", align: "right" },
    { header: "cap %/d", align: "right" },
    { header: "range", align: "left" },
    { header: "step@top", align: "right" },
  ];
  const body = rows.slice(0, limit).map((r) => {
    const capture = capturePctPerDay(r);
    return [
      r.symbol,
      r.score.score.toFixed(1),
      r.score.revPerDay.toFixed(1),
      `${(r.score.liveness * 100).toFixed(0)}%`,
      r.optimal ? `${(r.optimal.stepFraction * 100).toFixed(2)}% (${r.optimal.multiple}x)` : "-",
      capture === null ? "-" : capture.toFixed(2),
      r.range ? `${r.range.lowerBound} - ${r.range.upperBound}` : "-",
      r.range ? `${r.range.stepPctAtTop.toFixed(2)}%` : "-",
    ];
  });
  const out = renderTable(columns, body).map((l) => `  ${l}`);
  if (rows.length > limit) out.push(`  ... and ${rows.length - limit} more eligible`);
  out.push(`  ${CAPTURE_NOTE}`);
  return out;
}

/** Reasons carry live numbers ("volume 1234 < 5000000"); the bucket is the
 *  floor that failed, so counts group across symbols. */
export function rejectionCategory(reason: string): string {
  if (/^quote asset /.test(reason)) return "wrong quote asset";
  if (/^status /.test(reason)) return "not TRADING";
  if (/ is excluded /.test(reason)) return "excluded base (pegged/wrapped)";
  if (/^testnet liveness /.test(reason)) return "testnet liveness below floor";
  if (/^24h quote volume /.test(reason)) return "24h volume below floor";
  if (/^quotePerOrder /.test(reason)) return "quotePerOrder below 1.5x minNotional";
  if (/^no valid range /.test(reason)) return "no valid range derivable";
  if (/^scan failed: /.test(reason)) return "scan failed (fetch or parse error)";
  return reason;
}

export interface RejectionGroup {
  category: string;
  count: number;
  symbols: string[];
}

/** One entry per failed floor, most common first. A symbol failing two floors
 *  is counted under both — the question this answers is "what is excluding
 *  pairs", not "how many pairs were rejected". */
export function groupRejections(rows: readonly ScanRowView[]): RejectionGroup[] {
  const groups = new Map<string, RejectionGroup>();
  for (const r of rows) {
    for (const reason of r.reasons) {
      const category = rejectionCategory(reason);
      const g = groups.get(category) ?? { category, count: 0, symbols: [] };
      g.count++;
      g.symbols.push(r.symbol);
      groups.set(category, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}

/**
 * Why the rejected pairs were rejected. Previously the scan printed eligible
 * pairs only, so a scan that found nothing was indistinguishable from a
 * misconfigured floor — the summary is the whole point of this section.
 */
export function formatRejectedSection(
  rows: readonly ScanRowView[],
  opts: { detailLimit?: number; symbolsPerGroup?: number } = {},
): string[] {
  const rejected = rows.filter((r) => !r.eligible);
  if (rejected.length === 0) return ["  (none — every scanned pair passed the floors)"];
  const symbolsPerGroup = opts.symbolsPerGroup ?? 6;
  const out = groupRejections(rejected).map((g) => {
    const shown = g.symbols.slice(0, symbolsPerGroup).join(", ");
    const more = g.symbols.length > symbolsPerGroup ? `, +${g.symbols.length - symbolsPerGroup} more` : "";
    return `  ${String(g.count).padStart(3)}x ${g.category}: ${shown}${more}`;
  });

  // Near misses first: a pair failing one floor is the one worth acting on.
  const detailLimit = opts.detailLimit ?? 5;
  const nearest = [...rejected]
    .filter((r) => r.reasons.length === 1)
    .sort((a, b) => b.score.score - a.score.score)
    .slice(0, detailLimit);
  if (nearest.length > 0) {
    out.push("", `  highest-scoring pairs that failed exactly one floor:`);
    for (const r of nearest) out.push(`    ${r.symbol} (score ${r.score.score.toFixed(1)}): ${r.reasons[0]}`);
  }
  return out;
}
