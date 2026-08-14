import { spawnSync } from "node:child_process";
import { closeSync, realpathSync, openSync } from "node:fs";
import { dirname, basename, join, resolve } from "node:path";

export interface DatabaseLock {
  readonly databasePath: string;
  readonly lockPath: string;
  release(): void;
}

export interface DatabaseLockOptions {
  cwd?: string;
  flockCommand?: string;
}

/** Resolve symlinks in the database identity. If the database (or some of its
 * parent path) does not exist yet, resolve the nearest existing ancestor and
 * append the missing suffix. Thus aliases converge before the lock file is
 * chosen without requiring SQLite to have created the file already. */
function canonicalDatabasePath(databasePath: string, cwd: string): string {
  const absolute = resolve(cwd, databasePath);
  let cursor = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cursor), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

export function databaseLockPath(databasePath: string, cwd = process.cwd()): string {
  return `${canonicalDatabasePath(databasePath, cwd)}.lock`;
}

/**
 * Acquire flock(2) on an fd opened by this process. The helper child applies
 * the lock to the inherited open-file description; when it exits, this
 * process's copy of that same fd keeps the lock alive until release/exit.
 */
export function acquireDatabaseLock(
  databasePath: string,
  options: DatabaseLockOptions = {},
): DatabaseLock {
  const resolvedDatabasePath = canonicalDatabasePath(databasePath, options.cwd ?? process.cwd());
  const lockPath = `${resolvedDatabasePath}.lock`;
  const fd = openSync(lockPath, "a", 0o600);
  const command = options.flockCommand ?? "flock";
  const result = spawnSync(command, ["-n", "3"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", fd],
  });
  if (result.error) {
    closeSync(fd);
    const unavailable = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(
      unavailable
        ? `flock utility unavailable — cannot protect database ${resolvedDatabasePath}`
        : `flock failed for ${resolvedDatabasePath}: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    closeSync(fd);
    const detail = result.stderr.trim();
    throw new Error(
      `database lock is already held for ${resolvedDatabasePath}${detail ? `: ${detail}` : ""}`,
    );
  }
  let released = false;
  return {
    databasePath: resolvedDatabasePath,
    lockPath,
    release: () => {
      if (released) return;
      released = true;
      closeSync(fd);
    },
  };
}
