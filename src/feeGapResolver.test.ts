import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runManualFeeGapResolution } from "./feeGapResolver.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { GridStore } from "./state.js";

const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  filters: [
    { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "1000000", tickSize: "0.01" },
    { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" },
    { filterType: "NOTIONAL", minNotional: "5" },
  ],
});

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

  await assert.rejects(
    runManualFeeGapResolution(
      {
        store,
        engineMayBeRunning: () => true,
        confirm: async () => {
          prompted = true;
          return "manual-running";
        },
        out: () => {},
      },
      { dedupeKey: "manual-running", feeQuote: 0.01, feeBase: 0 },
    ),
    /engine may be running/i,
  );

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

  const applied = await runManualFeeGapResolution(
    {
      store,
      engineMayBeRunning: () => false,
      confirm: async () => "wrong-gap",
      out: () => {},
    },
    { dedupeKey: "manual-confirm", feeQuote: 0.01, feeBase: 0 },
  );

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

  assert.equal(
    await runManualFeeGapResolution(
      {
        store,
        engineMayBeRunning: () => false,
        confirm: async () => "manual-unvalued",
        out: () => {},
      },
      { dedupeKey: "manual-unvalued", feeQuote: 0.006, feeBase: 0 },
    ),
    true,
  );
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
  assert.equal(
    await runManualFeeGapResolution(
      {
        store,
        engineMayBeRunning: () => false,
        confirm: async () => "manual-fatal",
        out: () => {},
      },
      { dedupeKey: "manual-fatal", feeQuote: 0.004, feeBase: 0 },
    ),
    true,
  );
  assert.equal(store.feeGaps("OPEN").length, 0);
  assert.equal(store.getOrder("g1_B_L3_unvalued_manual")!.feeQuote, 0.01);
  store.close();
});

test("manual deferred SELL resolution uses an imported origin's declared cost basis", async () => {
  const store = freshStore();
  const clientOrderId = "manual-imported-sell-deferred";
  store.recordPendingNew({
    clientOrderId,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 0,
    level: 0,
    price: "54000.00",
    origQty: "0.00020",
  });
  store.ackOrder(clientOrderId, 1901);
  store.applyOrderState({
    clientOrderId,
    status: "PARTIALLY_FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.40",
  });
  store.recordImportedSellOrigin({
    clientOrderId,
    origin: "operator lot A",
    originalQty: "0.00020",
    costBasisQuote: 8,
  });
  const terminalState = {
    clientOrderId,
    status: "FILLED" as const,
    executedQty: "0.00020",
    cummulativeQuoteQty: "11.00",
    exchangeOrderId: 1901,
  };
  const gap = store.recordFeeGap({
    dedupeKey: "manual-imported-sell-gap",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 1901,
    tradeId: null,
    evidenceIdentity: "1901:fee",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing SELL fee",
    rawPayload: "{}",
  });
  store.deferConsequence({
    dedupeKey: "manual-imported-sell-deferred",
    clientOrderId,
    consequenceKind: "SELL_CYCLE",
    terminalState: JSON.stringify(terminalState),
    executedQty: terminalState.executedQty,
    cummulativeQuoteQty: terminalState.cummulativeQuoteQty,
    buyClientOrderId: null,
    buyCostSnapshot: "null",
    gapKeys: [gap.dedupeKey],
    consequencePayload: JSON.stringify({
      order: store.getOrder(clientOrderId),
      filters: FILTERS,
      environment: "testnet",
    }),
  });

  await runManualFeeGapResolution(
    {
      store,
      engineMayBeRunning: () => false,
      confirm: async () => gap.dedupeKey,
      out: () => {},
    },
    { dedupeKey: gap.dedupeKey, feeQuote: 0.01, feeBase: 0 },
  );

  const cycle = store.allCycles()[0]!;
  assert.equal(cycle.buyQuote, 8);
  assert.equal(cycle.buyClientOrderId, "manual:operator lot A");
  store.close();
});

test("manual deferred BUY resolution tests notional at the clamped SELL level", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L0_deferred_sell_price";
  store.recordPendingNew({
    clientOrderId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 0,
    price: "49999",
    origQty: "0.00010",
  });
  store.ackOrder(clientOrderId, 2901);
  const terminalState = {
    clientOrderId,
    status: "FILLED" as const,
    executedQty: "0.00010",
    cummulativeQuoteQty: "4.9999",
    exchangeOrderId: 2901,
  };
  const gap = store.recordFeeGap({
    dedupeKey: "manual-buy-sell-price",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 2901,
    tradeId: null,
    evidenceIdentity: "2901:fee",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing BUY fee",
    rawPayload: "{}",
  });
  store.deferConsequence({
    dedupeKey: "manual-buy-sell-price-deferred",
    clientOrderId,
    consequenceKind: "BUY_PAIR",
    terminalState: JSON.stringify(terminalState),
    executedQty: terminalState.executedQty,
    cummulativeQuoteQty: terminalState.cummulativeQuoteQty,
    buyClientOrderId: clientOrderId,
    buyCostSnapshot: JSON.stringify(store.getOrder(clientOrderId)),
    gapKeys: [gap.dedupeKey],
    consequencePayload: JSON.stringify({
      order: store.getOrder(clientOrderId),
      filters: FILTERS,
      gridLevels: ["49999", "50000"],
      environment: "testnet",
    }),
  });

  await runManualFeeGapResolution(
    {
      store,
      engineMayBeRunning: () => false,
      confirm: async () => gap.dedupeKey,
      out: () => {},
    },
    { dedupeKey: gap.dedupeKey, feeQuote: 0, feeBase: 0 },
  );

  const pending = store.pendingPairs("BTCUSDT")[0]!;
  assert.equal(pending.level, 1);
  assert.equal(pending.qty, "0.00010");
  store.close();
});
