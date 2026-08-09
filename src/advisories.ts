// Advisories (PLAN.md Part 1): exchange announcements as FACTS, shown next to
// the numbers. Knowledge, never judgement.
//
// BUILD_SPEC:502 forbids prediction/ML/LLM in any decision loop, and this
// module sits outside every loop by construction. Nothing here mutates a
// score, reorders or filters candidates, changes sizing, or triggers or blocks
// any order. Every row carries a source URL; the operator clicks through and
// decides. The trading decision stays with the human.
//
// Why it exists: scan.ts:192 already filters `status === "TRADING"`, so a
// symbol ALREADY halted or delisted is excluded from candidates. What nothing
// sees is the ANNOUNCEMENT, which lands days before status flips to BREAK.
// The highest-value use is not picking candidates — it is telling the operator
// that the pair they are trading RIGHT NOW is scheduled for removal.

export const ADVISORY_CATALOG_DELISTING = 161;

/**
 * Both known CMS paths, tried in order.
 *
 * These are UNDOCUMENTED endpoints. Measured on 2026-08-09: the `composite`
 * path served this data and then began returning HTTP 400 to the identical
 * request minutes later, while `apex` kept working. That is exactly why this
 * feature is advisory-only and why a total failure has to degrade to silence
 * rather than to a wrong answer. Never make an order decision depend on it.
 */
export const ADVISORY_SOURCES: readonly string[] = Object.freeze([
  "https://www.binance.com/bapi/apex/v1/public/apex/cms/article/list/query",
  "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query",
]);

export type AdvisoryCategory = "delisting" | "removal" | "other";

export interface Advisory {
  /** Stable article id from the feed; the primary key for idempotent writes. */
  id: number;
  title: string;
  url: string;
  publishedAtMs: number;
  category: AdvisoryCategory;
  /** Base assets named in the title that are real assets on this exchange.
   *  Empty when the title names none — we do not guess. */
  assets: string[];
}

interface RawArticle {
  id: number;
  code: string;
  title: string;
  releaseDate: number;
}

/**
 * Tokens that are never a tradable asset.
 *
 * Deliberately tiny. The real filter is intersection with the exchange's own
 * asset list, and the token regex only matches ALL-CAPS runs, so ordinary
 * title-case words ("Binance", "Will", "the") cannot match in the first place.
 *
 * An earlier version listed common English words including THE — which threw
 * away a real delisting. The live feed on 2026-08-09 carried "Binance Margin
 * And Loan Will Delist HOT, THE on 2026-07-03", where THE is Thena, a listed
 * token, and the stoplist silently dropped it.
 *
 * The bias is deliberate and asymmetric: for an advisory the operator reads
 * and judges, a MISSED delisting costs money while a spurious one costs a few
 * seconds of attention. Over-report.
 */
const NOT_A_TICKER = new Set(["USDT", "USD", "UTC", "P2P", "VIP", "FAQ", "KYC"]);

/**
 * Assets named in a title, keeping only those the exchange actually lists.
 *
 * Titles are prose and inconsistent: "Binance Will Delist ACX, HFT, PIVX..."
 * names its assets, while "Notice of Removal of Spot Trading Pairs -
 * 2026-08-07" names none. Intersecting with the known asset universe is what
 * makes this deterministic — a token is an asset because the exchange says so,
 * not because it looked like one.
 */
export function extractAssets(title: string, knownAssets: ReadonlySet<string>): string[] {
  const tokens = title.match(/\b[A-Z][A-Z0-9]{1,9}\b/g) ?? [];
  const out: string[] = [];
  for (const t of tokens) {
    if (NOT_A_TICKER.has(t)) continue;
    if (!knownAssets.has(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** Coarse bucket from the title. Only used for display ordering and wording. */
export function classify(title: string): AdvisoryCategory {
  const t = title.toLowerCase();
  if (t.includes("delist")) return "delisting";
  if (t.includes("removal") || t.includes("remove")) return "removal";
  return "other";
}

export function articleUrl(code: string): string {
  return `https://www.binance.com/en/support/announcement/${code}`;
}

/**
 * Feed JSON -> advisories. Tolerant of shape drift: anything unparseable is
 * skipped rather than thrown, because an undocumented feed changing shape must
 * never take down the caller.
 */
export function parseAdvisories(payload: unknown, knownAssets: ReadonlySet<string>): Advisory[] {
  const catalogs = (payload as { data?: { catalogs?: unknown[] } } | null)?.data?.catalogs;
  if (!Array.isArray(catalogs)) return [];
  const out: Advisory[] = [];
  for (const catalog of catalogs) {
    const articles = (catalog as { articles?: unknown[] }).articles;
    if (!Array.isArray(articles)) continue;
    for (const raw of articles) {
      const a = raw as Partial<RawArticle>;
      if (typeof a.id !== "number" || typeof a.title !== "string" || typeof a.code !== "string") continue;
      const publishedAtMs = typeof a.releaseDate === "number" ? a.releaseDate : 0;
      out.push({
        id: a.id,
        title: a.title,
        url: articleUrl(a.code),
        publishedAtMs,
        category: classify(a.title),
        assets: extractAssets(a.title, knownAssets),
      });
    }
  }
  return out;
}

/** Advisories naming this base asset, newest first. */
export function advisoriesForAsset(advisories: readonly Advisory[], baseAsset: string): Advisory[] {
  return advisories
    .filter((a) => a.assets.includes(baseAsset))
    .sort((x, y) => y.publishedAtMs - x.publishedAtMs);
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The block that matters most: is the pair we are trading RIGHT NOW named in a
 * removal notice? Returns null when it is not — silence is the normal case and
 * a feature that shouts every run is one the operator stops reading.
 */
export function incumbentWarning(
  advisories: readonly Advisory[],
  baseAsset: string,
  symbol: string,
): string | null {
  const hits = advisoriesForAsset(advisories, baseAsset);
  if (hits.length === 0) return null;
  const lines = [
    `ADVISORY — ${symbol} is named in ${hits.length} exchange announcement(s).`,
    `This is information, not a decision. Read the notice and judge for yourself;`,
    `nothing has been changed and no order was affected.`,
  ];
  for (const h of hits.slice(0, 3)) {
    lines.push(`  ${day(h.publishedAtMs)}  ${h.title}`);
    lines.push(`            ${h.url}`);
  }
  return lines.join("\n");
}

/** Report block for a candidate list. Empty string when there is nothing. */
export function formatAdvisories(advisories: readonly Advisory[], unreachable: boolean): string {
  if (unreachable) {
    return (
      "Advisories\n" +
      "  could not reach the exchange announcement feed — no advisories this run.\n" +
      "  (advisory-only: this never blocks a scan, a rotation, or an order)"
    );
  }
  if (advisories.length === 0) return "";
  const named = advisories.filter((a) => a.assets.length > 0);
  const lines = ["Advisories (exchange announcements — facts, not recommendations)"];
  for (const a of named.slice(0, 10)) {
    lines.push(`  ${day(a.publishedAtMs)}  [${a.assets.join(", ")}]  ${a.title}`);
    lines.push(`            ${a.url}`);
  }
  const unattributed = advisories.length - named.length;
  if (unattributed > 0) {
    lines.push(
      `  ${unattributed} further notice(s) name no asset we could match — not guessed at, read them directly:`,
    );
    lines.push(`            https://www.binance.com/en/support/announcement/c-${ADVISORY_CATALOG_DELISTING}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Fetching. Isolated so a failure here can never reach the engine.
// ---------------------------------------------------------------------------

export interface AdvisoryFetch {
  advisories: Advisory[];
  /** True when no source answered. The caller SHOWS this; it never halts. */
  unreachable: boolean;
}

export interface AdvisoryFetchDeps {
  /** Injected for tests; defaults to global fetch (built in — no dependency). */
  get?: (url: string) => Promise<unknown>;
  sources?: readonly string[];
  catalogId?: number;
  pageSize?: number;
  timeoutMs?: number;
}

async function defaultGet(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

/**
 * Try each source in order; the first that parses to at least one advisory
 * wins. Every failure mode — network, timeout, HTTP error, shape drift — is
 * swallowed and reported as `unreachable`, because this feature must degrade
 * to silence and never to an exception in a process that is holding orders.
 */
export async function fetchAdvisories(
  knownAssets: ReadonlySet<string>,
  deps: AdvisoryFetchDeps = {},
): Promise<AdvisoryFetch> {
  const sources = deps.sources ?? ADVISORY_SOURCES;
  const catalogId = deps.catalogId ?? ADVISORY_CATALOG_DELISTING;
  const pageSize = deps.pageSize ?? 20;
  const timeoutMs = deps.timeoutMs ?? 8_000;
  const get = deps.get ?? ((url: string) => defaultGet(url, timeoutMs));

  for (const base of sources) {
    try {
      const url = `${base}?type=1&catalogId=${catalogId}&pageNo=1&pageSize=${pageSize}`;
      const advisories = parseAdvisories(await get(url), knownAssets);
      if (advisories.length > 0) return { advisories, unreachable: false };
    } catch {
      // Deliberately swallowed: try the next source, then report unreachable.
    }
  }
  return { advisories: [], unreachable: true };
}
