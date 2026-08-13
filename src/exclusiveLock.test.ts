import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { acquireDatabaseLock, databaseLockPath } from "./exclusiveLock.js";

test("database lock path is absolute and derived from the resolved database path", () => {
  const cwd = mkdtempSync(join(tmpdir(), "gridbot-lock-path-"));
  const first = databaseLockPath("state/gridbot.db", cwd);
  const second = databaseLockPath("other/gridbot.db", cwd);
  assert.ok(isAbsolute(first));
  assert.equal(first, join(cwd, "state", "gridbot.db.lock"));
  assert.notEqual(first, second);
});

test("the process acquires and holds the database lock until release", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lock-held-"));
  const db = join(dir, "gridbot.db");
  const first = acquireDatabaseLock(db);
  assert.throws(() => acquireDatabaseLock(db), /already held/i);
  first.release();
  const second = acquireDatabaseLock(db);
  second.release();
});

test("missing flock is reported legibly", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lock-missing-"));
  assert.throws(
    () => acquireDatabaseLock(join(dir, "gridbot.db"), { flockCommand: "definitely-not-a-real-flock-command" }),
    /flock.*unavailable/i,
  );
});
