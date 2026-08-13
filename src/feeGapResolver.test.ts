import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runManualFeeGapResolution } from "./feeGapResolver.js";
import { GridStore } from "./state.js";

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "fee-gap-resolver-")), "test.db"));
}

function seedOrder(store: GridStore, clientOrderId: string): void {
  store.recordPendingNew({
    clientOrderId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId,
    status: "PARTIALLY_FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.30",
    exchangeOrderId: 901,
  });
}

test("manual fee-gap resolution refuses before confirmation while the engine may be running", async () => {
  const store = freshStore();
  seedOrder(store, "g1_B_L3_running");
  store.recordFeeGap({
    dedupeKey: "manual-running",
    symbol: "BTCUSDT",
    clientOrderId: "g1_B_L3_running",
    exchangeOrderId: 901,
    tradeId: null,
    evidenceIdentity: "901:partial",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
  });
  let prompted = false;

  await assert.rejects(runManualFeeGapResolution({
    store,
    engineMayBeRunning: () => true,
    confirm: async () => { prompted = true; return "manual-running"; },
    out: () => {},
  }, { dedupeKey: "manual-running", feeQuote: 0.01, feeBase: 0 }), /engine may be running/i);

  assert.equal(prompted, false);
  assert.equal(store.feeGaps()[0]!.status, "OPEN");
  store.close();
});

test("manual fee-gap resolution requires the exact named-gap confirmation", async () => {
  const store = freshStore();
  seedOrder(store, "g1_B_L3_confirm");
  store.recordFeeGap({
    dedupeKey: "manual-confirm",
    symbol: "BTCUSDT",
    clientOrderId: "g1_B_L3_confirm",
    exchangeOrderId: 901,
    tradeId: null,
    evidenceIdentity: "901:partial",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
  });

  const applied = await runManualFeeGapResolution({
    store,
    engineMayBeRunning: () => false,
    confirm: async () => "wrong-gap",
    out: () => {},
  }, { dedupeKey: "manual-confirm", feeQuote: 0.01, feeBase: 0 });

  assert.equal(applied, false);
  assert.equal(store.feeGaps()[0]!.status, "OPEN");
  store.close();
});

test("manual fee-gap resolution values an unvalued trade and resolves a fatal gap without a deferral", async () => {
  const store = freshStore();
  seedOrder(store, "g1_B_L3_unvalued_manual");
  store.applyTrade({
    symbol: "BTCUSDT",
    tradeId: 902,
    clientOrderId: "g1_B_L3_unvalued_manual",
    feeAsset: "BNB",
    feeRaw: 0.00001,
    feeQuote: 0,
    feeBase: 0,
    feeUnvalued: true,
    now: 2,
  });
  store.recordFeeGap({
    dedupeKey: "manual-unvalued",
    symbol: "BTCUSDT",
    clientOrderId: "g1_B_L3_unvalued_manual",
    exchangeOrderId: 901,
    tradeId: 902,
    evidenceIdentity: "901:902",
    kind: "third_asset_unvalued",
    severity: "unvalued",
    message: "BNB unvalued",
    rawPayload: "{}",
  });

  assert.equal(await runManualFeeGapResolution({
    store,
    engineMayBeRunning: () => false,
    confirm: async () => "manual-unvalued",
    out: () => {},
  }, { dedupeKey: "manual-unvalued", feeQuote: 0.006, feeBase: 0 }), true);
  assert.equal(store.feeGaps()[0]!.status, "RESOLVED");
  assert.equal(store.fillsForOrder("g1_B_L3_unvalued_manual")[0]!.feeQuote, 0.006);
  assert.equal(store.getOrder("g1_B_L3_unvalued_manual")!.feeUnvalued, 0);

  store.recordFeeGap({
    dedupeKey: "manual-fatal",
    symbol: "BTCUSDT",
    clientOrderId: "g1_B_L3_unvalued_manual",
    exchangeOrderId: 901,
    tradeId: null,
    evidenceIdentity: "901:missing",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing fee",
    rawPayload: "{}",
  });
  assert.equal(await runManualFeeGapResolution({
    store,
    engineMayBeRunning: () => false,
    confirm: async () => "manual-fatal",
    out: () => {},
  }, { dedupeKey: "manual-fatal", feeQuote: 0.004, feeBase: 0 }), true);
  assert.equal(store.feeGaps("OPEN").length, 0);
  assert.equal(store.getOrder("g1_B_L3_unvalued_manual")!.feeQuote, 0.01);
  store.close();
});
