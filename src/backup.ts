// npm run backup — snapshot the configured ledger (BUILD_SPEC.md 19.3). Uses SQLite's
// native online backup API, so a snapshot taken while the engine is mid-trade
// is a consistent point-in-time copy: no torn WAL, no need to stop the bot.
//
// Run from OS cron, never from an in-process timer — a backup that fails, or
// fills the disk, must not be able to take the trading process down with it.
// The bot's failure domain and the backup's stay separate on purpose.
//
// Every snapshot is verified before it counts: a backup nobody has ever read
// is a guess, not a backup.

import Database from "better-sqlite3";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { loadConfigFile } from "./config.js";
import { ledgerDatabasePath, ledgerEnvironment, type LedgerModeConfig } from "./state.js";

export const BACKUP_DIR = "backups";
const PREFIX = "gridbot-";
const SUFFIX = ".db";

/** 19.3: 14 daily + 4 weekly. The weeklies are chosen from snapshots OLDER
 *  than the oldest kept daily, so they extend reach to roughly six weeks
 *  rather than duplicating the fortnight the dailies already cover. */
export const DEFAULT_RETENTION = Object.freeze({ dailyKeep: 14, weeklyKeep: 4 });

export interface RetentionPolicy {
  dailyKeep: number;
  weeklyKeep: number;
}

/** UTC `gridbot-YYYYMMDD-HHMMSS.db` — sorts lexically in time order, and is
 *  unambiguous across the DST shifts a local-time name would duplicate. */
export function backupFileName(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${PREFIX}${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${SUFFIX}`
  );
}

/** Inverse of backupFileName; null for anything this tool did not write —
 *  retention must never delete a file it cannot prove is its own. */
export function parseBackupTime(name: string): number | null {
  const m = /^gridbot-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db$/.exec(name);
  if (!m) return null;
  const [, y, mo, da, h, mi, s] = m;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(s));
  // Round-trip guard: rejects "20260231" and friends, which Date.UTC rolls over.
  return backupFileName(ms) === name ? ms : null;
}

const DAY_MS = 86_400_000;

/** UTC day index; the calendar day a snapshot belongs to. */
function dayIndex(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/** UTC week index (weeks start Thursday because the epoch was one — the
 *  boundary is arbitrary, only its consistency matters here). */
function weekIndex(ms: number): number {
  return Math.floor(ms / (7 * DAY_MS));
}

export interface RetentionPlan {
  keep: string[];
  remove: string[];
  /** Files in the directory this tool did not write — never touched. */
  ignored: string[];
}

/**
 * Decide which snapshots survive. Newest-first within each calendar day and
 * week; the newest `dailyKeep` days and `weeklyKeep` weeks are kept, the rest
 * removed. Unrecognized filenames are always kept — this function is the only
 * thing standing between a stray `rm` and someone else's file.
 */
export function planRetention(
  names: readonly string[],
  policy: RetentionPolicy = DEFAULT_RETENTION,
): RetentionPlan {
  const dated: { name: string; ms: number }[] = [];
  const foreign: string[] = [];
  for (const name of names) {
    const ms = parseBackupTime(name);
    if (ms === null) foreign.push(name);
    else dated.push({ name, ms });
  }
  dated.sort((a, b) => b.ms - a.ms); // newest first

  // Newest snapshot in each of the N newest buckets. `dated` is newest-first,
  // so the first entry seen for a bucket is that bucket's survivor.
  const newestPerBucket = (
    entries: readonly { name: string; ms: number }[],
    index: (ms: number) => number,
    limit: number,
  ): { name: string; ms: number }[] => {
    const seen = new Map<number, { name: string; ms: number }>();
    for (const entry of entries) {
      const bucket = index(entry.ms);
      if (!seen.has(bucket)) seen.set(bucket, entry);
    }
    return [...seen.entries()]
      .sort((a, b) => b[0] - a[0])
      .slice(0, limit)
      .map(([, entry]) => entry);
  };

  const dailies = newestPerBucket(dated, dayIndex, policy.dailyKeep);
  // Weeklies extend the history BEYOND the daily window — picking week buckets
  // that the dailies already cover would buy no extra reach at all.
  const oldestDaily = dailies.length > 0 ? dailies[dailies.length - 1]!.ms : Infinity;
  const weeklies = newestPerBucket(
    dated.filter((e) => e.ms < oldestDaily),
    weekIndex,
    policy.weeklyKeep,
  );

  const keep = new Set([...dailies, ...weeklies].map((e) => e.name));

  return {
    keep: dated.filter((e) => keep.has(e.name)).map((e) => e.name),
    remove: dated.filter((e) => !keep.has(e.name)).map((e) => e.name),
    ignored: foreign,
  };
}

export interface BackupDeps {
  dbPath: string;
  dir: string;
  now: () => number;
  /** Copy source → destination via SQLite's online backup. */
  snapshot: (source: string, destination: string) => Promise<void>;
  /** Throws when the snapshot is unreadable or fails an integrity check. */
  verify: (path: string) => void;
  listFiles: (dir: string) => string[];
  removeFile: (path: string) => void;
  sizeOf: (path: string) => number;
  out: (line: string) => void;
  policy?: RetentionPolicy;
}

export interface BackupResult {
  file: string;
  bytes: number;
  removed: string[];
}

/** Take one snapshot, verify it, then apply retention. Retention runs AFTER a
 *  verified new snapshot exists — never delete an old restore point on the
 *  strength of a new one that hasn't been proven readable. */
export async function runBackup(deps: BackupDeps): Promise<BackupResult> {
  const name = backupFileName(deps.now());
  const dest = join(deps.dir, name);

  await deps.snapshot(deps.dbPath, dest);
  try {
    deps.verify(dest);
  } catch (e) {
    // A corrupt snapshot must not sit in the directory looking like a restore
    // point, and must not count toward retention.
    try {
      deps.removeFile(dest);
    } catch {
      // best effort — the throw below is what matters
    }
    throw new Error(`backup verification failed for ${name}: ${(e as Error).message}`, { cause: e });
  }

  const bytes = deps.sizeOf(dest);
  deps.out(`backup: ${dest} (${(bytes / 1024 / 1024).toFixed(2)} MiB, verified)`);

  const plan = planRetention(deps.listFiles(deps.dir), deps.policy ?? DEFAULT_RETENTION);
  const removed: string[] = [];
  for (const stale of plan.remove) {
    deps.removeFile(join(deps.dir, stale));
    removed.push(stale);
  }
  if (removed.length > 0) deps.out(`retention: removed ${removed.length} old snapshot(s)`);
  deps.out(`retention: ${plan.keep.length} snapshot(s) retained in ${deps.dir}/`);

  return { file: dest, bytes, removed };
}

// ---------------------------------------------------------------------------
// Real I/O
// ---------------------------------------------------------------------------

/** SQLite's online backup: consistent even against a database being written. */
export async function sqliteSnapshot(source: string, destination: string): Promise<void> {
  const db = new Database(source, { readonly: true });
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }
}

/** Open the snapshot and make it prove itself: integrity check, plus a read of
 *  the tables a restore actually depends on. */
export function verifySnapshot(path: string): void {
  // Read-write on purpose, even though nothing is written: a read-only handle
  // on a WAL database cannot clean up its own -wal/-shm sidecars, which would
  // leave every snapshot as three files instead of one. Closing a read-write
  // handle checkpoints and removes them, so each backup stays a single
  // self-contained file you can copy over gridbot.db.
  const db = new Database(path);
  try {
    const rows = db.pragma("integrity_check") as { integrity_check: string }[];
    const result = rows[0]?.integrity_check ?? "missing";
    if (result !== "ok") throw new Error(`integrity_check returned ${result}`);
    // Not a formality: an empty file passes integrity_check happily.
    db.prepare("SELECT COUNT(*) AS n FROM orders").get();
    db.prepare("SELECT COUNT(*) AS n FROM cycles").get();
    db.prepare("SELECT COUNT(*) AS n FROM meta").get();
  } finally {
    db.close();
  }
}

/**
 * A backup follows the ledger the running config actually writes. Shadow
 * ledgers get their own directory: retention prunes by filename within one
 * directory, so two environments sharing it would prune each other's history.
 */
export function backupTargetFor(config: LedgerModeConfig): { dbPath: string; dir: string } {
  const dbPath = ledgerDatabasePath(config);
  return { dbPath, dir: dbPath === "gridbot.db" ? BACKUP_DIR : join(BACKUP_DIR, ledgerEnvironment(config)) };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dbIdx = args.indexOf("--db");
  const dirIdx = args.indexOf("--dir");
  // An unreadable config must not stop a backup: fall back to the default
  // ledger rather than leaving the operator with no snapshot at all.
  let target = { dbPath: "gridbot.db", dir: BACKUP_DIR };
  try {
    target = backupTargetFor(loadConfigFile());
  } catch {
    // keep the default target
  }
  const dbPath = dbIdx >= 0 ? (args[dbIdx + 1] ?? target.dbPath) : target.dbPath;
  const dir = dirIdx >= 0 ? (args[dirIdx + 1] ?? target.dir) : target.dir;

  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });

  await runBackup({
    dbPath,
    dir,
    now: () => Date.now(),
    snapshot: sqliteSnapshot,
    verify: verifySnapshot,
    listFiles: (d) => readdirSync(d),
    removeFile: (p) => unlinkSync(p),
    sizeOf: (p) => statSync(p).size,
    out: (line) => console.log(line),
  });
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`backup failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
