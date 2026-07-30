import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileLogger, formatLogLine } from "./logger.js";

const T0 = Date.UTC(2026, 6, 12, 10, 15, 23, 456);

function tmpPath(name = "test.log"): string {
  return join(mkdtempSync(join(tmpdir(), "gridbot-log-")), name);
}

test("lines are timestamped, tagged, and appended in order", () => {
  const path = tmpPath();
  const log = new FileLogger(path, { nowFn: () => T0 });
  log.line("startup", "starting TESTNET BTCUSDT");
  log.line("halt", "kill switch");
  const content = readFileSync(path, "utf8");
  assert.equal(
    content,
    "2026-07-12T10:15:23.456Z [startup] starting TESTNET BTCUSDT\n" +
      "2026-07-12T10:15:23.456Z [halt] kill switch\n",
  );
  assert.equal(formatLogLine(T0, "x", "y"), "2026-07-12T10:15:23.456Z [x] y\n");
});

test("multi-line messages (reconcile reports) become one tagged row per line", () => {
  const path = tmpPath();
  const log = new FileLogger(path, { nowFn: () => T0 });
  log.line("reconcile", "reconcile OK:\n  adopted: none\n\n  synced: a, b");
  const rows = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.equal(rows.length, 3, "blank rows dropped");
  assert.ok(rows.every((r) => r.includes("[reconcile]")));
  assert.ok(rows[2]!.endsWith("synced: a, b"));
});

test("startup rotation keeps one previous generation", () => {
  const path = tmpPath();
  writeFileSync(path, "x".repeat(2048));
  new FileLogger(path, { maxBytes: 1024, nowFn: () => T0 }).line("k", "fresh");
  assert.ok(existsSync(`${path}.1`), "old log rotated to .1");
  const fresh = readFileSync(path, "utf8");
  assert.ok(fresh.includes("[k] fresh") && !fresh.includes("xxx"));
});

test("small logs are not rotated", () => {
  const path = tmpPath();
  writeFileSync(path, "previous line\n");
  new FileLogger(path, { maxBytes: 1024 * 1024, nowFn: () => T0 }).line("k", "appended");
  assert.ok(!existsSync(`${path}.1`));
  const content = readFileSync(path, "utf8");
  assert.ok(content.startsWith("previous line\n") && content.includes("appended"));
});

test("an unwritable location disables logging without ever throwing", () => {
  const log = new FileLogger("/dev/null/nope/gridbot.log", { nowFn: () => T0 });
  assert.doesNotThrow(() => log.line("k", "into the void"));
});

test("creates missing parent directories", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-log-")), "logs", "deep", "bot.log");
  new FileLogger(path, { nowFn: () => T0 }).line("k", "made dirs");
  assert.ok(readFileSync(path, "utf8").includes("made dirs"));
});
