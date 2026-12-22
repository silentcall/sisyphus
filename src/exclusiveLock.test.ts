import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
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

test("regression: real and symlink database paths resolve to one migration lock identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lock-alias-"));
  const realDir = join(dir, "real");
  const aliasDir = join(dir, "alias");
  mkdirSync(realDir);
  symlinkSync(realDir, aliasDir, "dir");
  const realDb = join(realDir, "gridbot.db");
  const aliasDb = join(aliasDir, "gridbot.db");

  assert.equal(
    databaseLockPath(realDb),
    databaseLockPath(aliasDb),
    "a not-yet-created database inherits its canonical parent identity",
  );
  writeFileSync(realDb, "");
  const held = acquireDatabaseLock(realDb);
  try {
    assert.throws(() => acquireDatabaseLock(aliasDb), /already held/i);
  } finally {
    held.release();
  }
});

test("missing flock is reported legibly", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lock-missing-"));
  assert.throws(
    () =>
      acquireDatabaseLock(join(dir, "gridbot.db"), { flockCommand: "definitely-not-a-real-flock-command" }),
    /flock.*unavailable/i,
  );
});
