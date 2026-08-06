import { test } from "node:test";
import assert from "node:assert/strict";

import { KillSwitchArmer, rangeBar, levelRows, fillRows, fmtPnl, fmtClock, listBudget } from "./ui.js";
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
    clientOrderId: `g1_${side === "BUY" ? "B" : "S"}_L${level}_x`,
    exchangeOrderId: 1,
    symbol: "BTCUSDT",
    side,
    generation: 1,
    level,
    price: "0",
    origQty: "0",
    executedQty: "0",
    cummulativeQuoteQty: "0",
    status,
    pairClientOrderId: null,
    feeQuote: 0,
    feeBase: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

test("levelRows: top level first, resting order side/status/size attached, gaps explicit", () => {
  const prices = ["50000.00", "51000.00", "52000.00"];
  const rows = levelRows(prices, [
    { ...openOrder(0, "BUY", "NEW"), origQty: "0.00120000" },
    {
      ...openOrder(2, "SELL", "PARTIALLY_FILLED"),
      origQty: "0.00095000",
      executedQty: "0.00015000",
    },
  ]);
  assert.deepEqual(rows, [
    { index: 2, price: "52000.00", side: "SELL", status: "PARTIALLY_FILLED", qty: "0.00080000" },
    // A gap carries no size, so the web ladder draws a tick rather than a bar.
    { index: 1, price: "51000.00", side: null, status: null, qty: null },
    { index: 0, price: "50000.00", side: "BUY", status: "NEW", qty: "0.00120000" },
  ]);
});

test("levelRows: non-finite order quantities do not reach the web ladder", () => {
  const invalidOriginal = { ...openOrder(0, "BUY", "NEW"), origQty: "Infinity" };
  const invalidExecuted = { ...openOrder(1, "SELL", "PARTIALLY_FILLED"), executedQty: "NaN" };
  assert.deepEqual(
    levelRows(["50000.00", "51000.00"], [invalidOriginal, invalidExecuted]).map((row) => row.qty),
    [null, null],
  );
});

test("fillRows: average price from cumulative quote, partial flagged, zero qty guarded", () => {
  const filled: OrderRow = {
    ...openOrder(5, "BUY", "FILLED"),
    executedQty: "0.00015000",
    cummulativeQuoteQty: "9.60000000",
    updatedAt: 1234,
  };
  const partial: OrderRow = {
    ...openOrder(6, "SELL", "PARTIALLY_FILLED"),
    executedQty: "0.00010000",
    cummulativeQuoteQty: "6.50000000",
  };
  const rows = fillRows([filled, partial]);
  assert.equal(rows[0]!.avgPrice, "64000.00");
  assert.equal(rows[0]!.quote, "9.60");
  assert.equal(rows[0]!.ts, 1234);
  assert.equal(rows[0]!.partial, false);
  assert.equal(rows[1]!.side, "SELL");
  assert.equal(rows[1]!.avgPrice, "65000.00");
  assert.equal(rows[1]!.partial, true);
  // Defensive: a zero-qty row must not divide by zero.
  assert.equal(fillRows([openOrder(0, "BUY", "CANCELED")])[0]!.avgPrice, "…");
});

test("listBudget: shrinks the lists so the dashboard never exceeds terminal height", () => {
  assert.deepEqual(listBudget(24), { fills: 2, events: 3 }, "small terminal gets the floor");
  assert.deepEqual(listBudget(60), { fills: 8, events: 10 }, "tall terminal gets the full lists");
  const mid = listBudget(32);
  assert.ok(mid.fills >= 2 && mid.fills < 8 && mid.events >= 3 && mid.events < 10);
  // The invariant that prevents ink's full-screen-clear "blinking": total
  // dashboard height (~27 fixed lines + the two lists) stays within rows.
  for (const rows of [24, 28, 32, 40, 60]) {
    const b = listBudget(rows);
    assert.ok(27 + (b.fills - 2) + (b.events - 3) <= Math.max(rows, 27), `fits at ${rows} rows`);
  }
});

test("formatting helpers", () => {
  assert.equal(fmtPnl(0.1234), "+0.1234");
  assert.equal(fmtPnl(-0.05), "-0.0500");
  assert.equal(fmtPnl(0), "+0.0000");
  assert.equal(fmtClock(Date.UTC(2026, 6, 11, 14, 30, 9)), "14:30:09");
});
