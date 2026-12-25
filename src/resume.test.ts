import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearKill, killHold, recordKill } from "./resume.js";
import { GridStore } from "./state.js";

test("a kill survives a restart until it is cleared, and a failed write never throws", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-resume-")), "t.db");
  const first = new GridStore(path);
  assert.equal(killHold(first), null);
  recordKill(first, Date.UTC(2026, 11, 23), assert.fail);
  first.close();
  const errors: string[] = [];
  recordKill(first, 0, (m) => errors.push(m)); // the ledger is closed
  assert.match(errors.join(), /could not be saved/);

  const second = new GridStore(path);
  assert.match(killHold(second)!, /pressed 2026-12-23T00:00.*npm run resume/);
  assert.equal(clearKill(second), true);
  assert.equal(killHold(second), null);
  assert.equal(clearKill(second), false);
  second.close();
});

test("startup reads the kill before any fill is replayed; only the operator's own actions clear it", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const at = (needle: string): number => {
    const i = index.indexOf(needle);
    assert.ok(i >= 0, `index.ts lost: ${needle}`);
    return i;
  };
  assert.ok(
    at("engine.latchHaltAtStartup(killedBefore)") < at("await acceptStartupReport(await runReconcile())"),
  );
  assert.match(index, /const startupHalt =\s*killedBefore \?\?/);
  assert.match(index, /recordKill\([^;]*;\s*return engine\.haltNow\(reason\);/, "saved before the halt");
  assert.match(index, /restart: \(reason\) => \{\s*resumeByOperator\(\);\s*requestStop\(reason, true\);/);
  assert.match(index, /handoff: \(\) => \{\s*resumeByOperator\(\);/);
  assert.equal(index.match(/clearKill\(/g)!.length, 1, "Stop, the autopilot and a crash never clear it");
  assert.equal(index.match(/resumeByOperator\(\)/g)!.length, 2);
});
