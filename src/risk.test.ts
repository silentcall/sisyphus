import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GridStore } from "./state.js";
import { RiskMonitor, utcMidnight, type RiskConfig } from "./risk.js";

const CFG: RiskConfig = {
  symbol: "BTCUSDT",
  lowerBound: 50000,
  upperBound: 60000,
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
  pauseBuysOnRangeExit: false,
};

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-risk-")), "test.db"));
}

const NOW = Date.UTC(2026, 6, 11, 14, 30, 0);
const CANDLE = { openTime: NOW - 60_000, open: 55000, high: 55100, low: 54900, close: 55000 };

function cycleAt(pnl: number, closedAt: number) {
  return {
    generation: 1,
    level: 1,
    qty: "0.0002",
    buyClientOrderId: "b",
    sellClientOrderId: `s${closedAt}${pnl}`,
    buyQuote: 10,
    sellQuote: 10 + pnl,
    feeQuote: 0.01,
    pnlQuote: pnl,
    closedAt,
  };
}

test("utcMidnight is the UTC day boundary", () => {
  assert.equal(utcMidnight(NOW), Date.UTC(2026, 6, 11));
});

test("daily realized loss breach halts; yesterday's losses don't count", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  store.recordCycle(cycleAt(-26, utcMidnight(NOW) - 3600_000)); // yesterday
  assert.deepEqual(risk.evaluate({ nowMs: NOW, currentPrice: 55000, lastClosedCandle: CANDLE }).halts, []);

  store.recordCycle(cycleAt(-20, NOW - 3600_000));
  store.recordCycle(cycleAt(-5.5, NOW - 60_000));
  const verdict = risk.evaluate({ nowMs: NOW, currentPrice: 55000, lastClosedCandle: CANDLE });
  assert.equal(verdict.halts.length, 1);
  assert.ok(verdict.halts[0]!.includes("daily realized loss"));
  store.close();
});

test("unrealized loss on held inventory uses the paired buy's actual cost", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  // Bot bought 0.002 for 110 quote incl. fees, sell still resting.
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_x",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "55000.00",
    origQty: "0.002",
  });
  store.applyExecution({
    clientOrderId: "g1_B_L2_x",
    status: "FILLED",
    executedQty: "0.002",
    cummulativeQuoteQty: "109.90",
    feeQuoteDelta: 0.1,
  });
  store.recordPendingNew({
    clientOrderId: "g1_S_L3_x",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 3,
    price: "56000.00",
    origQty: "0.002",
    pairClientOrderId: "g1_B_L2_x",
  });
  store.ackOrder("g1_S_L3_x", 2);

  // cost 110; at 51000 mark = 102 -> -8: fine. At 39000 mark = 78 -> -32: halt.
  const fine = risk.unrealized(51000);
  assert.ok(Math.abs(fine.pnlQuote - -8) < 1e-9, String(fine.pnlQuote));
  assert.equal(fine.inventoryBase, 0.002);
  assert.equal(fine.approximated, 0);

  const verdict = risk.evaluate({ nowMs: NOW, currentPrice: 39000, lastClosedCandle: null });
  assert.equal(verdict.halts.length, 1);
  assert.ok(verdict.halts[0]!.includes("unrealized loss"));
  store.close();
});

test("bug fix: a PENDING_PAIR (bought, unsold, no SELL order placed yet) counts as unrealized inventory", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  // Bought 0.002 for 110 quote total cost; the paired SELL couldn't place
  // (e.g. would-match repriced out) and is held only as a pending pair —
  // no open order represents this inventory at all.
  store.addPendingPair({
    originClientOrderId: "g1_B_L2_x",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 3,
    generation: 1,
    qty: "0.002",
    costBasisQuote: 110,
    createdAt: NOW,
  });
  const snap = risk.unrealized(51000);
  assert.equal(snap.inventoryBase, 0.002, "previously 0 — this inventory was invisible");
  assert.equal(snap.costQuote, 110);
  assert.ok(Math.abs(snap.pnlQuote - (0.002 * 51000 - 110)) < 1e-9);

  // At a low enough mark this pending-pair loss alone must be able to halt —
  // previously it could never contribute to the Layer-2 unrealized check.
  const verdict = risk.evaluate({ nowMs: NOW, currentPrice: 39000, lastClosedCandle: null });
  assert.equal(verdict.halts.length, 1);
  assert.ok(verdict.halts[0]!.includes("unrealized loss"));
  store.close();
});

test("adopted sell without a known buy falls back to its own price as basis", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  store.adoptOrder({
    clientOrderId: "g1_S_L4_adopted",
    exchangeOrderId: 9,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 4,
    price: "54000.00",
    origQty: "0.001",
    executedQty: "0.00000",
    cummulativeQuoteQty: "0",
    status: "NEW",
    pairClientOrderId: null,
  });
  const snap = risk.unrealized(53000);
  assert.equal(snap.approximated, 1);
  assert.ok(Math.abs(snap.pnlQuote - -1) < 1e-9); // (53000-54000) * 0.001
  store.close();
});

test("range exit: hard halt by default, pause-buys when configured", () => {
  const store = freshStore();
  const outside = { ...CANDLE, close: 60001 };

  const haltRisk = new RiskMonitor(CFG, store);
  const halted = haltRisk.evaluate({ nowMs: NOW, currentPrice: 60001, lastClosedCandle: outside });
  assert.equal(halted.halts.length, 1);
  assert.ok(halted.halts[0]!.includes("outside grid range"));

  const pauseRisk = new RiskMonitor({ ...CFG, pauseBuysOnRangeExit: true }, store);
  const paused = pauseRisk.evaluate({ nowMs: NOW, currentPrice: 60001, lastClosedCandle: outside });
  assert.equal(paused.halts.length, 0);
  assert.equal(paused.pauseBuys.length, 1);
  store.close();
});
