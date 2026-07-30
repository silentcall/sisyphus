// npm run digest — send the weekly KPI digest (BUILD_SPEC.md 19.4).
//
// Reads only what already exists: the `daily_stats` rows `npm run report`
// persists, plus halt/reconcile events. Places no orders, touches no config,
// and makes exactly one outbound Telegram call.
//
// Scheduled from cron like the backup (19.3), not from an in-process timer —
// the trading process must not be able to die of a digest failure. The
// once-a-week guard lives in the DB, so a cron that fires twice, or a manual
// run right after the scheduled one, sends once.

import { pathToFileURL } from "node:url";

import { loadConfigFile, loadCredentials } from "./config.js";
import { GridStore } from "./state.js";
import { TelegramAlerts } from "./alerts.js";
import { buildWeeklyDigest, formatWeeklyDigest, type DigestDay, type WeeklyDigest } from "./digest.js";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
export const META_LAST_DIGEST = "lastWeeklyDigestAt";

/** Slightly under a week: cron drifts, and a digest skipped because the run
 *  landed 20 minutes early would silently become fortnightly. */
const MIN_INTERVAL_MS = 6.5 * DAY_MS;

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Read the persisted daily rows that fall inside the window. */
export function digestDaysFromRows(
  rows: readonly Record<string, unknown>[],
  fromMs: number,
  toMs: number,
): DigestDay[] {
  const from = isoDay(fromMs);
  const to = isoDay(toMs);
  return rows
    .filter((r) => {
      const day = String(r["day"]);
      return day >= from && day < to;
    })
    .map((r) => ({
      day: String(r["day"]),
      cycles: Number(r["cycles"] ?? 0),
      netQuote: Number(r["netQuote"] ?? 0),
      feeQuote: Number(r["feeQuote"] ?? 0),
      zigzagReversals: Number(r["zigzagReversals"] ?? 0),
      inventoryDrawdownQuote: Number(r["inventoryDrawdownQuote"] ?? 0),
    }));
}

export interface DigestRunDeps {
  store: GridStore;
  symbol: string;
  totalQuoteCapital: number;
  maxUnrealizedLossQuote: number;
  send: (text: string) => Promise<boolean>;
  out: (line: string) => void;
  now: () => number;
  /** Send even if one went out less than a week ago. */
  force?: boolean;
}

export type DigestRunResult =
  | { status: "sent"; digest: WeeklyDigest; text: string; delivered: boolean }
  | { status: "skipped"; reason: string };

export async function runWeeklyDigest(deps: DigestRunDeps): Promise<DigestRunResult> {
  const now = deps.now();
  const last = Number(deps.store.getMeta(META_LAST_DIGEST) ?? 0);
  if (!deps.force && last > 0 && now - last < MIN_INTERVAL_MS) {
    const daysAgo = ((now - last) / DAY_MS).toFixed(1);
    return { status: "skipped", reason: `last digest was ${daysAgo} days ago (--force to send anyway)` };
  }

  const weekEndMs = now;
  const weekStartMs = now - WEEK_MS;
  const days = digestDaysFromRows(deps.store.listDailyStats("live"), weekStartMs, weekEndMs);
  if (days.length === 0) {
    // A digest of nothing is noise; the absence of rows means `npm run report`
    // has not run, which is an ops problem the operator should notice on their
    // own terms rather than as a weekly empty message.
    return { status: "skipped", reason: "no daily_stats rows in the last 7 days — run npm run report" };
  }

  const digest = buildWeeklyDigest({
    symbol: deps.symbol,
    weekStartMs,
    weekEndMs,
    days,
    haltEvents: deps.store.eventsBetween("halt", weekStartMs, weekEndMs),
    reconcileEvents: deps.store.eventsBetween("reconcile", weekStartMs, weekEndMs),
    totalQuoteCapital: deps.totalQuoteCapital,
    maxUnrealizedLossQuote: deps.maxUnrealizedLossQuote,
  });

  const text = formatWeeklyDigest(digest);
  deps.out(text);
  const delivered = await deps.send(text);
  if (!delivered) deps.out("(telegram disabled or delivery failed — digest printed above only)");

  // Record the attempt either way: a failed send must not turn into a retry
  // storm on the next cron tick, and the text is on stdout/in the log already.
  deps.store.setMeta(META_LAST_DIGEST, String(now));
  deps.store.addEvent("digest", `weekly KPI digest sent (delivered=${delivered})`, now);

  return { status: "sent", digest, text, delivered };
}

async function main(): Promise<void> {
  const force = process.argv.slice(2).includes("--force");
  const cfg = loadConfigFile();
  const creds = loadCredentials(cfg);
  const store = new GridStore(cfg.shadowMode ? "gridbot.shadow.db" : "gridbot.db");
  const alerts = new TelegramAlerts({
    enabled: cfg.telegramEnabled,
    botToken: creds.telegramBotToken,
    chatId: creds.telegramChatId,
    onEvent: (m) => console.error(m),
    retryDelaysMs: [1000, 5000],
  });
  try {
    const result = await runWeeklyDigest({
      store,
      symbol: cfg.symbol,
      totalQuoteCapital: cfg.totalQuoteCapital,
      maxUnrealizedLossQuote: cfg.maxUnrealizedLossQuote,
      send: (text) => alerts.send(text),
      out: (line) => console.log(line),
      now: () => Date.now(),
      force,
    });
    if (result.status === "skipped") console.log(`digest skipped: ${result.reason}`);
  } finally {
    store.close();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`digest failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
