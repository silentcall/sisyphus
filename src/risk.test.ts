import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GridStore } from "./state.js";
import { RiskMonitor, utcMidnight, type RiskConfig } from "./risk.js";
import { evaluateRerangeRules, evaluateRotationRules } from "./autopilot.js";

const CFG: RiskConfig = {
  symbol: "BTCUSDT",
  lowerBound: 50000,
  upperBound: 60000,
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
  pauseBuysOnRangeExit: false,
  useTestnet: true,
  shadowMode: false,
};

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-risk-")), "test.db"));
}

const NOW = Date.UTC(2026, 6, 11, 14, 30, 0);
const CANDLE = { openTime: NOW - 60_000, open: 55000, high: 55100, low: 54900, close: 55000 };

function cycleAt(
  pnl: number,
  closedAt: number,
  symbol = "BTCUSDT",
  environment: "live" | "testnet" | "shadow" | "unknown" = "testnet",
) {
  return {
    symbol,
    environment,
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

test("daily loss is isolated by environment", () => {
  const store = freshStore();
  const liveRisk = new RiskMonitor(
    { ...CFG, maxDailyLossQuote: 10, useTestnet: false, shadowMode: false } as RiskConfig,
    store,
  );
  store.recordCycle(cycleAt(-12, NOW - 60_000, "BTCUSDT", "testnet"));

  assert.deepEqual(
    liveRisk.evaluate({ nowMs: NOW, currentPrice: 55000, lastClosedCandle: CANDLE }).halts,
    [],
    "testnet history must not halt live trading",
  );
  store.close();
});

test("daily loss still halts across a mid-day symbol rotation", () => {
  const store = freshStore();
  const riskAfterRotation = new RiskMonitor(
    { ...CFG, symbol: "ETHUSDT", maxDailyLossQuote: 10, useTestnet: true, shadowMode: false } as RiskConfig,
    store,
  );
  store.recordCycle(cycleAt(-8, NOW - 120_000, "BTCUSDT", "testnet"));
  store.recordCycle(cycleAt(-8, NOW - 60_000, "ETHUSDT", "testnet"));

  const verdict = riskAfterRotation.evaluate({
    nowMs: NOW,
    currentPrice: 55000,
    lastClosedCandle: null,
  });
  assert.equal(verdict.halts.length, 1);
  assert.ok(verdict.halts[0]!.includes("daily realized loss -16.00"));
  store.close();
});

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

test("an open fee gap blocks a definitive daily-loss conclusion", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  store.recordCycle(cycleAt(-20, NOW - 60_000));
  store.recordFeeGap({
    dedupeKey: "risk-gap",
    symbol: "BTCUSDT",
    clientOrderId: "fee-order",
    exchangeOrderId: 1,
    tradeId: null,
    evidenceIdentity: "missing",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
  });

  const verdict = risk.evaluate({ nowMs: NOW, currentPrice: 55000, lastClosedCandle: CANDLE });
  assert.deepEqual(verdict.halts, []);
  assert.match(verdict.pauseBuys.join("; "), /fee integrity/);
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
  store.applyOrderState({
    clientOrderId: "g1_B_L2_x",
    status: "FILLED",
    executedQty: "0.002",
    cummulativeQuoteQty: "109.90",
  });
  store.applyTrade({
    symbol: "BTCUSDT",
    tradeId: 1,
    clientOrderId: "g1_B_L2_x",
    feeAsset: "USDT",
    feeRaw: 0.1,
    feeQuote: 0.1,
    feeBase: 0,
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
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_x",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "55000.00",
    origQty: "0.002",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L2_x",
    status: "FILLED",
    executedQty: "0.002",
    cummulativeQuoteQty: "110",
  });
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

test("an open partially-filled BUY counts as inventory before it has a terminal successor", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  store.recordPendingNew({
    clientOrderId: "manual-open-buy",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 0,
    level: 0,
    price: "50000.00",
    origQty: "0.00020",
  });
  store.ackOrder("manual-open-buy", 100);
  store.applyOrderState({
    clientOrderId: "manual-open-buy",
    status: "PARTIALLY_FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5",
  });
  const snap = risk.unrealized(49000);
  assert.equal(snap.inventoryBase, 0.0001);
  assert.equal(snap.costQuote, 5);
  assert.ok(Math.abs(snap.pnlQuote - -0.1) < 1e-9);
  store.close();
});

function unrepresentedInventory(): { store: GridStore; risk: RiskMonitor } {
  const store = freshStore();
  store.assertLedgerEnvironment("testnet");
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_unrepresented",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "55000.00",
    origQty: "0.002",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L2_unrepresented",
    status: "FILLED",
    executedQty: "0.002",
    cummulativeQuoteQty: "110",
  });
  const risk = new RiskMonitor(CFG, store);
  return { store, risk };
}

test("capital preservation: the unrealized-loss brake values ledger-held base with no resting SELL", () => {
  const { store, risk } = unrepresentedInventory();
  const snap = risk.unrealized(39000);
  assert.equal(snap.inventoryBase, 0.002);
  assert.equal(snap.unrepresentedBase, 0.002);
  assert.ok(
    risk.evaluate({ nowMs: NOW, currentPrice: 39000 }).halts.some((halt) => /unrealized loss/.test(halt)),
  );
  store.close();
});

test("capital preservation: RR5 exitability and rotation's inventory cap see ledger-held base", () => {
  const { store, risk } = unrepresentedInventory();
  const snap = risk.unrealized(39000);
  const rotation = evaluateRotationRules(
    {
      unhealthy: true,
      streakMs: 10_000,
      bestSymbol: "ETHUSDT",
      bestScore: 2,
      incumbentScore: 1,
      lastRotationAtMs: null,
      rotations30d: 0,
      inventoryCostQuote: snap.costQuote,
      haltedNow: false,
      pendingPairCount: 0,
      nowMs: NOW,
    },
    {
      unhealthyPersistHours: 0,
      minScoreImprovement: 1,
      dwellDays: 0,
      maxRotationsPer30d: 10,
      maxRotateInventoryQuote: 5,
    },
  );
  assert.equal(rotation.find((rule) => rule.name === "R5 inventory")?.ok, false);

  const rerange = evaluateRerangeRules(
    {
      outOfRangePct24h: 100,
      trendSlopePctPerHour: 0,
      lastRerangeAtMs: null,
      reranges30d: 0,
      inventoryCostQuote: snap.costQuote,
      inventoryBase: snap.inventoryBase,
      targetUpperBound: 50000,
      unrealizedPnlQuote: snap.pnlQuote,
      haltedNow: false,
      pendingPairCount: 0,
      nowMs: NOW,
    },
    {
      unhealthyOutOfRangePct: 50,
      emaSlopeMaxPct: 1,
      rerangeDwellHours: 0,
      maxRerangesPer30d: 10,
      rerangeMaxUnrealizedPct: 90,
      maxUnrealizedLossQuote: 100,
    },
  );
  assert.equal(rerange.find((rule) => rule.name === "RR5 inventory exitable")?.ok, false);
  store.close();
});

test("explicitly imported inventory supplies basis for a SELL without a known buy", () => {
  const store = freshStore();
  const risk = new RiskMonitor(CFG, store);
  store.recordInventoryAdjustment({
    symbol: "BTCUSDT",
    kind: "MANUAL_INVENTORY",
    qty: "0.001",
    costBasisQuote: 54,
    note: "operator-confirmed imported inventory",
  });
  store.recordPendingNew({
    clientOrderId: "g1_S_L4_adopted",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 4,
    price: "54000.00",
    origQty: "0.001",
    pairClientOrderId: null,
  });
  store.ackOrder("g1_S_L4_adopted", 9);
  const snap = risk.unrealized(53000);
  assert.equal(snap.approximated, 0);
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

test("the daily loss brake counts cycles whose fee could not be valued", () => {
  // A commission paid in an asset with no cached rate marks the cycle unvalued.
  // Reporting excludes those (an unpriced fee is not an honest PnL figure), but
  // excluding them from the BRAKE let a whole session of real losses read as
  // 0.00 and never halt. The recorded pnl understates the loss, so counting it
  // is the conservative direction.
  const store = freshStore();
  const risk = new RiskMonitor({ ...CFG, maxDailyLossQuote: 25 } as RiskConfig, store);
  for (let i = 0; i < 5; i++) {
    store.recordCycle({ ...cycleAt(-8, NOW - (i + 1) * 60_000), unvalued: 1 });
  }

  assert.ok(
    store.realizedSince(utcMidnight(NOW), { environment: "testnet" }).pnlQuote === 0,
    "reporting still excludes unvalued cycles",
  );
  assert.equal(risk.dailyRealizedPnl(NOW), -40, "the brake sees them");
  const verdict = risk.evaluate({ nowMs: NOW, currentPrice: 55000, lastClosedCandle: CANDLE });
  assert.ok(
    verdict.halts.some((h) => /daily realized loss/.test(h)),
    "a -40 day against a 25 limit halts instead of pausing buys",
  );
  store.close();
});
