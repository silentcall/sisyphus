import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseGateTransitions, unhealthyStreakMs } from "./scan.js";
import { GridStore } from "./state.js";

const HOUR = 3_600_000;

test("parseGateTransitions orders by ts and reads RED/GREEN from the message", () => {
  const t = parseGateTransitions([
    { ts: 200, message: "gate GREEN: trading enabled" },
    { ts: 100, message: "gate RED: spread 47.1x its rolling median (max 3x)" },
  ]);
  assert.deepEqual(t, [{ ts: 100, red: true }, { ts: 200, red: false }]);
});

test("unhealthyStreakMs: streak survives across scans, breaks on healthy, resets on symbol change", () => {
  const now = 100 * HOUR;
  const scans = [
    { ts: now - 30 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 24 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 18 * HOUR, symbol: "AVAXUSDT", unhealthy: false }, // breaks
    { ts: now - 12 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
  ];
  assert.equal(unhealthyStreakMs(scans, "AVAXUSDT", now), 12 * HOUR);
  assert.equal(unhealthyStreakMs(scans, "SOLUSDT", now), 0, "other symbol has no rows");
  assert.equal(unhealthyStreakMs([], "AVAXUSDT", now), 0);
});

test("scans table round-trips snapshots and incumbentScans filters by role", () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "scans-")), "t.db"));
  const now = 50 * HOUR;
  store.addScanRow({ ts: now - 6 * HOUR, symbol: "AVAXUSDT", role: "incumbent", eligible: true, unhealthy: true, score: 2.5, inputs: "{}" });
  store.addScanRow({ ts: now - 6 * HOUR, symbol: "SOLUSDT", role: "candidate", eligible: true, unhealthy: null, score: 7.1, inputs: "{}" });
  store.addScanRow({ ts: now, symbol: "AVAXUSDT", role: "incumbent", eligible: true, unhealthy: true, score: 2.0, inputs: "{}" });
  const inc = store.incumbentScans(0);
  assert.deepEqual(inc, [
    { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now, symbol: "AVAXUSDT", unhealthy: true },
  ]);
  assert.equal(unhealthyStreakMs(inc, "AVAXUSDT", now), 6 * HOUR);
  store.close();
});
