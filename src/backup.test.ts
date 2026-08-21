import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import {
  backupFileName,
  backupTargetFor,
  parseBackupTime,
  planRetention,
  runBackup,
  sqliteSnapshot,
  verifySnapshot,
  DEFAULT_RETENTION,
  type BackupDeps,
} from "./backup.js";
import { GridStore } from "./state.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 6, 31, 12, 0, 0); // 2026-07-31T12:00:00Z

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "gridbot-backup-"));
}

// ---- naming ----

test("backup file names are UTC and round-trip through the parser", () => {
  assert.equal(backupFileName(T0), "gridbot-20260731-120000.db");
  assert.equal(parseBackupTime("gridbot-20260731-120000.db"), T0);
});

test("parseBackupTime refuses anything this tool did not write", () => {
  for (const name of [
    "gridbot.db", // the live database itself
    "gridbot-20260731.db", // no time component
    "gridbot-20260731-120000.db.tmp",
    "notes.txt",
    "gridbot-20260231-120000.db", // Feb 31 — Date.UTC would silently roll over
    "gridbot-20261331-120000.db", // month 13
  ]) {
    assert.equal(parseBackupTime(name), null, name);
  }
});

// ---- retention ----

test("retention keeps the newest snapshot per day for the daily window", () => {
  const names = [
    backupFileName(T0), // today, noon
    backupFileName(T0 - 3600_000), // today, 11:00 — same day, older
    backupFileName(T0 - DAY),
    backupFileName(T0 - 2 * DAY),
  ];
  const plan = planRetention(names, { dailyKeep: 14, weeklyKeep: 0 });
  assert.ok(plan.keep.includes(backupFileName(T0)));
  assert.ok(
    plan.remove.includes(backupFileName(T0 - 3600_000)),
    "the older snapshot from the same day is superseded",
  );
  assert.ok(plan.keep.includes(backupFileName(T0 - DAY)));
});

test("retention keeps weekly restore points past the daily window", () => {
  // One snapshot a day for 40 days.
  const names = Array.from({ length: 40 }, (_, i) => backupFileName(T0 - i * DAY));
  const plan = planRetention(names, DEFAULT_RETENTION);

  for (let i = 0; i < 14; i++) {
    assert.ok(plan.keep.includes(backupFileName(T0 - i * DAY)), `day -${i} must survive`);
  }
  assert.equal(plan.keep.length + plan.remove.length, 40, "every snapshot is accounted for");
  assert.equal(plan.keep.length, 18, "14 dailies + 4 weeklies, no overlap between the buckets");
  const oldestKept = Math.min(...plan.keep.map((n) => parseBackupTime(n)!));
  const reachDays = (T0 - oldestKept) / DAY;
  assert.ok(reachDays >= 21, `weeklies must reach well past the daily window, got ${reachDays} days`);
});

test("retention never removes a file it cannot prove it wrote", () => {
  const plan = planRetention(["gridbot.db", "README.md", "gridbot-20260101-000000.db", backupFileName(T0)], {
    dailyKeep: 1,
    weeklyKeep: 0,
  });
  assert.deepEqual(plan.ignored.sort(), ["README.md", "gridbot.db"]);
  assert.deepEqual(plan.remove, ["gridbot-20260101-000000.db"]);
  assert.deepEqual(plan.keep, [backupFileName(T0)]);
});

test("a backup follows the ledger the config writes, and shadow ledgers keep their own directory", () => {
  assert.deepEqual(backupTargetFor({ shadowMode: false, useTestnet: true }), {
    dbPath: "gridbot.db",
    dir: "backups",
  });
  assert.deepEqual(backupTargetFor({ shadowMode: false, useTestnet: false }), {
    dbPath: "gridbot.db",
    dir: "backups",
  });
  // Retention prunes by filename within one directory, and both shadow
  // ledgers produce identically-named snapshots — sharing "backups" would let
  // one environment prune the other's history.
  assert.deepEqual(backupTargetFor({ shadowMode: true, useTestnet: true }), {
    dbPath: "gridbot.shadow.db",
    dir: join("backups", "shadow"),
  });
  assert.deepEqual(backupTargetFor({ shadowMode: true, useTestnet: false }), {
    dbPath: "gridbot.shadow.live.db",
    dir: join("backups", "shadow-live"),
  });
});

test("retention on an empty directory does nothing", () => {
  const plan = planRetention([]);
  assert.deepEqual(plan, { keep: [], remove: [], ignored: [] });
});

// ---- snapshot + verify against real SQLite ----

test("an online snapshot of a live database is complete and verifiable", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "gridbot.db");
  const store = new GridStore(dbPath);
  store.recordPendingNew({
    clientOrderId: "g1_B_L3_a1",
    symbol: "LINKUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "8.100",
    origQty: "1.2",
  });
  store.setMeta("marker", "before-backup");

  const dest = join(dir, backupFileName(T0));
  await sqliteSnapshot(dbPath, dest); // store still open: this is the point
  verifySnapshot(dest);

  // Writes AFTER the snapshot must not appear in it — it is a point in time.
  store.setMeta("marker", "after-backup");
  const restored = new GridStore(dest);
  assert.equal(restored.getMeta("marker"), "before-backup");
  assert.ok(restored.getOrder("g1_B_L3_a1"), "the order written before the snapshot is in it");
  restored.close();
  store.close();
});

test("verifySnapshot rejects a truncated or non-database file", () => {
  const dir = freshDir();
  const junk = join(dir, "junk.db");
  writeFileSync(junk, "this is not a database");
  assert.throws(() => verifySnapshot(junk));

  // An empty SQLite file passes integrity_check — the table reads are what
  // catch it.
  const empty = join(dir, "empty.db");
  new Database(empty).close();
  assert.throws(() => verifySnapshot(empty), /orders/i);
});

// ---- the full run ----

function realDeps(dir: string, dbPath: string, now: number, over: Partial<BackupDeps> = {}): BackupDeps {
  return {
    dbPath,
    dir,
    now: () => now,
    snapshot: sqliteSnapshot,
    verify: verifySnapshot,
    listFiles: (d) => readdirSync(d),
    removeFile: (p) => unlinkSync(p),
    sizeOf: (p) => statSync(p).size,
    out: () => {},
    ...over,
  };
}

test("runBackup writes a verified snapshot and prunes what retention drops", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "gridbot.db");
  const store = new GridStore(dbPath);
  store.setMeta("marker", "live");
  store.close();

  // A year of daily snapshots already on disk (contents irrelevant — retention
  // works off the names).
  for (let age = 1; age <= 365; age++) {
    writeFileSync(join(dir, backupFileName(T0 - age * DAY)), "stale");
  }

  const result = await runBackup(realDeps(dir, dbPath, T0));

  assert.equal(result.file, join(dir, backupFileName(T0)));
  assert.ok(result.bytes > 0);
  const left = readdirSync(dir);
  assert.ok(left.includes(backupFileName(T0)), "today's verified snapshot survives");
  assert.ok(left.includes("gridbot.db"), "the live database is never touched");
  const snapshots = left.filter((n) => parseBackupTime(n) !== null);
  assert.equal(snapshots.length, 18, "14 daily + 4 weekly survive");
  assert.equal(result.removed.length, 365 - 17, "everything outside both windows is pruned");
  assert.deepEqual(
    snapshots.filter((n) => left.includes(`${n}-wal`) || left.includes(`${n}-shm`)),
    [],
    "each snapshot is one self-contained file, not a db+wal+shm trio",
  );
});

test("a snapshot that fails verification is deleted and never prunes anything", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "gridbot.db");
  new GridStore(dbPath).close();
  const existing = backupFileName(T0 - 500 * DAY); // far outside retention
  writeFileSync(join(dir, existing), "an old but precious restore point");

  await assert.rejects(
    runBackup(
      realDeps(dir, dbPath, T0, {
        verify: () => {
          throw new Error("integrity_check returned malformed");
        },
      }),
    ),
    /backup verification failed/,
  );

  const left = readdirSync(dir).sort();
  assert.ok(!left.includes(backupFileName(T0)), "the bad snapshot is not left lying around");
  assert.ok(
    left.includes(existing),
    "retention must not run on the strength of a snapshot that failed to verify",
  );
});
