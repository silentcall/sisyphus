// Candidates view (PLAN.md Part 2): the latest PERSISTED scan, shaped for the
// control page.
//
// Read-only, and deliberately so. This never scans. A scan fetches
// exchangeInfo, 24h tickers and klines for the whole universe, and the web
// server shares an event loop and an API weight budget with the engine that is
// placing orders — so serving a scan on request would make the control page
// compete with the trading loop. The scan runs on its own schedule; this shows
// the snapshot it left behind, with its age stated so a stale one cannot be
// mistaken for fresh.
//
// Nothing here decides anything. Ranking is the scanner's own score, carried
// through unchanged.

export interface CandidateView {
  symbol: string;
  role: "incumbent" | "candidate";
  eligible: boolean;
  /** The scanner's own opportunity score. Not recomputed here. */
  score: number;
  /** Derived range from the scan, when it produced one. */
  lowerBound: number | null;
  upperBound: number | null;
  stepPctAtTop: number | null;
  quoteVolume24h: number | null;
  /** Why the scanner rejected it; empty when eligible. */
  reasons: string[];
}

export interface CandidatesPayload {
  /** Snapshot timestamp, or null when no scan has ever run. */
  scanTs: number | null;
  ageMs: number | null;
  /** Older than the caller's threshold. Shown, never hidden — with its age. */
  stale: boolean;
  incumbent: string | null;
  /** 24.2: the incumbent's own row, always, whatever its rank. The best-first
   *  lists are capped, and a healthy but low-scoring incumbent falls off them,
   *  which left "use the suggested range" with nothing to read. */
  incumbentRow: CandidateView | null;
  /** Eligible rows, best first. */
  candidates: CandidateView[];
  /** Ineligible rows with the scanner's reasons — often the more useful half. */
  rejected: CandidateView[];
}

interface ScanRow {
  ts: number;
  symbol: string;
  role: string;
  eligible: boolean;
  score: number;
  inputs: string;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Parse one persisted row. `inputs` is JSON written by scan.ts; a shape change
 *  or a truncated write must degrade to a usable row, never throw. */
function toView(row: ScanRow): CandidateView {
  let parsed: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(row.inputs);
    if (raw !== null && typeof raw === "object") parsed = raw as Record<string, unknown>;
  } catch {
    // A row we cannot parse still names a symbol and a score; show that much.
  }
  const range = (parsed["range"] ?? null) as Record<string, unknown> | null;
  const reasons = Array.isArray(parsed["reasons"])
    ? (parsed["reasons"] as unknown[]).filter((r): r is string => typeof r === "string")
    : [];
  return {
    symbol: row.symbol,
    role: row.role === "incumbent" ? "incumbent" : "candidate",
    eligible: row.eligible,
    score: row.score,
    lowerBound: range === null ? null : num(range["lowerBound"]),
    upperBound: range === null ? null : num(range["upperBound"]),
    stepPctAtTop: range === null ? null : num(range["stepPctAtTop"]),
    quoteVolume24h: num(parsed["quoteVolume24h"]),
    reasons: row.eligible ? [] : reasons,
  };
}

/**
 * Shape the latest snapshot for display.
 *
 * `maxAgeMs` only sets the `stale` flag. A stale snapshot is still shown, with
 * its age — hiding it would leave the operator with nothing and no explanation,
 * which is worse than old data honestly labelled.
 */
export function candidatesPayload(
  rows: readonly ScanRow[],
  nowMs: number,
  maxAgeMs: number,
  limit = 10,
): CandidatesPayload {
  if (rows.length === 0) {
    return {
      scanTs: null,
      ageMs: null,
      stale: true,
      incumbent: null,
      incumbentRow: null,
      candidates: [],
      rejected: [],
    };
  }
  const scanTs = rows[0]!.ts;
  const views = rows.map(toView);
  const byScore = (a: CandidateView, b: CandidateView): number => b.score - a.score;
  return {
    scanTs,
    ageMs: Math.max(0, nowMs - scanTs),
    stale: nowMs - scanTs > maxAgeMs,
    incumbent: views.find((v) => v.role === "incumbent")?.symbol ?? null,
    incumbentRow: views.find((v) => v.role === "incumbent") ?? null,
    candidates: views
      .filter((v) => v.eligible)
      .sort(byScore)
      .slice(0, limit),
    rejected: views
      .filter((v) => !v.eligible)
      .sort(byScore)
      .slice(0, limit),
  };
}
