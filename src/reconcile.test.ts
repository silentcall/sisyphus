import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GridStore } from "./state.js";
import {
  reconcile as reconcileWithOptions,
  formatReconcileReport,
  reconcileDisagreements,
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
const GRID_LEVELS = Array.from({ length: 11 }, (_, level) => `${50000 + level * 1000}.00`);

function reconcile(
  store: GridStore,
  exchange: ExchangeView,
  opts: Omit<ReconcileOptions, "filters" | "environment" | "gridLevels"> & {
    gridLevels?: readonly string[];
  } = {},
) {
  return reconcileWithOptions(store, exchange, {
    tradeBackfillRetryDelaysMs: [],
    ...opts,
    filters: FILTERS,
    gridLevels: opts.gridLevels ?? GRID_LEVELS,
    environment: "testnet",
  });
}

function freshStore(): GridStore {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-reconcile-"));
  const store = new GridStore(join(dir, "test.db"));
  store.assertLedgerEnvironment("testnet");
  return store;
}

function fixtureExchange(orders: ExchangeOrder[]): ExchangeView {
  const byId = new Map(orders.map((o) => [o.clientOrderId, o]));
  const byOrderId = new Map(orders.map((o) => [o.orderId, o]));
  return {
    openOrders: async () => orders.filter((o) => o.status === "NEW" || o.status === "PARTIALLY_FILLED"),
    queryOrder: async (id) => byId.get(id) ?? null,
    tradesForOrder: async (_symbol, orderId) => {
      const order = byOrderId.get(orderId);
      if (!order || !(Number(order.executedQty) > 0)) return [];
      return [
        {
          symbol: order.symbol,
          orderId,
          tradeId: orderId,
          price: order.price,
          qty: order.executedQty,
          quoteQty: order.cummulativeQuoteQty,
          commission: 0,
          commissionAsset: null,
          time: 1234,
        },
      ];
    },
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

function ledgerProtectedLot(store: GridStore, suffix: string): { buyId: string; sellId: string } {
  const buyId = `g1_B_L3_${suffix}`;
  const sellId = `g1_S_L4_${suffix}`;
  store.recordPendingNew({ ...BASE, clientOrderId: buyId, origQty: "0.00020" });
  store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  store.recordPendingNew({
    ...BASE,
    clientOrderId: sellId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  store.ackOrder(sellId, 700);
  store.setPair(buyId, sellId);
  return { buyId, sellId };
}

test("capital preservation: reconcile restores a flattened SELL only when the account still holds the lot", async () => {
  const store = freshStore();
  const { buyId, sellId } = ledgerProtectedLot(store, "flattened_held");
  const canceled = exchangeOrder({
    clientOrderId: sellId,
    orderId: 700,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
  });
  const report = await reconcile(store, {
    ...fixtureExchange([canceled]),
    accountBaseQty: async () => "0.00020",
  });

  assert.equal(report.ok, true, formatReconcileReport(report));
  assert.equal(report.restoredObligations.length, 1);
  const pending = store.pendingPairs("BTCUSDT")[0]!;
  assert.equal(pending.originClientOrderId, buyId);
  assert.equal(pending.sourceClientOrderId, sellId);
  assert.equal(pending.qty, "0.00020");
  assert.ok(
    store.eventsByKind("reconcile", 10).some((event) => /account balance confirmed/.test(event.message)),
  );
  store.close();
});

test("capital preservation: reconcile refuses to invent a SELL after the operator sold the flattened lot", async () => {
  const store = freshStore();
  const { sellId } = ledgerProtectedLot(store, "flattened_sold_manually");
  const canceled = exchangeOrder({
    clientOrderId: sellId,
    orderId: 700,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
  });
  const report = await reconcile(store, {
    ...fixtureExchange([canceled]),
    accountBaseQty: async () => "0",
  });

  assert.equal(report.ok, false);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  assert.match(store.activeQuarantine("BTCUSDT")?.reason ?? "", /inventory discrepancy/);
  assert.match(formatReconcileReport(report), /INVENTORY DISCREPANCY.*account holds only 0/);
  assert.ok(store.eventsByKind("reconcile", 10).some((event) => /INVENTORY DISCREPANCY/.test(event.message)));
  store.close();
});

test("capital preservation: terminal truth converts a write-ahead SELL obligation without double-counting", async () => {
  const store = freshStore();
  const { buyId, sellId } = ledgerProtectedLot(store, "ambiguous_sell_rest");
  store.addPendingPair({
    sourceClientOrderId: buyId,
    originClientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "SELL",
    level: 4,
    generation: 1,
    qty: "0.00020",
    replacementClientOrderId: sellId,
    costBasisQuote: 10.6,
    createdAt: 1,
  });
  const canceled = exchangeOrder({
    clientOrderId: sellId,
    orderId: 700,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
  });
  const report = await reconcile(store, {
    ...fixtureExchange([canceled]),
    accountBaseQty: async () => "0.00020",
  });

  assert.equal(report.ok, true, formatReconcileReport(report));
  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.sourceClientOrderId, sellId);
  assert.equal(pending[0]!.originClientOrderId, buyId);
  assert.equal(store.ledgerInventory("BTCUSDT", "testnet").representedBase, 0.0002);
  store.close();
});

const BASE = {
  symbol: "BTCUSDT",
  side: "BUY" as const,
  generation: 1,
  level: 3,
  price: "53000.00",
  origQty: "0.00016",
};

test("an exchange order matching our scheme with no authorized row fails and is not adopted", async () => {
  const store = freshStore();
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "g1_B_L3_lost1", orderId: 55 })]),
  );
  assert.equal(report.ok, false);
  assert.deepEqual(report.unexplained, ["g1_B_L3_lost1"]);
  assert.equal(store.getOrder("g1_B_L3_lost1"), undefined);
  store.close();
});

test("a non-parsing foreign clientOrderId is equally unexplained and fatal", async () => {
  const store = freshStore();
  const report = await reconcile(
    store,
    fixtureExchange([exchangeOrder({ clientOrderId: "web_manual_trade_1" })]),
  );
  assert.equal(report.ok, false);
  assert.deepEqual(report.unexplained, ["web_manual_trade_1"]);
  assert.equal(store.getOrder("web_manual_trade_1"), undefined);
  store.close();
});

test("a live rotation disposal is authorized and dispatched to its own ledger", async () => {
  const store = freshStore();
  store.recordPendingDisposal({
    clientOrderId: "rotDlive1",
    planId: "rotation-1",
    symbol: "BTCUSDT",
    qty: "0.00016",
    price: "53000",
    now: 1,
  });
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "rotDlive1",
        orderId: 991,
        side: "SELL",
        price: "53000.00000000",
        origQty: "0.00016000",
      }),
    ]),
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.unexplained, []);
  assert.equal(store.getAuthorizedOrder("rotDlive1")?.kind, "disposal");
  assert.equal(store.getDisposal("rotDlive1")?.status, "NEW");
  store.close();
});

test("an authorized grid row with an old-grammar id is managed normally", async () => {
  const store = freshStore();
  store.recordPendingNew({
    ...BASE,
    clientOrderId: "legacy-order-before-grammar",
    price: "53000",
    origQty: "0.00016",
  });
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "legacy-order-before-grammar",
        orderId: 772,
        price: "53000.00000000",
        origQty: "0.00016000",
      }),
    ]),
  );
  assert.equal(report.ok, true);
  assert.equal(store.getOrder("legacy-order-before-grammar")?.exchangeOrderId, 772);
  store.close();
});

test("matching clientOrderId with corrupt exchange scope fails without mutating the row", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "legacy-scope-row" });
  store.ackOrder("legacy-scope-row", 44);
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId: "legacy-scope-row",
        orderId: 45,
        side: "SELL",
        price: "54000.00",
      }),
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.unresolved.some((line) => line.includes("scope mismatch")));
  assert.equal(store.getOrder("legacy-scope-row")?.exchangeOrderId, 44);
  assert.equal(store.getOrder("legacy-scope-row")?.status, "NEW");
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

test("executed BUY with no trades fails without creating a cycle or inventory obligation", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_fee_gap";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 288);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 288,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [],
  });

  assert.equal(report.ok, false);
  assert.equal(store.allCycles().length, 0);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  const gaps = (store as unknown as { feeGaps(): { severity: string; status: string }[] }).feeGaps();
  assert.deepEqual(
    gaps.map((g) => [g.severity, g.status]),
    [["fatal", "OPEN"]],
  );
  const deferred = (
    store as unknown as { deferredConsequences(): { consequenceKind: string }[] }
  ).deferredConsequences();
  assert.deepEqual(
    deferred.map((d) => d.consequenceKind),
    ["BUY_PAIR"],
  );
  store.close();
});

test("REST trade backfill retries with backoff before declaring a fatal gap", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_retry";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 287);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 287,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  let calls = 0;
  const sleeps: number[] = [];
  const report = await reconcile(
    store,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () =>
        ++calls === 1
          ? []
          : [
              {
                symbol: "BTCUSDT",
                orderId: 287,
                tradeId: 928,
                price: "53000.00",
                qty: "0.00016",
                quoteQty: "8.48",
                commission: 0.006,
                commissionAsset: "USDT",
                time: 1234,
              },
            ],
    },
    {
      tradeBackfillRetryDelaysMs: [25, 100],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  );

  assert.equal(report.ok, true);
  assert.deepEqual(sleeps, [25]);
  assert.equal(store.feeGaps().length, 0);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  store.close();
});

test("regression: a non-empty partial myTrades backfill is retried until base and quote totals match", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_partial_backfill";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 1287);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 1287,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  const first = {
    symbol: "BTCUSDT",
    orderId: 1287,
    tradeId: 1928,
    price: "53000.00",
    qty: "0.00008",
    quoteQty: "4.24",
    commission: 0.000001,
    commissionAsset: "BTC",
    time: 1234,
  };
  const second = {
    ...first,
    tradeId: 1929,
    commission: 0.000002,
  };
  let calls = 0;
  const sleeps: number[] = [];
  const result = await reconcile(
    store,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () => (++calls === 1 ? [first] : [first, second]),
    },
    {
      tradeBackfillRetryDelaysMs: [25, 100],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  );

  assert.equal(result.ok, true, formatReconcileReport(result));
  assert.deepEqual(sleeps, [25], "one visible trade is not proof that the backfill is complete");
  assert.equal(store.getOrder(clientOrderId)!.feeBase, 0.000003);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  store.close();
});

test("regression: a persistently partial myTrades page defers the consequence as a fatal fee gap", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_partial_fee_gap";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 2287);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 2287,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  const partial = {
    symbol: "BTCUSDT",
    orderId: 2287,
    tradeId: 2928,
    price: "53000.00",
    // Base happens to match; quote still proves this page is incomplete.
    qty: "0.00016",
    quoteQty: "4.24",
    commission: 0.000001,
    commissionAsset: "BTC",
    time: 1234,
  };

  const result = await reconcile(
    store,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () => [partial],
    },
    { tradeBackfillRetryDelaysMs: [] },
  );

  assert.equal(result.ok, false);
  assert.match(result.feeGaps[0]!, /backfill incomplete/);
  assert.equal(store.fillsForOrder(clientOrderId).length, 0, "partial commissions must not look complete");
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  assert.deepEqual(
    store.deferredConsequences().map((row) => row.consequenceKind),
    ["BUY_PAIR"],
  );
  store.close();
});

test("a persisted fatal gap is resolved with its deferred consequence when REST trades appear", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_restart";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 286);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 286,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  let recovered = false;
  const exchange: ExchangeView = {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () =>
      recovered
        ? [
            {
              symbol: "BTCUSDT",
              orderId: 286,
              tradeId: 927,
              price: "53000.00",
              qty: "0.00016",
              quoteQty: "8.48",
              commission: 0.006,
              commissionAsset: "USDT",
              time: 1234,
            },
          ]
        : [],
  };

  assert.equal((await reconcile(store, exchange)).ok, false);
  recovered = true;
  assert.equal((await reconcile(store, exchange)).ok, true);
  assert.equal(store.feeGaps()[0]!.status, "RESOLVED");
  assert.equal(store.deferredConsequences()[0]!.status, "APPLIED");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  assert.equal(store.getOrder(clientOrderId)!.status, "FILLED");
  store.close();
});

test("commission with no asset identity is fatal and defers the BUY consequence", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_unknown_fee_asset";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 285);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 285,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 285,
        tradeId: 926,
        price: "53000.00",
        qty: "0.00016",
        quoteQty: "8.48",
        commission: 0.000001,
        commissionAsset: null,
        time: 1234,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  assert.equal(store.deferredConsequences().length, 1);
  store.close();
});

test("a fee-gated report is not-ok but names NO disagreement, so a running engine never quarantines on it", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_fee_gate_not_a_disagreement";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 4285);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 4285,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 4285,
        tradeId: 4926,
        price: "53000.00",
        qty: "0.00016",
        quoteQty: "8.48",
        commission: 0.000001,
        commissionAsset: null,
        time: 1234,
      },
    ],
  });
  // Startup still refuses on this: declining to begin is cheap.
  assert.equal(report.ok, false);
  assert.equal(store.deferredConsequences("PENDING").length, 1);
  // A RUNNING engine must not: quarantine cancels every open BUY, and this
  // state is the survivable one that only pauses them. The post-reconnect
  // path and the stale-partial-BUY path both gate on exactly this list.
  assert.deepEqual(reconcileDisagreements(report), []);
  store.close();
});

test("an unexplained exchange order IS a disagreement", async () => {
  const store = freshStore();
  const foreign = exchangeOrder({
    clientOrderId: "someone_elses_order",
    orderId: 5285,
    status: "NEW",
  });
  const report = await reconcile(store, {
    openOrders: async () => [foreign],
    queryOrder: async () => foreign,
    tradesForOrder: async () => [],
  });
  assert.equal(report.ok, false);
  assert.deepEqual(reconcileDisagreements(report), report.unexplained);
  assert.equal(reconcileDisagreements(report).length > 0, true);
  store.close();
});

test("REST backfill resolves a persisted unknown-commission-asset gap", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_unknown_fee_recovered";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 1285);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 1285,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  store.recordFeeGap({
    dedupeKey: "runtime-unknown-asset",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 1285,
    tradeId: 1926,
    evidenceIdentity: "1285:1926",
    kind: "unknown_commission_asset",
    severity: "fatal",
    message: "runtime report omitted commissionAsset",
    rawPayload: "{}",
  });
  const report = await reconcile(
    store,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () => [
        {
          symbol: "BTCUSDT",
          orderId: 1285,
          tradeId: 1926,
          price: "53000.00",
          qty: "0.00016",
          quoteQty: "8.48",
          commission: 0.006,
          commissionAsset: "USDT",
          time: 1234,
        },
      ],
    },
    { tradeBackfillRetryDelaysMs: [] },
  );
  assert.equal(report.ok, true, formatReconcileReport(report));
  assert.equal(store.feeGaps()[0]!.status, "RESOLVED");
  store.close();
});

test("reconciliation ignores open disposal rows belonging to a prior symbol", async () => {
  const store = freshStore();
  store.recordPendingDisposal({
    clientOrderId: "rotD_old_symbol",
    planId: "old-plan",
    symbol: "ETHUSDT",
    qty: "0.01",
    price: "3000.00",
  });
  store.updateDisposal("rotD_old_symbol", "NEW", "0", 2, 99);
  let queried = false;
  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => {
      queried = true;
      throw new Error("adapter is bound to BTCUSDT");
    },
    tradesForOrder: async () => [],
  });
  assert.equal(report.ok, true);
  assert.equal(queried, false);
  store.close();
});

test("third-asset fee without a quote rate is durable but non-fatal and creates an unvalued consequence", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_unvalued";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 289);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 289,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 289,
        tradeId: 929,
        price: "53000.00",
        qty: "0.00016",
        quoteQty: "8.48",
        commission: 0.00001,
        commissionAsset: "BNB",
        time: 1234,
      },
    ],
  });

  assert.equal(report.ok, true);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  assert.equal((store.getOrder(clientOrderId) as unknown as { feeUnvalued: number }).feeUnvalued, 1);
  const gaps = (store as unknown as { feeGaps(): { severity: string }[] }).feeGaps();
  assert.deepEqual(
    gaps.map((g) => g.severity),
    ["unvalued"],
  );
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

test("a recovered BUY is sellable when its next-level SELL clears minNotional", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L0_sell_price_notional";
  store.recordPendingNew({
    ...BASE,
    clientOrderId,
    level: 0,
    price: "49999",
    origQty: "0.00010",
  });
  store.ackOrder(clientOrderId, 190);
  const report = await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId,
        orderId: 190,
        price: "49999.00000000",
        origQty: "0.00010000",
        executedQty: "0.00010000",
        cummulativeQuoteQty: "4.9999",
        status: "FILLED",
      }),
    ]),
    { gridLevels: ["49999", "50000"] },
  );

  assert.equal(report.ok, true);
  const pending = store.pendingPairs("BTCUSDT")[0]!;
  assert.equal(pending.level, 1);
  assert.equal(pending.qty, "0.00010");
  assert.equal(pending.dustQty, "0");
  store.close();
});

test("a recovered BUY at the top level clamps its SELL obligation to the grid", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L10_clamped";
  store.recordPendingNew({
    ...BASE,
    clientOrderId,
    level: 10,
    price: "60000",
    origQty: "0.00010",
  });
  store.ackOrder(clientOrderId, 191);
  await reconcile(
    store,
    fixtureExchange([
      exchangeOrder({
        clientOrderId,
        orderId: 191,
        price: "60000.00000000",
        origQty: "0.00010000",
        executedQty: "0.00010000",
        cummulativeQuoteQty: "6",
        status: "FILLED",
      }),
    ]),
  );

  assert.equal(store.pendingPairs("BTCUSDT")[0]!.level, 10);
  store.close();
});

test("reconciliation atomically records a terminal SELL cycle and its unsold obligation", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_origin", origQty: "0.00020" });
  store.applyOrderState({
    clientOrderId: "g1_B_L3_origin",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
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
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 189,
        tradeId: 992,
        price: "54000.00",
        qty: "0.00010",
        quoteQty: "5.40",
        commission: 0,
        commissionAsset: null,
        time: 1234,
      },
    ],
    accountBaseQty: async () => "0.00010",
  });

  assert.equal(store.allCycles().length, 1);
  const obligations = store.pendingPairs("BTCUSDT");
  assert.equal(obligations.length, 1);
  assert.equal(obligations[0]!.sourceClientOrderId, clientOrderId);
  assert.equal(obligations[0]!.qty, "0.00010");
  store.close();
});

test("fatal SELL fee uncertainty creates a deferral, not a zero-fee cycle", async () => {
  const store = freshStore();
  const clientOrderId = "g1_S_L4_deferred";
  store.recordPendingNew({
    ...BASE,
    clientOrderId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: "g1_B_L3_origin",
  });
  store.ackOrder(clientOrderId, 290);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 290,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.80",
  });

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [],
  });

  assert.equal(report.ok, false);
  assert.equal(store.allCycles().length, 0);
  const deferred = (
    store as unknown as { deferredConsequences(): { consequenceKind: string }[] }
  ).deferredConsequences();
  assert.deepEqual(
    deferred.map((d) => d.consequenceKind),
    ["SELL_CYCLE"],
  );
  store.close();
});

test("third-asset SELL fee creates an unvalued cycle excluded from realized totals", async () => {
  const store = freshStore();
  const clientOrderId = "g1_S_L4_unvalued";
  store.recordPendingNew({
    ...BASE,
    clientOrderId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
  });
  store.ackOrder(clientOrderId, 294);
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 294,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.80",
  });
  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 294,
        tradeId: 934,
        price: "54000.00",
        qty: "0.00020",
        quoteQty: "10.80",
        commission: 0.00001,
        commissionAsset: "BNB",
        time: 1234,
      },
    ],
  });

  assert.equal(report.ok, true);
  assert.equal(store.allCycles().length, 1);
  assert.equal(store.allCycles()[0]!.unvalued, 1);
  assert.deepEqual(store.realizedSince(0), { pnlQuote: 0, cycles: 0 });
  store.close();
});

test("a later reconcile failure prevents an earlier safe terminal consequence from committing", async () => {
  const store = freshStore();
  const filledId = "g1_B_L3_staged";
  const ghostId = "g1_B_L2_ghost";
  store.recordPendingNew({ ...BASE, clientOrderId: filledId });
  store.ackOrder(filledId, 291);
  store.recordPendingNew({ ...BASE, clientOrderId: ghostId, level: 2, price: "52000.00" });
  store.ackOrder(ghostId, 292);
  const filled = exchangeOrder({
    clientOrderId: filledId,
    orderId: 291,
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async (id) => (id === filledId ? filled : null),
    tradesForOrder: async () => [
      {
        symbol: "BTCUSDT",
        orderId: 291,
        tradeId: 930,
        price: "53000.00",
        qty: "0.00016",
        quoteQty: "8.48",
        commission: 0.006,
        commissionAsset: "USDT",
        time: 1234,
      },
    ],
  });

  assert.equal(report.ok, false);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  assert.equal(store.getOrder(filledId)!.status, "NEW");
  assert.equal(store.fillsForOrder(filledId).length, 1, "trade evidence may commit on failure");
  assert.deepEqual(report.synced, [], "the failed report lists no staged order as persisted");
  assert.deepEqual(report.missedFills, [], "the failed report lists no unapplied fill consequence");
  store.close();
});

test("a missing-trades gap is retried after the local executed quantity already advanced", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_eventual";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 395);
  const partial = exchangeOrder({
    clientOrderId,
    orderId: 395,
    status: "PARTIALLY_FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.30",
  });
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 395,
    status: "CANCELED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.30",
  });
  let tradesVisible = false;
  const exchange: ExchangeView = {
    openOrders: async () => (tradesVisible ? [] : [partial]),
    queryOrder: async () => (tradesVisible ? terminal : partial),
    tradesForOrder: async () =>
      tradesVisible
        ? [
            {
              symbol: "BTCUSDT",
              orderId: 395,
              tradeId: 9395,
              price: "53000.00",
              qty: "0.00010",
              quoteQty: "5.30",
              commission: 0.004,
              commissionAsset: "USDT",
              time: 1234,
            },
          ]
        : [],
  };
  const options = { tradeBackfillRetryDelaysMs: [], sleepFn: async () => {} };

  const first = await reconcile(store, exchange, options);
  assert.equal(first.ok, false);
  assert.equal(store.getOrder(clientOrderId)!.executedQty, "0.00010", "exchange state advanced");
  tradesVisible = true;

  const second = await reconcile(store, exchange, options);

  assert.equal(second.ok, true, formatReconcileReport(second));
  assert.equal(store.feeGaps()[0]!.status, "RESOLVED");
  assert.equal(store.fillsForOrder(clientOrderId).length, 1);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1, "the terminal BUY consequence is finally applied");
  assert.equal(store.getOrder(clientOrderId)!.status, "CANCELED");
  store.close();
});

test("reconcile applies a pending deferral whose gap was already resolved", async () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_resolved_orphan";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 396);
  store.applyOrderState({
    clientOrderId,
    status: "PARTIALLY_FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
    exchangeOrderId: 396,
  });
  const terminal = exchangeOrder({
    clientOrderId,
    orderId: 396,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  const gap = store.recordFeeGap({
    dedupeKey: "resolved-orphan-gap",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 396,
    tradeId: null,
    evidenceIdentity: "396:filled",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: JSON.stringify(terminal),
  });
  store.deferConsequence({
    dedupeKey: "resolved-orphan-deferral",
    clientOrderId,
    consequenceKind: "BUY_PAIR",
    terminalState: JSON.stringify({
      clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "10.60",
      exchangeOrderId: 396,
    }),
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
    buyClientOrderId: clientOrderId,
    buyCostSnapshot: JSON.stringify(store.getOrder(clientOrderId)),
    gapKeys: [gap.dedupeKey],
    consequencePayload: "{}",
  });
  store.resolveFeeGap(gap.dedupeKey, JSON.stringify({ alreadyApplied: true }));

  const report = await reconcile(store, {
    openOrders: async () => [],
    queryOrder: async () => terminal,
    tradesForOrder: async () => [],
  });

  assert.equal(report.ok, true, formatReconcileReport(report));
  assert.equal(store.deferredConsequences()[0]!.status, "APPLIED");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  assert.equal(store.getOrder(clientOrderId)!.status, "FILLED");
  store.close();
});

test("acknowledged order the exchange has NO record of -> unresolved, startup refusal", async () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_ghost1" });
  store.ackOrder("g1_B_L3_ghost1", 90);
  const report = await reconcile(store, fixtureExchange([]));
  assert.equal(report.ok, false);
  assert.equal(report.unresolved.length, 1);
  assert.ok(report.unresolved[0]!.includes("no record"));
  assert.ok(formatReconcileReport(report).includes("QUARANTINE/REFUSAL"));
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

test("capital preservation: base the bot never bought does not block protecting base it did", async () => {
  // The account holds this asset for its own reasons — the normal case on a
  // real account. `expected` counts bot-owned base only, so exact equality
  // would fail forever and quarantine on every restart after a halt.
  const store = freshStore();
  const { buyId, sellId } = ledgerProtectedLot(store, "flattened_with_external");
  const canceled = exchangeOrder({
    clientOrderId: sellId,
    orderId: 700,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
  });
  const report = await reconcile(store, {
    ...fixtureExchange([canceled]),
    // 0.00020 owned by the ledger, 1.5 BTC that has nothing to do with the bot.
    accountBaseQty: async () => "1.50020",
  });

  assert.equal(report.ok, true, formatReconcileReport(report));
  assert.equal(report.restoredObligations.length, 1, "the lot we do own is protected");
  assert.equal(store.pendingPairs("BTCUSDT")[0]!.originClientOrderId, buyId);
  assert.equal(report.inventoryDiscrepancies.length, 0, "a surplus is not a discrepancy");
  assert.ok(
    report.notes.some((note) => /more than this ledger accounts for/.test(note)),
    "the surplus is still reported, since on a one-bot key it is the only sign something else moved the asset",
  );
  store.close();
});

test("capital preservation: a shortfall still refuses, and says it is a shortfall", async () => {
  const store = freshStore();
  const { sellId } = ledgerProtectedLot(store, "flattened_short");
  const canceled = exchangeOrder({
    clientOrderId: sellId,
    orderId: 700,
    side: "SELL",
    price: "54000.00",
    origQty: "0.00020",
    status: "CANCELED",
  });
  const report = await reconcile(store, {
    ...fixtureExchange([canceled]),
    accountBaseQty: async () => "0.00005",
  });

  assert.equal(report.ok, false);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0, "no SELL is armed for base we do not hold");
  assert.ok(report.inventoryDiscrepancies.some((d) => /holds only/.test(d)));
  store.close();
});
