// Test-support worker (BUILD_SPEC.md 19.2): holds SQLite's write lock on a
// given DB file for a fixed time, from a *separate thread*, so the main thread
// can prove its own writes back off and retry instead of failing instantly.
//
// This has to be another thread: better-sqlite3 is synchronous, so a lock taken
// and released on the main thread could never overlap with a blocked write
// there. Not part of the production bot.

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

const { dbPath, holdMs } = workerData as { dbPath: string; holdMs: number };

const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");
// IMMEDIATE takes the write lock now rather than on first write, so "locked"
// below is a promise the main thread can rely on.
db.exec("BEGIN IMMEDIATE");
db.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('lock-worker', 'held')`);
parentPort?.postMessage("locked");

setTimeout(() => {
  db.exec("COMMIT");
  db.close();
  parentPort?.postMessage("released");
}, holdMs);
