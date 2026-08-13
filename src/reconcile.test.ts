import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GridStore } from "./state.js";
import {
  reconcile as reconcileWithOptions,
  formatReconcileReport,
  type ExchangeOrder,
  type ExchangeView,
  type ReconcileOptions,
} from "./reconcile.js";
import { parseSymbolFilters } from "./exchangeFilters.js";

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

function reconcile(
  store: GridStore,
  exchange: ExchangeView,
  opts: Omit<ReconcileOptions, "filters" | "environment"> = {},
) {
  return reconcileWithOptions(store, exchange, { ...opts, filters: FILTERS, environment: "testnet" });
}

function freshStore(): GridStore {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-reconcile-"));
  return new GridStore(join(dir, "test.db"));
}

function fixtureExchange(orders: ExchangeOrder[]): ExchangeView {
  const byId = new Map(orders.map((o) => [o.clientOrderId, o]));
  return {
    openOrders: async () => orders.filter((o) => o.status === "NEW" || o.status === "PARTIALLY_FILLED"),
    queryOrder: async (id) => byId.get(id) ?? null,
    tradesForOrder: async () => [],
  };
}

function exchangeOrder(over: Partial<ExchangeOrder> & { clientOrderId: string }): ExchangeOrder {
  return {
    orderId: 100,
    symbol: "BTCUSDT",
    side: "BUY",
    price: "53000.00",
    origQty: "0.00016",
    executedQty: "0.00000",
    cummulativeQuoteQty: "0",
    status: "NEW",
    ...over,
  };
}

const BASE = {
  symbol: "BTCUSDT",
  side: "BUY" as const,
  generation: 1,
  level: 3,
  price: "53000.00",
  origQty: "0.00016",
};

test("adopts exchange orders matching our scheme that the DB never saw", async () => {
  const store = freshStore();
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "g1_B_L3_lost1", orderId: 55 })]),
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.adopted, ["g1_B_L3_lost1"]);
  const row = store.getOrder("g1_B_L3_lost1");
  assert.ok(row);
  assert.equal(row.status, "NEW");
  assert.equal(row.exchangeOrderId, 55);
  assert.equal(row.level, 3);
  store.close();
});

test("foreign clientOrderIds are ignored, never adopted", async () => {
  const store = freshStore();
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "web_manual_trade_1" })]),
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.ignoredForeign, ["web_manual_trade_1"]);
  assert.equal(store.getOrder("web_manual_trade_1"), undefined);
  store.close();
});

test("PENDING_NEW with no exchange record closes as never-placed", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_crash1" });
  const report = await reconcile(store, fixtureExchange([]));
  assert.equal(report.ok, true);
  assert.deepEqual(report.closedNeverPlaced, ["g1_B_L3_crash1"]);
  assert.equal(store.getOrder("g1_B_L3_crash1")!.status, "REJECTED");
  assert.equal(store.openOrders().length, 0);
  store.close();
});

test("PENDING_NEW that DID reach the exchange is synced, not closed", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_crash2" });
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "g1_B_L3_crash2", orderId: 77 })]),
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.synced, ["g1_B_L3_crash2"]);
  const row = store.getOrder("g1_B_L3_crash2")!;
  assert.equal(row.status, "NEW");
  assert.equal(row.exchangeOrderId, 77);
  store.close();
});

test("fill missed while down is reported for retroactive replace-on-fill", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_fill1" });
  store.ackOrder("g1_B_L3_fill1", 88);
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "g1_B_L3_fill1",
        orderId: 88,
        status: "FILLED",
        executedQty: "0.00016",
        cummulativeQuoteQty: "8.48",
      }),
    ]),
  );
  assert.equal(report.ok, true);
  assert.equal(report.missedFills.length, 1);
  const miss = report.missedFills[0]!;
  assert.equal(miss.clientOrderId, "g1_B_L3_fill1");
  assert.equal(miss.executedQty, "0.00016");
  assert.equal(miss.finalStatus, "FILLED");
  assert.equal(store.getOrder("g1_B_L3_fill1")!.status, "FILLED");
  assert.equal(
    store.pendingPairs("BTCUSDT").filter((p) => p.originClientOrderId === "g1_B_L3_fill1").length,
    1,
    "terminal state and successor obligation must be committed together",
  );
  store.close();
});

test("a missed fill backfills identified trades and their raw fees", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_fee2";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 188);
  const order = exchangeOrder({
    clientOrderId,
    orderId: 188,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => order,
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 188,
        tradeId: 919,
        price: "53000.00",
        qty: "0.00016",
        quoteQty: "8.48",
        commission: 0.00636,
        commissionAsset: "USDT",
        time: 1234,
      },
    ],
  });

  assert.equal(report.ok, true);
  assert.equal(store.getOrder(clientOrderId)!.feeQuote, 0.00636);
  assert.equal(store.fillsForOrder(clientOrderId)[0]!.tradeId, 919);
  store.close();
});

test("cancel-after-partial-fill reports the actually-filled quantity for pairing", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_part1" });
  store.ackOrder("g1_B_L3_part1", 89);
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "g1_B_L3_part1",
        orderId: 89,
        status: "CANCELED",
        executedQty: "0.00008",
        cummulativeQuoteQty: "4.24",
      }),
    ]),
  );
  assert.equal(report.ok, true);
  assert.equal(report.missedFills.length, 1);
  assert.equal(report.missedFills[0]!.executedQty, "0.00008");
  assert.equal(store.allCycles().length, 0, "a BUY partial fill creates a SELL obligation, not a cycle");
  store.close();
});

test("reconciliation atomically records a terminal SELL cycle and its unsold obligation", async () => {
  const store = freshStore();
  const clientOrderId = "g1_S_L4_part2";
  store.recordPendingNew({
    ...BASE,
    clientOrderId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: "g1_B_L3_origin",
  });
  store.ackOrder(clientOrderId, 189);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 189,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.40",
  });

  await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [{
      symbol: "BTCUSDT",
      orderId: 189,
      tradeId: 992,
      price: "54000.00",
      qty: "0.00010",
      quoteQty: "5.40",
      commission: 0,
      commissionAsset: null,
      time: 1234,
    }],
  });

  assert.equal(store.allCycles().length, 1);
  const obligations = store.pendingPairs("BTCUSDT");
  assert.equal(obligations.length, 1);
  assert.equal(obligations[0]!.sourceClientOrderId, clientOrderId);
  assert.equal(obligations[0]!.qty, "0.00010");
  store.close();
});

test("acknowledged order the exchange has NO record of -> unresolved, halt", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_ghost1" });
  store.ackOrder("g1_B_L3_ghost1", 90);
  const report = await reconcile(store, fixtureExchange([]));
  assert.equal(report.ok, false);
  assert.equal(report.unresolved.length, 1);
  assert.ok(report.unresolved[0]!.includes("no record"));
  assert.ok(formatReconcileReport(report).includes("HARD HALT"));
  store.close();
});

test("locally-terminal order shown open on the exchange -> unresolved, halt", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_dead1" });
  store.ackOrder("g1_B_L3_dead1", 91);
  store.closeOrder("g1_B_L3_dead1", "CANCELED");
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "g1_B_L3_dead1", orderId: 91, status: "NEW" })]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.unresolved[0]!.includes("terminal"));
  store.close();
});

test("open-order drift (status/qty) is synced from the exchange", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_drift1" });
  store.ackOrder("g1_B_L3_drift1", 92);
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "g1_B_L3_drift1",
        orderId: 92,
        status: "PARTIALLY_FILLED",
        executedQty: "0.00008",
        cummulativeQuoteQty: "4.24",
      }),
    ]),
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.synced, ["g1_B_L3_drift1"]);
  const row = store.getOrder("g1_B_L3_drift1")!;
  assert.equal(row.status, "PARTIALLY_FILLED");
  assert.equal(row.executedQty, "0.00008");
  store.close();
});

test("unknown status in openOrders is unresolved and never adopted", async () => {
  const store = freshStore();
  const order = exchangeOrder({ clientOrderId: "g1_B_L3_unknown1", status: "PENDING_CANCEL" });
  const exchange: ExchangeView = {
    openOrders: async () => [order],
    queryOrder: async () => null,
    tradesForOrder: async () => [],
  };

  const report = await reconcile(store, exchange);

  assert.equal(report.ok, false);
  assert.equal(report.unresolved.length, 1);
  assert.ok(report.unresolved[0]!.includes("PENDING_CANCEL"));
  assert.deepEqual(report.adopted, []);
  assert.equal(store.getOrder(order.clientOrderId), undefined);
  store.close();
});

test("unknown queryOrder status is unresolved and never written as EXPIRED", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_unknown2";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 93);
  const order = exchangeOrder({ clientOrderId, orderId: 93, status: "PENDING_CANCEL" });
  const exchange: ExchangeView = {
    openOrders: async () => [],
    queryOrder: async () => order,
    tradesForOrder: async () => [],
  };

  const report = await reconcile(store, exchange);

  assert.equal(report.ok, false);
  assert.equal(report.unresolved.length, 1);
  assert.ok(report.unresolved[0]!.includes("PENDING_CANCEL"));
  assert.deepEqual(report.synced, []);
  assert.equal(store.getOrder(clientOrderId)!.status, "NEW");
  store.close();
});
