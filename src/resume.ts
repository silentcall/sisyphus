// The kill switch outlives the process (BUILD_SPEC.md Amendment 2026-12-23d): a
// kill is recorded in the ledger, and every later start stays halted until a
// person resumes. `npm run resume` is that step for a stopped bot; Restart, Save
// and restart, and Re-range on the control page are the others.

import { pathToFileURL } from "node:url";

import { loadConfigFile } from "./config.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { GridStore, ledgerDatabasePath } from "./state.js";

const KILL_META = "killedAt";

type Meta = Pick<GridStore, "getMeta" | "setMeta" | "deleteMeta">;

/** Before the halt, so a crash during its cleanup still leaves the bot killed.
 *  Never throws: a disk error must not stop the halt itself. */
export function recordKill(store: Meta, nowMs: number, onError: (message: string) => void): void {
  try {
    store.setMeta(KILL_META, new Date(nowMs).toISOString());
  } catch (e) {
    onError(`the kill could not be saved, so a restart would trade again: ${(e as Error).message}`);
  }
}

export function clearKill(store: Meta): boolean {
  const killed = store.getMeta(KILL_META) !== undefined;
  store.deleteMeta(KILL_META);
  return killed;
}

/** Why a start must stay halted, or null. */
export function killHold(store: Meta): string | null {
  const at = store.getMeta(KILL_META);
  if (at === undefined) return null;
  return `kill switch pressed ${at} — resume with Restart on the control page, or stop the bot and run npm run resume`;
}

function main(): void {
  const path = ledgerDatabasePath(loadConfigFile());
  const lock = acquireDatabaseLock(path); // refuses while the bot runs
  try {
    const store = new GridStore(path);
    try {
      const killed = clearKill(store);
      if (killed) store.addEvent("resume", "kill cleared by npm run resume");
      console.log(
        killed ? "Kill cleared. The bot trades again when you start it." : "The bot is not killed.",
      );
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    console.error(`resume FAILED: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
