import { test } from "node:test";
import assert from "node:assert/strict";

import { KillSwitchArmer, rangeBar, levelRows, fmtPnl, fmtClock } from "./ui.js";
import type { OrderRow } from "./state.js";

test("kill switch: second press within the window fires", () => {
  let now = 1000;
  const ks = new KillSwitchArmer(3000, () => now);
  assert.equal(ks.press(), "armed");
  assert.equal(ks.armed, true);
  now += 2999;
  assert.equal(ks.press(), "fired");
  assert.equal(ks.armed, false, "firing disarms");
});

test("kill switch: arming expires after 3 s — a late press only re-arms", () => {
  let now = 1000;
  const ks = new KillSwitchArmer(3000, () => now);
  ks.press();
  now += 3001;
  assert.equal(ks.armed, false);
  assert.equal(ks.press(), "armed", "late second press must NOT fire");
  ks.disarm();
  assert.equal(ks.press(), "armed");
});

test("range bar places the marker proportionally and clamps outside the range", () => {
  assert.equal(rangeBar(50000, 60000, 55000, 11), "[-----|-----]");
  assert.equal(rangeBar(50000, 60000, 50000, 11), "[|----------]");
  assert.equal(rangeBar(50000, 60000, 60000, 11), "[----------|]");
  assert.equal(rangeBar(50000, 60000, 49000, 11), "[|----------]", "below range clamps to left");
  assert.equal(rangeBar(50000, 60000, 99000, 11), "[----------|]", "above range clamps to right");
});

function openOrder(level: number, side: "BUY" | "SELL", status: OrderRow["status"]): OrderRow {
  return {
    clientOrderId: `g1_${side === "BUY" ? "B" : "S"}_L${level}_x`, exchangeOrderId: 1,
    symbol: "BTCUSDT", side, generation: 1, level, price: "0", origQty: "0",
    executedQty: "0", cummulativeQuoteQty: "0", status, pairClientOrderId: null,
    feeQuote: 0, feeBase: 0, createdAt: 0, updatedAt: 0,
  };
}

test("levelRows: top level first, resting order side/status attached, gaps explicit", () => {
  const prices = ["50000.00", "51000.00", "52000.00"];
  const rows = levelRows(prices, [
    openOrder(0, "BUY", "NEW"),
    openOrder(2, "SELL", "PARTIALLY_FILLED"),
  ]);
  assert.deepEqual(rows, [
    { index: 2, price: "52000.00", side: "SELL", status: "PARTIALLY_FILLED" },
    { index: 1, price: "51000.00", side: null, status: null },
    { index: 0, price: "50000.00", side: "BUY", status: "NEW" },
  ]);
});

test("formatting helpers", () => {
  assert.equal(fmtPnl(0.1234), "+0.1234");
  assert.equal(fmtPnl(-0.05), "-0.0500");
  assert.equal(fmtPnl(0), "+0.0000");
  assert.equal(fmtClock(Date.UTC(2026, 6, 11, 14, 30, 9)), "14:30:09");
});
