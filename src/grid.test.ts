import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeGridLevels,
  initialBuyLevelIndices,
  buildClientOrderId,
  parseClientOrderId,
  makeOrderIdSuffix,
  GridError,
} from "./grid.js";

const TICK = { tickSize: "0.01000000" };

test("11 evenly spaced tick-aligned levels for the default 10-grid config", () => {
  const levels = computeGridLevels(50000, 60000, 10, TICK);
  assert.equal(levels.length, 11);
  assert.equal(levels[0], "50000.00");
  assert.equal(levels[5], "55000.00");
  assert.equal(levels[10], "60000.00");
  for (let i = 1; i < levels.length; i++) {
    assert.ok(Math.abs(Number(levels[i]) - Number(levels[i - 1]) - 1000) < 1e-9);
  }
});

test("non-integer steps stay strictly ascending and tick-aligned", () => {
  const levels = computeGridLevels(100, 200, 7, TICK); // step 14.2857...
  assert.equal(levels.length, 8);
  for (const p of levels) assert.match(p, /^\d+\.\d{2}$/);
  for (let i = 1; i < levels.length; i++) {
    assert.ok(Number(levels[i]) > Number(levels[i - 1]));
  }
});

test("levels colliding after tick rounding refuse loudly", () => {
  // step 0.005 < tickSize 0.01 -> neighboring levels round together
  assert.throws(
    () => computeGridLevels(100.0, 100.05, 10, TICK),
    (e: unknown) => e instanceof GridError && e.message.includes("collide"),
  );
});

test("cold start buys only at levels STRICTLY below current price", () => {
  const levels = computeGridLevels(50000, 60000, 10, TICK);
  assert.deepEqual(initialBuyLevelIndices(levels, 55500), [0, 1, 2, 3, 4, 5]);
  // Price exactly on a level: that level is excluded (strictly below).
  assert.deepEqual(initialBuyLevelIndices(levels, 55000), [0, 1, 2, 3, 4]);
  // Price under the whole grid: nothing to buy.
  assert.deepEqual(initialBuyLevelIndices(levels, 49000), []);
});

test("clientOrderId round-trips exactly", () => {
  const id = buildClientOrderId(3, "BUY", 7, "abc123");
  assert.equal(id, "g3_B_L7_abc123");
  assert.deepEqual(parseClientOrderId(id), { generation: 3, side: "BUY", level: 7, suffix: "abc123" });
  const sell = buildClientOrderId(12, "SELL", 10, makeOrderIdSuffix(1750000000000));
  const parsed = parseClientOrderId(sell);
  assert.ok(parsed && parsed.side === "SELL" && parsed.level === 10 && parsed.generation === 12);
});

test("clientOrderId fits Binance limits (<= 36 chars, allowed charset)", () => {
  const id = buildClientOrderId(999999, "SELL", 9999, "z".repeat(20));
  assert.ok(id.length <= 36, `too long: ${id.length}`);
  assert.match(id, /^[.A-Z:/a-z0-9_-]{1,36}$/);
});

test("foreign order IDs are rejected, never guessed", () => {
  for (const foreign of ["web_abc123", "x-1234", "g3_X_L7_a", "g3_B_L7_", "", "ios_someid", "g_B_L1_a"]) {
    assert.equal(parseClientOrderId(foreign), null, `should reject: ${JSON.stringify(foreign)}`);
  }
});

test("suffixes are unique even within the same millisecond", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 100; i++) seen.add(makeOrderIdSuffix(1750000000000));
  assert.equal(seen.size, 100);
});

test("invalid inputs to buildClientOrderId throw", () => {
  assert.throws(() => buildClientOrderId(-1, "BUY", 0, "a"), GridError);
  assert.throws(() => buildClientOrderId(0, "BUY", 2.5, "a"), GridError);
  assert.throws(() => buildClientOrderId(0, "BUY", 0, "has space"), GridError);
});
