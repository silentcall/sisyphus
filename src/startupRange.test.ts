import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfig } from "./config.js";
import { startupRangeDecision } from "./index.js";
import {
  STARTUP_REFUSAL_ALERT_INTERVAL_MS,
  alertStartupRefusal,
  redactSecrets,
  refusalKey,
  shouldAlertRefusal,
  type RefusalAlertRecord,
} from "./startupAlert.js";

// Range [50000, 60000], 8 grids by default: one step is 1250.
const PAUSE = buildConfig({ lowerBound: 50000, upperBound: 60000, pauseBuysOnRangeExit: true });
const HALT = buildConfig({ lowerBound: 50000, upperBound: 60000, pauseBuysOnRangeExit: false });

test("Amendment 2026-09-24 B: a fresh grid out of range still refuses, with the margin rule", () => {
  const d = startupRangeDecision(PAUSE, 65000, false);
  assert.equal(d.kind, "refuse");
  assert.match((d as { message: string }).message, /not inside \[50000, 60000\]/);
  assert.equal(startupRangeDecision(PAUSE, 59900, false).kind, "refuse", "the margin band refuses a fresh grid");
  assert.equal(startupRangeDecision(PAUSE, 55000, false).kind, "start");
});

test("Amendment 2026-09-24 B: an existing grid starts out of range in its range-exit mode, above or below", () => {
  for (const price of [65000, 45000]) {
    assert.deepEqual(startupRangeDecision(PAUSE, price, true), {
      kind: "outside",
      mode: "pause-buys",
      reason: `price ${price} at startup is outside grid range [50000, 60000]`,
    });
    assert.equal((startupRangeDecision(HALT, price, true) as { mode: string }).mode, "halt");
  }
});

test("Amendment 2026-09-24 B: an existing grid in the margin band, or on an edge, starts normally", () => {
  for (const price of [59900, 50100, 60000, 50000, 55000]) {
    assert.equal(startupRangeDecision(HALT, price, true).kind, "start", String(price));
  }
});

test("Amendment 2026-09-24 A: the refusal key ignores the numbers that change on every retry", () => {
  const a = "current price 84002.005 is not inside [73196.52, 78663.48] with at least one grid step (683.37) of margin";
  const b = "current price 83916.005 is not inside [73196.52, 78663.48] with at least one grid step (683.37) of margin";
  assert.equal(refusalKey(a), refusalKey(b));
  assert.notEqual(refusalKey(a), refusalKey("a rotation is in progress (state FLATTENED)"));
});

test("Amendment 2026-09-24 A: alert once per reason per 6 hours, again on a new reason", () => {
  const t0 = 1_000_000;
  const prev: RefusalAlertRecord = { key: refusalKey("price 1 is bad"), atMs: t0 };
  assert.equal(shouldAlertRefusal(null, "price 1 is bad", t0), true);
  assert.equal(shouldAlertRefusal(prev, "price 2 is bad", t0 + 60_000), false, "same reason, a minute later");
  assert.equal(shouldAlertRefusal(prev, "price 2 is bad", t0 + STARTUP_REFUSAL_ALERT_INTERVAL_MS), true);
  assert.equal(shouldAlertRefusal(prev, "ledger is locked", t0 + 60_000), true, "a different reason");
});

test("Amendment 2026-09-24 A: a delivered alert is recorded; a failed one is retried next restart", async () => {
  let record: RefusalAlertRecord | null = null;
  const sent: string[] = [];
  let deliver = false;
  const deps = {
    readRecord: () => record,
    writeRecord: (r: RefusalAlertRecord) => {
      record = r;
    },
    send: async (text: string) => {
      sent.push(text);
      return deliver;
    },
    nowMs: () => 5_000,
  };
  assert.equal(await alertStartupRefusal("price 84000 is outside", deps), false);
  assert.equal(record, null, "an undelivered alert is not remembered");
  deliver = true;
  assert.equal(await alertStartupRefusal("price 84001 is outside", deps), true);
  assert.deepEqual(record, { key: refusalKey("price 1 is outside"), atMs: 5_000 });
  assert.equal(await alertStartupRefusal("price 84002 is outside", deps), false, "deduplicated");
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /REFUSING TO START/);

  // An unreadable record never blocks the alert.
  const broken = { ...deps, readRecord: () => { throw new Error("corrupt"); } };
  assert.equal(await alertStartupRefusal("x", broken), true);
});

test("Amendment 2026-09-24 A: secrets from the environment never leave in the alert", () => {
  const env = { BINANCE_API_SECRET: "s3cr3t-value-123", WEB_CONTROL_TOKEN: "tok-abcdefgh", BINANCE_API_KEY: "" };
  assert.equal(
    redactSecrets("failed with s3cr3t-value-123 and tok-abcdefgh", env),
    "failed with [REDACTED] and [REDACTED]",
  );
});
