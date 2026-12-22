import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runImport, type ImportExchange } from "./import.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { GridStore } from "./state.js";
import type { ExchangeOrder } from "./reconcile.js";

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
const GRID_LEVELS = Array.from({ length: 11 }, (_, level) => `${50000 + level * 1000}.00`);

function freshStore(): GridStore {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-import-")), "test.db"));
  store.assertLedgerEnvironment("testnet");
  return store;
}

function order(over: Partial<ExchangeOrder> & { clientOrderId: string }): ExchangeOrder {
  return {
    orderId: 501,
    symbol: "BTCUSDT",
    side: "BUY",
    price: "50000.00",
    origQty: "0.00016",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.00",
    status: "FILLED",
    ...over,
    clientOrderId: over.clientOrderId,
  };
}

function exchange(orders: ExchangeOrder[], accountBaseQty = "0.00016"): ImportExchange {
  return {
    allOrders: async () => orders,
    tradesForOrder: async (symbol, orderId) => [
      {
        symbol,
        orderId,
        tradeId: 9001,
        price: "50000.00",
        qty: "0.00016",
        quoteQty: "8.00",
        commission: 0,
        commissionAsset: "USDT",
        time: 1234,
      },
    ],
    accountBaseQty: async () => accountBaseQty,
  };
}

test("import adopts only a named BUY, backfills trades, and creates its acquired-base obligation", async () => {
  const store = freshStore();
  store.activateQuarantine("BTCUSDT", "unknown terminal report");
  const named = order({ clientOrderId: "manual-buy-501" });
  const result = await runImport({
    store,
    exchange: exchange([named]),
    symbol: "BTCUSDT",
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
    ids: [named.clientOrderId],
    confirmed: true,
    exclusiveLockHeld: true,
    clearQuarantine: true,
    sellOrigins: new Map(),
  });
  assert.deepEqual(result.imported, [named.clientOrderId]);
  assert.equal(store.getOrder(named.clientOrderId)?.status, "FILLED");
  assert.equal(store.fillsForOrder(named.clientOrderId).length, 1);
  assert.equal(store.pendingPairs("BTCUSDT")[0]?.sourceClientOrderId, named.clientOrderId);
  assert.equal(store.pendingPairs("BTCUSDT")[0]?.level, GRID_LEVELS.length - 1);
  assert.equal(store.representedBaseQty("BTCUSDT", "testnet"), 0.00016);
  assert.equal(store.activeQuarantine("BTCUSDT"), undefined);
  store.close();
});

test("import lists but never adopts an unnamed exchange order", async () => {
  const store = freshStore();
  const unnamed = order({ clientOrderId: "manual-unnamed" });
  const result = await runImport({
    store,
    exchange: exchange([unnamed], "0"),
    symbol: "BTCUSDT",
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
    ids: [],
    confirmed: true,
    exclusiveLockHeld: true,
    clearQuarantine: false,
    sellOrigins: new Map(),
  });
  assert.deepEqual(
    result.unexplained.map((row) => row.clientOrderId),
    ["manual-unnamed"],
  );
  assert.deepEqual(result.imported, []);
  assert.equal(store.getAuthorizedOrder("manual-unnamed"), undefined);
  store.close();
});

test("import refuses a running engine, missing confirmation, and duplicate ids", async () => {
  const named = order({ clientOrderId: "manual-duplicate" });
  for (const [exclusiveLockHeld, confirmed, pattern] of [
    [false, true, /exclusive engine lock/i],
    [true, false, /explicit confirmation/i],
  ] as const) {
    const store = freshStore();
    await assert.rejects(
      runImport({
        store,
        exchange: exchange([named]),
        symbol: "BTCUSDT",
        filters: FILTERS,
        gridLevels: GRID_LEVELS,
        environment: "testnet",
        ids: [named.clientOrderId],
        confirmed,
        exclusiveLockHeld,
        clearQuarantine: false,
        sellOrigins: new Map(),
      }),
      pattern,
    );
    store.close();
  }

  const store = freshStore();
  store.recordPendingNew({
    clientOrderId: named.clientOrderId,
    symbol: named.symbol,
    side: named.side,
    generation: 0,
    level: 0,
    price: named.price,
    origQty: named.origQty,
    pairClientOrderId: null,
  });
  store.ackOrder(named.clientOrderId, named.orderId);
  store.applyOrderState({
    clientOrderId: named.clientOrderId,
    exchangeOrderId: named.orderId,
    executedQty: named.executedQty,
    cummulativeQuoteQty: named.cummulativeQuoteQty,
    status: "FILLED",
  });
  await assert.rejects(
    runImport({
      store,
      exchange: exchange([named]),
      symbol: "BTCUSDT",
      filters: FILTERS,
      gridLevels: GRID_LEVELS,
      environment: "testnet",
      ids: [named.clientOrderId],
      confirmed: true,
      exclusiveLockHeld: true,
      clearQuarantine: false,
      sellOrigins: new Map(),
    }),
    /already exists locally/i,
  );
  store.close();
});

test("imported SELL requires explicit origin and cost basis", async () => {
  const sell = order({
    clientOrderId: "manual-sell",
    side: "SELL",
    status: "NEW",
    executedQty: "0",
    cummulativeQuoteQty: "0",
  });
  const store = freshStore();
  await assert.rejects(
    runImport({
      store,
      exchange: exchange([sell]),
      symbol: "BTCUSDT",
      filters: FILTERS,
      gridLevels: GRID_LEVELS,
      environment: "testnet",
      ids: [sell.clientOrderId],
      confirmed: true,
      exclusiveLockHeld: true,
      clearQuarantine: false,
      sellOrigins: new Map(),
    }),
    /inventory origin and cost basis/i,
  );
  store.close();
});

test("imported resting SELL durably records its manual origin and represents its base", async () => {
  const sell = order({
    clientOrderId: "manual-sell-owned",
    side: "SELL",
    status: "NEW",
    executedQty: "0",
    cummulativeQuoteQty: "0",
  });
  const store = freshStore();
  await runImport({
    store,
    exchange: exchange([sell]),
    symbol: "BTCUSDT",
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
    ids: [sell.clientOrderId],
    confirmed: true,
    exclusiveLockHeld: true,
    clearQuarantine: false,
    sellOrigins: new Map([[sell.clientOrderId, { origin: "pre-existing lot", costBasisQuote: 7.5 }]]),
  });
  assert.equal(store.getImportedSellOrigin(sell.clientOrderId)?.costBasisQuote, 7.5);
  assert.equal(store.representedBaseQty("BTCUSDT", "testnet"), 0.00016);
  store.close();
});

test("an explicit manual dust adjustment reconciles otherwise unreconstructable account base", async () => {
  const store = freshStore();
  const result = await runImport({
    store,
    exchange: exchange([], "0.000003"),
    symbol: "BTCUSDT",
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
    ids: [],
    confirmed: true,
    exclusiveLockHeld: true,
    clearQuarantine: false,
    sellOrigins: new Map(),
    manualAdjustment: {
      kind: "DUST",
      qty: "0.000003",
      costBasisQuote: 0,
      note: "pre-existing balance below lot step",
    },
  });
  assert.equal(result.representedBaseQty, 0.000003);
  assert.equal(store.inventoryAdjustments("BTCUSDT")[0]?.kind, "DUST");
  store.close();
});

test("an imported open partially-filled BUY remains representable and can later fill", async () => {
  const store = freshStore();
  const partial = order({
    clientOrderId: "manual-buy-partial",
    status: "PARTIALLY_FILLED",
    executedQty: "0.00008",
    cummulativeQuoteQty: "4.00",
  });
  await runImport({
    store,
    exchange: exchange([partial], "0.00008"),
    symbol: "BTCUSDT",
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
    ids: [partial.clientOrderId],
    confirmed: true,
    exclusiveLockHeld: true,
    clearQuarantine: false,
    sellOrigins: new Map(),
  });
  assert.equal(store.pendingPairs("BTCUSDT").length, 0, "an open BUY has no terminal successor yet");
  assert.equal(store.representedBaseQty("BTCUSDT", "testnet"), 0.00008);
  assert.equal(
    store.applyOrderStateWithPendingPair(
      {
        clientOrderId: partial.clientOrderId,
        status: "FILLED",
        executedQty: "0.00016",
        cummulativeQuoteQty: "8.00",
        exchangeOrderId: partial.orderId,
      },
      {
        sourceClientOrderId: partial.clientOrderId,
        originClientOrderId: partial.clientOrderId,
        symbol: "BTCUSDT",
        side: "SELL",
        level: 1,
        generation: 0,
        qty: "0.00016",
        costBasisQuote: 8,
        createdAt: 2,
      },
    ),
    true,
  );
  store.close();
});
