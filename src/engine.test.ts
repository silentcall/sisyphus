import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Engine, OrderRefused, WouldMatchRejection, type OrderGateway, type GateLike } from "./engine.js";
import { buildConfig } from "./config.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { parseClientOrderId } from "./grid.js";
import { GridStore } from "./state.js";
import { RiskMonitor } from "./risk.js";
import type { ExecutionReport } from "./binanceWs.js";
import type { Candle } from "./regime.js";
import { reconcile, type ExchangeOrder, type ExchangeTrade } from "./reconcile.js";
import { ledgerHoldsGrid } from "./index.js";

const CONFIG = buildConfig({ lowerBound: 50000, upperBound: 60000 });
const HOUR = 3_600_000;
const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  filters: [
    {
      filterType: "PRICE_FILTER",
      minPrice: "0.01000000",
      maxPrice: "1000000.00000000",
      tickSize: "0.01000000",
    },
    { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
    { filterType: "NOTIONAL", minNotional: "5.00000000" },
  ],
});

interface PlacedOrder {
  symbol: string;
  side: "BUY" | "SELL";
  price: string;
  qty: string;
  clientOrderId: string;
}

class TestGateway implements OrderGateway {
  placed: PlacedOrder[] = [];
  cancelAllCalls = 0;
  /** Return true to reject a placement as would-immediately-match. */
  rejectWouldMatch: (p: PlacedOrder, attempt: number) => boolean = () => false;
  #attempts = 0;
  #nextId = 1000;
  beforePlace: ((p: PlacedOrder) => Promise<void>) | null = null;
  /** Return an error to make a placement fail with it (null = accept). */
  refuse: (p: PlacedOrder) => Error | null = () => null;
  /** Every placement REST call made, accepted or not. */
  get attempts(): number {
    return this.#attempts;
  }

  async placeLimitMaker(p: PlacedOrder): Promise<{ orderId: number }> {
    this.#attempts++;
    if (this.rejectWouldMatch(p, this.#attempts)) throw new WouldMatchRejection();
    const refused = this.refuse(p);
    if (refused) throw refused;
    await this.beforePlace?.(p);
    this.placed.push(p);
    return { orderId: this.#nextId++ };
  }

  async cancelAllOpen(): Promise<number> {
    this.cancelAllCalls++;
    return 0;
  }

  canceled: string[] = [];
  cancelResult: "canceled" | "gone" = "canceled";
  async cancelOrder(_symbol: string, clientOrderId: string): Promise<"canceled" | "gone"> {
    this.canceled.push(clientOrderId);
    return this.cancelResult;
  }

  queried: string[] = [];
  tradesQueried: number[] = [];
  queryResult: ExchangeOrder | null = null;
  /** Per-order truth, for tests that need more than one order to differ. */
  queryResults = new Map<string, ExchangeOrder>();
  tradesResult: ExchangeTrade[] = [];
  async queryOrder(_symbol: string, clientOrderId: string): Promise<ExchangeOrder | null> {
    this.queried.push(clientOrderId);
    const specific = this.queryResults.get(clientOrderId);
    if (specific) return specific;
    if (this.queryResult?.clientOrderId === clientOrderId) return this.queryResult;
    const placed = this.placed.find((order) => order.clientOrderId === clientOrderId);
    if (!placed) return null;
    return {
      clientOrderId,
      orderId: 1000 + this.placed.indexOf(placed),
      symbol: placed.symbol,
      side: placed.side,
      price: placed.price,
      origQty: placed.qty,
      executedQty: "0",
      cummulativeQuoteQty: "0",
      status: this.canceled.includes(clientOrderId) ? "CANCELED" : "NEW",
    };
  }
  async tradesForOrder(_symbol: string, orderId: number) {
    this.tradesQueried.push(orderId);
    return this.tradesResult;
  }
}

function stubGate(): GateLike & { green: boolean } {
  return {
    green: true,
    onCandleClose() {},
    onBookTicker() {},
    evaluate() {
      return this.green ? { green: true, reasons: [] } : { green: false, reasons: ["test red"] };
    },
  };
}

function build(configOver: Partial<typeof CONFIG> = {}, generation?: number, nowFn: () => number = Date.now) {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  const gate = stubGate();
  const config = { ...CONFIG, ...configOver };
  const events: string[] = [];
  const alerts: string[] = [];
  const risk = new RiskMonitor(config, store);
  const engine = new Engine({
    config,
    filters: FILTERS,
    store,
    gate,
    risk,
    gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    nowFn,
    ...(generation !== undefined ? { generation } : {}),
  });
  return { engine, store, gateway, gate, events, alerts };
}

let nextTradeId = 1;
function report(over: Partial<ExecutionReport> & { clientOrderId: string }): ExecutionReport {
  return {
    symbol: "BTCUSDT",
    orderId: 1,
    side: "BUY",
    executionType: "TRADE",
    status: "FILLED",
    tradeId: nextTradeId++,
    executedQty: "0",
    cummulativeQuoteQty: "0",
    lastExecutedQty: "0",
    lastExecutedPrice: "0",
    commission: 0,
    commissionAsset: null,
    eventTime: Date.now(),
    ...over,
  };
}

test("live fill and reconciliation create identical sell obligations with base commission", async () => {
  const clientOrderId = "g1_B_L3_same1";
  const executedQty = "0.000169";
  const quoteQty = "8.957";
  const commission = 0.000003;
  const buy = {
    symbol: "BTCUSDT",
    side: "BUY" as const,
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: executedQty,
  };

  const live = build();
  live.gateway.rejectWouldMatch = () => true;
  live.store.recordPendingNew({
    ...buy,
    clientOrderId,
  });
  live.store.ackOrder(clientOrderId, 501);
  await live.engine.onExecutionReport(
    report({
      clientOrderId,
      orderId: 501,
      executedQty,
      cummulativeQuoteQty: quoteQty,
      lastExecutedQty: executedQty,
      lastExecutedPrice: "53000.00",
      commission,
      commissionAsset: "BTC",
    }),
  );

  const recovered = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-equivalence-")), "test.db"));
  recovered.assertLedgerEnvironment("testnet");
  recovered.recordPendingNew({ ...buy, clientOrderId });
  recovered.ackOrder(clientOrderId, 501);
  const terminal: ExchangeOrder = {
    clientOrderId,
    orderId: 501,
    symbol: "BTCUSDT",
    side: "BUY",
    price: "53000.00",
    origQty: executedQty,
    executedQty,
    cummulativeQuoteQty: quoteQty,
    status: "FILLED",
  };
  await reconcile(
    recovered,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () => [
        {
          symbol: "BTCUSDT",
          orderId: 501,
          tradeId: 991,
          price: "53000.00",
          qty: executedQty,
          quoteQty,
          commission,
          commissionAsset: "BTC",
          time: 1234,
        },
      ],
    },
    { quoteAsset: "USDT", filters: FILTERS, gridLevels: live.engine.levels, environment: "testnet" },
  );

  const obligation = (store: GridStore) => {
    const pending = store.pendingPairs("BTCUSDT");
    assert.equal(pending.length, 1);
    const row = pending[0]!;
    return {
      originClientOrderId: row.originClientOrderId,
      symbol: row.symbol,
      side: row.side,
      level: row.level,
      generation: row.generation,
      qty: row.qty,
      costBasisQuote: row.costBasisQuote,
    };
  };
  assert.deepEqual(obligation(recovered), obligation(live.store));

  live.store.close();
  recovered.close();
});

const CANDLE_IN_RANGE: Candle = { openTime: 0, open: 55000, high: 55100, low: 54900, close: 55000 };

test("a stale partially-filled BUY cancels its remainder and arms one protective SELL", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId: 501,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      lastExecutedQty: "0.00010",
      lastExecutedPrice: "55000.00",
      commission: 0,
    }),
  );
  now += 2 * HOUR;
  gateway.queryResult = {
    clientOrderId: buy.clientOrderId,
    orderId: 501,
    symbol: "BTCUSDT",
    side: "BUY",
    price: buy.price,
    origQty: buy.qty,
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.50",
    status: "CANCELED",
  };

  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.deepEqual(gateway.canceled, [buy.clientOrderId]);
  assert.equal(store.getOrder(buy.clientOrderId)?.status, "CANCELED");
  const sells = gateway.placed.filter((p) => p.side === "SELL" && p.clientOrderId !== buy.clientOrderId);
  assert.equal(sells.length, 1);
  assert.equal(sells[0]?.qty, "0.00010");
  assert.equal(store.getOrder(buy.clientOrderId)?.pairClientOrderId, sells[0]?.clientOrderId);
  store.close();
});

test("a young partially-filled BUY keeps resting", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId: 502,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      lastExecutedQty: "0.00010",
      lastExecutedPrice: "55000.00",
      commission: 0,
    }),
  );
  now += 5 * 60_000;

  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.ok(!gateway.canceled.includes(buy.clientOrderId));
  assert.equal(store.getOrder(buy.clientOrderId)?.status, "PARTIALLY_FILLED");
  assert.equal(gateway.placed.filter((p) => p.side === "SELL").length, 0);
  store.close();
});

test("a stale partial-BUY cancel racing the final fill creates no double obligation", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId: 503,
      tradeId: 9001,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      lastExecutedQty: "0.00010",
      lastExecutedPrice: "55000.00",
      commission: 0,
    }),
  );
  now += 2 * HOUR;
  gateway.cancelResult = "gone";
  gateway.queryResult = {
    clientOrderId: buy.clientOrderId,
    orderId: 503,
    symbol: "BTCUSDT",
    side: "BUY",
    price: buy.price,
    origQty: buy.qty,
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
    status: "FILLED",
  };
  gateway.tradesResult = [
    {
      symbol: "BTCUSDT",
      orderId: 503,
      tradeId: 9001,
      price: "55000.00",
      qty: "0.00010",
      quoteQty: "5.50",
      commission: 0,
      commissionAsset: null,
      time: now - HOUR,
    },
    {
      symbol: "BTCUSDT",
      orderId: 503,
      tradeId: 9002,
      price: "55000.00",
      qty: "0.00008",
      quoteQty: "4.40",
      commission: 0,
      commissionAsset: null,
      time: now,
    },
  ];

  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.deepEqual(gateway.canceled, [buy.clientOrderId], "the stale remainder cancel must be attempted");
  const terminalReport = report({
    clientOrderId: buy.clientOrderId,
    orderId: 503,
    tradeId: 9002,
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
    lastExecutedQty: "0.00008",
    lastExecutedPrice: "55000.00",
    commission: 0,
  });
  await engine.onExecutionReport(terminalReport);

  const sells = gateway.placed.filter((p) => p.side === "SELL");
  assert.equal(sells.length, 1, "the reconciliation and later execution report share one obligation");
  assert.equal(sells[0]?.qty, "0.00018");
  assert.equal(store.pendingPairs("BTCUSDT").filter((p) => Number(p.qty) > 0).length, 0);
  assert.equal(engine.halted, false);
  store.close();
});

test("the stale partial-BUY safety net does not cancel while quarantined", async () => {
  const now = 10 * HOUR;
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  store.assertLedgerEnvironment("testnet");
  store.recordPendingNew({
    clientOrderId: "g1_B_L5_quarantine",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 5,
    price: "55000.00",
    origQty: "0.00018",
    now: now - 3 * HOUR,
  });
  store.ackOrder("g1_B_L5_quarantine", 504, now - 3 * HOUR);
  store.applyOrderState({
    clientOrderId: "g1_B_L5_quarantine",
    status: "PARTIALLY_FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.50",
    exchangeOrderId: 504,
    now: now - 2 * HOUR,
  });
  store.activateQuarantine("BTCUSDT", "test quarantine", undefined, now - HOUR);
  const gateway = new TestGateway();
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: () => {},
    nowFn: () => now,
  });

  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.equal(engine.quarantined, true);
  assert.deepEqual(gateway.canceled, []);
  assert.equal(store.getOrder("g1_B_L5_quarantine")?.status, "PARTIALLY_FILLED");
  store.close();
});

test("several stale partial BUYs settle through ONE reconcile, not one per candidate", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buys = gateway.placed.filter((p) => p.side === "BUY");
  assert.ok(buys.length >= 4, "need several open BUYs for the fan-out to be visible");
  const stale = buys.slice(0, 2);
  const bystanders = buys.slice(2).map((p) => p.clientOrderId);

  let orderId = 700;
  for (const buy of stale) {
    orderId++;
    await engine.onExecutionReport(
      report({
        clientOrderId: buy.clientOrderId,
        orderId,
        status: "PARTIALLY_FILLED",
        executedQty: "0.00010",
        cummulativeQuoteQty: "5.50",
        lastExecutedQty: "0.00010",
        lastExecutedPrice: buy.price,
        commission: 0,
      }),
    );
    // Exchange truth for the cancel: terminal, with the partial fill intact.
    gateway.queryResults.set(buy.clientOrderId, {
      clientOrderId: buy.clientOrderId,
      orderId,
      symbol: "BTCUSDT",
      side: "BUY",
      price: buy.price,
      origQty: buy.qty,
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      status: "CANCELED",
    });
  }
  now += 2 * HOUR;
  gateway.queried.length = 0;

  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.equal(engine.quarantined, false);
  for (const buy of stale) {
    assert.ok(gateway.canceled.includes(buy.clientOrderId));
    assert.equal(store.getOrder(buy.clientOrderId)?.status, "CANCELED");
    assert.ok(store.getOrder(buy.clientOrderId)?.pairClientOrderId, "protective SELL still armed");
  }

  // The point of the fix: a second stale candidate must not re-drive the whole
  // open ledger through reconcile. Every order is asked about exactly once.
  const counts = new Map<string, number>();
  for (const id of gateway.queried) counts.set(id, (counts.get(id) ?? 0) + 1);
  const repeated = [...counts].filter(([, n]) => n > 1);
  assert.deepEqual(repeated, [], `queried more than once: ${JSON.stringify(repeated)}`);
  for (const id of bystanders) {
    assert.ok((counts.get(id) ?? 0) <= 1, `${id} was point-queried once per candidate`);
  }
  store.close();
});

test("bug fix: a stale partial BUY deferred behind a fee gap is retried on the throttle, not every candle", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.side === "BUY")!;
  const orderId = 910;

  // A commission with no asset identity is a FATAL fee gap: the terminal
  // consequence is deferred, so the ledger row stays PARTIALLY_FILLED with an
  // unchanged updatedAt even after the exchange says CANCELED.
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      lastExecutedQty: "0.00010",
      lastExecutedPrice: buy.price,
      commission: 0.000002,
      commissionAsset: null,
    }),
  );
  gateway.queryResults.set(buy.clientOrderId, {
    clientOrderId: buy.clientOrderId,
    orderId,
    symbol: "BTCUSDT",
    side: "BUY",
    price: buy.price,
    origQty: buy.qty,
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.50",
    status: "CANCELED",
  });

  const attempts = (): number => gateway.canceled.filter((id) => id === buy.clientOrderId).length;
  now += 2 * HOUR;
  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(attempts(), 1, "the stale remainder is cancelled once");
  assert.equal(
    store.getOrder(buy.clientOrderId)?.status,
    "PARTIALLY_FILLED",
    "settlement is deferred behind the fee gap",
  );

  // The bug: the throttle was cleared because the EXCHANGE status was
  // terminal, so the still-PARTIALLY_FILLED row requalified immediately and
  // bought another cancel, query and full reconcile every single candle.
  now += 60_000;
  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(attempts(), 1, "a minute later it is still throttled");

  // The throttle is a delay, not a latch: past the retry window it tries again.
  now += 6 * 60_000;
  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(attempts(), 2, "past PARTIAL_BUY_CANCEL_RETRY_MS the retry resumes");
  store.close();
});

test("quarantine latching mid-cleanup still settles the BUY already canceled", async () => {
  let now = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => now);
  await engine.start(55499, 55501);
  const buys = gateway.placed.filter((p) => p.side === "BUY");
  const [first, second] = [buys[0]!, buys[1]!];

  let orderId = 800;
  for (const buy of [first, second]) {
    orderId++;
    await engine.onExecutionReport(
      report({
        clientOrderId: buy.clientOrderId,
        orderId,
        status: "PARTIALLY_FILLED",
        executedQty: "0.00010",
        cummulativeQuoteQty: "5.50",
        lastExecutedQty: "0.00010",
        lastExecutedPrice: buy.price,
        commission: 0,
      }),
    );
    gateway.queryResults.set(buy.clientOrderId, {
      clientOrderId: buy.clientOrderId,
      orderId,
      symbol: "BTCUSDT",
      side: "BUY",
      price: buy.price,
      origQty: buy.qty,
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      status: "CANCELED",
    });
  }
  now += 2 * HOUR;

  // Quarantine latches synchronously the moment the FIRST cancel returns —
  // after that order is gone from the exchange but before the ledger knows.
  const realCancel = gateway.cancelOrder.bind(gateway);
  let quarantineSettled: Promise<void> = Promise.resolve();
  gateway.cancelOrder = async (symbol: string, clientOrderId: string) => {
    const outcome = await realCancel(symbol, clientOrderId);
    if (clientOrderId === first.clientOrderId) {
      quarantineSettled = engine.quarantineNow("test: latched mid-cleanup");
    }
    return outcome;
  };

  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.equal(engine.quarantined, true);
  assert.deepEqual(gateway.canceled, [first.clientOrderId], "the second candidate is not touched");
  assert.equal(
    store.getOrder(first.clientOrderId)?.status,
    "CANCELED",
    "the canceled order must not be left PARTIALLY_FILLED in the ledger",
  );
  await quarantineSettled; // its own settlement pass must finish before the DB closes
  store.close();
});

test("market callbacks cannot arm the grid before engine.start", async () => {
  const { engine, store, gateway } = build();

  await engine.onBookTicker(55499, 55501);
  await engine.onCandleClose(CANDLE_IN_RANGE);

  assert.equal(gateway.placed.length, 0);
  assert.equal(store.openOrders().length, 0);
  store.close();
});

test("rotation stop latches new work and drains an in-flight placement before resolving", async () => {
  const { engine, store, gateway } = build();
  const place = gateway.placeLimitMaker.bind(gateway);
  let placementStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    placementStarted = resolve;
  });
  let releasePlacement!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releasePlacement = resolve;
  });
  let first = true;
  gateway.placeLimitMaker = async (order) => {
    if (first) {
      first = false;
      placementStarted();
      await blocked;
    }
    return place(order);
  };

  const startup = engine.start(55499, 55501);
  await started;
  let drained = false;
  const drain = engine.stopForRotation().then(() => {
    drained = true;
  });
  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(drained, false, "handoff must wait for the placement already in flight");

  releasePlacement();
  await startup;
  await drain;
  const placedAfterDrain = gateway.placed.length;
  await engine.onBookTicker(54499, 54501);
  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(gateway.placed.length, placedAfterDrain, "callbacks after the latch cannot place orders");
  store.close();
});

test("cold start: buys at every level strictly below bid, no sells, all acked", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);

  assert.equal(gateway.placed.length, 6); // 50000..55000
  assert.ok(gateway.placed.every((p) => p.side === "BUY"));
  const levels = gateway.placed.map((p) => parseClientOrderId(p.clientOrderId)!.level).sort((a, b) => a - b);
  assert.deepEqual(levels, [0, 1, 2, 3, 4, 5]);

  const open = store.openOrders();
  assert.equal(open.length, 6);
  assert.ok(open.every((o) => o.status === "NEW" && o.exchangeOrderId !== null));
  store.close();
});

test("generation bump: stale BUYs canceled and re-placed at current sizing, stale SELLs kept", async () => {
  const { engine, store, gateway, events } = build({}, 2);
  // Generation-1 leftovers resting from before the config change.
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_old1",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "52000.00",
    origQty: "0.00019",
  });
  store.ackOrder("g1_B_L2_old1", 11);
  store.recordPendingNew({
    clientOrderId: "g1_S_L6_old2",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 6,
    price: "56000.00",
    origQty: "0.00019",
  });
  store.ackOrder("g1_S_L6_old2", 12);

  await engine.start(55499, 55501);

  assert.deepEqual(gateway.canceled, ["g1_B_L2_old1"], "exactly the stale BUY is canceled, never the SELL");
  const open = store.openOrders();
  assert.ok(
    open.some((o) => o.clientOrderId === "g1_S_L6_old2"),
    "the stale SELL keeps guarding its inventory",
  );
  assert.ok(!open.some((o) => o.clientOrderId === "g1_B_L2_old1"), "the stale BUY row is closed");
  const l2 = gateway.placed.find((p) => parseClientOrderId(p.clientOrderId)!.level === 2);
  assert.ok(
    l2 !== undefined && l2.clientOrderId.startsWith("g2_"),
    "L2 is re-placed under the current generation",
  );
  assert.ok(
    events.some((e) => e.includes("re-placing at current sizing")),
    events.join("|"),
  );
  store.close();
});

test("a stale SELL blocks by the price it rests at, not by its old level index", async () => {
  // A re-range renumbers the grid. This SELL was L1 of the OLD, higher grid
  // and rests at 62000 — above the new [50000, 60000] range entirely, which is
  // exactly what a drifted-down re-range leaves behind. In the new grid index
  // 1 means 51000, a price it has nothing to do with. Before the fix it
  // occupied index 1 and, via armGrid's level+1 SELL check, index 0 as well:
  // two levels killed by an order resting 11000 above them.
  const { engine, store, gateway } = build({}, 2);
  store.recordPendingNew({
    clientOrderId: "g1_S_L1_stale",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 1,
    price: "62000.00",
    origQty: "0.00019",
  });
  store.ackOrder("g1_S_L1_stale", 21);

  await engine.start(55499, 55501);

  const levels = gateway.placed.map((p) => parseClientOrderId(p.clientOrderId)!.level).sort((a, b) => a - b);
  assert.deepEqual(levels, [0, 1, 2, 3, 4, 5], "every level below the bid is still armed");
  assert.ok(
    store.openOrders().some((o) => o.clientOrderId === "g1_S_L1_stale"),
    "and the stale SELL keeps guarding its inventory",
  );
  store.close();
});

test("a stale SELL still reserves the level it actually sits on", async () => {
  // The other half of the rule: price-based occupancy must keep the original
  // protection. This SELL's old index (9) is meaningless, but its price 53000
  // IS new level 3, so level 3 stays occupied and level 2 is skipped by the
  // adjacent-SELL check — exactly as if it were a current-generation order.
  const { engine, store, gateway } = build({}, 2);
  store.recordPendingNew({
    clientOrderId: "g1_S_L9_stale",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 9,
    price: "53000.00",
    origQty: "0.00019",
  });
  store.ackOrder("g1_S_L9_stale", 22);

  await engine.start(55499, 55501);

  const levels = gateway.placed.map((p) => parseClientOrderId(p.clientOrderId)!.level).sort((a, b) => a - b);
  assert.deepEqual(levels, [0, 1, 4, 5], "L3 is taken by the stale SELL and L2 sits directly under it");
  store.close();
});

test("a partially filled stale SELL never re-places its remainder at an unrelated price", async () => {
  // The remainder of a partial fill is inventory that already cost what it
  // cost. This SELL is from the old, higher grid and rested at 62000; its
  // recorded level 1 means 51000 in the current grid. Re-placing the remainder
  // "at L1" would offer inventory bought around 62000 for sale at 51000.
  const { engine, store, gateway, events } = build({}, 2);
  store.recordPendingNew({
    clientOrderId: "g1_S_L1_stale",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 1,
    price: "62000.00",
    origQty: "0.00020",
  });
  store.ackOrder("g1_S_L1_stale", 31);
  await engine.start(55499, 55501);
  gateway.placed.length = 0;

  // Half fills, then the rest is canceled — the classic partial.
  await engine.onExecutionReport(
    report({
      clientOrderId: "g1_S_L1_stale",
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "6.20",
    }),
  );

  assert.deepEqual(
    gateway.placed.filter((p) => p.side === "SELL"),
    [],
    "no SELL is posted at a level unrelated to where the lot rested",
  );
  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1, "the remainder is held, not dropped from risk and capital");
  assert.equal(pending[0]!.qty, "0.00010");
  assert.ok(
    events.some((e) => e.includes("no level of the current grid covers its cost")),
    events.join("|"),
  );
  store.close();
});

test("a terminal partial SELL durably records an unplaceable remainder as dust", async () => {
  const { engine, store } = build();
  store.recordPendingNew({
    clientOrderId: "g1_S_L3_dust1",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.ackOrder("g1_S_L3_dust1", 32);

  await engine.onExecutionReport(
    report({
      clientOrderId: "g1_S_L3_dust1",
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00015",
      cummulativeQuoteQty: "7.95",
    }),
  );

  const obligations = store.pendingPairs("BTCUSDT");
  assert.equal(obligations.length, 1);
  assert.equal(obligations[0]!.qty, "0");
  assert.equal(obligations[0]!.dustQty, "0.00005");
  store.close();
});

test("generation bump: a stale BUY already gone on the exchange is left for reconcile", async () => {
  const { engine, store, gateway, events } = build({}, 2);
  gateway.cancelResult = "gone"; // filled or canceled out from under us
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_old1",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "52000.00",
    origQty: "0.00019",
  });
  store.ackOrder("g1_B_L2_old1", 11);

  await engine.start(55499, 55501);

  const row = store.openOrders().find((o) => o.clientOrderId === "g1_B_L2_old1");
  assert.ok(row !== undefined, "the row must NOT be closed on a guess — reconcile settles it");
  assert.ok(
    events.some((e) => e.includes("leaving the row to reconcile")),
    events.join("|"),
  );
  // The level stays occupied by the unsettled row, so no double placement.
  assert.ok(
    !gateway.placed.some((p) => parseClientOrderId(p.clientOrderId)!.level === 2 && p.side === "BUY"),
  );
  store.close();
});

test("BUY fill -> paired SELL one level up, sized for base-asset fees", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedQty: "0.00018",
      lastExecutedPrice: "55000.00",
      commission: 0.00000018,
      commissionAsset: "BTC", // fee taken in base
    }),
  );

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "56000.00");
  assert.equal(sell.qty, "0.00017", "sell qty must exclude base-asset commission, floored to step");

  const buyRow = store.getOrder(buy.clientOrderId)!;
  const sellRow = store.getOrder(sell.clientOrderId)!;
  assert.equal(buyRow.pairClientOrderId, sell.clientOrderId);
  assert.equal(sellRow.pairClientOrderId, buy.clientOrderId);
  store.close();
});

test("BUY fill tests minNotional at the SELL level rather than the fill price", async () => {
  const { engine, store, gateway } = build({ lowerBound: 49999, upperBound: 50009 });
  await engine.start(49999.4, 49999.6);
  const buy = gateway.placed.find((p) => p.price === "49999.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "4.9999",
      lastExecutedPrice: "49999.00",
    }),
  );

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "50000.00");
  assert.equal(sell.qty, "0.00010");
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  store.close();
});

test("SELL fill -> cycle with PnL from actual quote amounts and fees, then re-arm", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
      commission: 0.0074,
      commissionAsset: "USDT",
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  const placedBefore = gateway.placed.length;

  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "FILLED",
      executedQty: sell.qty,
      cummulativeQuoteQty: "10.08",
      lastExecutedPrice: "56000.00",
      commission: 0.0076,
      commissionAsset: "USDT",
    }),
  );

  const { pnlQuote, cycles } = store.realizedSince(0);
  assert.equal(cycles, 1);
  assert.ok(Math.abs(pnlQuote - (10.08 - 9.9 - 0.015)) < 1e-9, `pnl was ${pnlQuote}`);

  // Re-arm: L5 freed by the completed cycle gets a fresh BUY.
  assert.equal(gateway.placed.length, placedBefore + 1);
  const rearm = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(rearm.side, "BUY");
  assert.equal(rearm.price, "55000.00");
  store.close();
});

test("BNB commission uses the cached quote rate without a fill-path network call", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  const gate = stubGate();
  let rateLookups = 0;
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate,
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: () => {},
    feeRates: {
      rateFor(asset) {
        rateLookups++;
        return asset === "BNB" ? 600 : undefined;
      },
    },
  });
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedQty: "0.00018",
      lastExecutedPrice: "55000.00",
      commission: 0.000012,
      commissionAsset: "BNB",
    }),
  );

  assert.equal(rateLookups, 1);
  assert.equal(store.getOrder(buy.clientOrderId)!.feeQuote, 0.0072);
  assert.equal(store.fillsForOrder(buy.clientOrderId)[0]!.feeRaw, 0.000012);
  assert.equal(store.fillsForOrder(buy.clientOrderId)[0]!.feeAsset, "BNB");
  store.close();
});

test("TRADE without a valid id durably pauses BUYs and defers its terminal consequence", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      tradeId: -1,
      status: "FILLED",
      executedQty: buy.qty,
      cummulativeQuoteQty: "9.90",
      lastExecutedQty: buy.qty,
      lastExecutedPrice: "55000.00",
      commission: 0.0074,
      commissionAsset: "USDT",
    }),
  );

  assert.match(engine.buysPaused ?? "", /fee integrity/i);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  assert.equal(store.getOrder(buy.clientOrderId)!.status, "NEW");
  assert.equal((store as unknown as { feeGaps(): unknown[] }).feeGaps().length, 1);
  assert.equal((store as unknown as { deferredConsequences(): unknown[] }).deferredConsequences().length, 1);
  assert.ok(alerts.some((a) => /fee integrity/i.test(a)));
  store.close();
});

test("price recovery clears only the range pause, never the fee-integrity pause", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      tradeId: -1,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.50",
      lastExecutedQty: "0.00010",
      lastExecutedPrice: "55000.00",
      commission: 0.005,
      commissionAsset: "USDT",
    }),
  );

  await engine.onCandleClose({
    openTime: 1,
    open: 61000,
    high: 61000,
    low: 61000,
    close: 61000,
  });
  await engine.onCandleClose({
    openTime: 3,
    open: 55000,
    high: 55000,
    low: 55000,
    close: 55000,
  });

  assert.match(engine.buysPaused ?? "", /fee integrity/i);
  assert.doesNotMatch(engine.buysPaused ?? "", /outside grid range/i);
  store.close();
});

test("bug fix: a canceled PARTIALLY-filled SELL prorates the cycle and re-places the unsold remainder", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "11.00",
      lastExecutedPrice: "55000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.qty, "0.00020");
  const placedBefore = gateway.placed.length;

  // Exactly half (0.00010 of 0.00020) fills before the exchange cancels the rest.
  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.60",
      lastExecutedPrice: "56000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );

  // Cycle recorded ONLY for the executed slice, cost prorated — NOT the full
  // buy cost against a fraction of the proceeds (the bug: would show a
  // fabricated large loss and silently drop the rest of the inventory).
  const { pnlQuote, cycles } = store.realizedSince(0);
  assert.equal(cycles, 1);
  const expectedCost = 11.0 * (0.0001 / 0.0002); // proportional buy cost for the executed qty
  assert.ok(
    Math.abs(pnlQuote - (5.6 - expectedCost)) < 1e-9,
    `pnl was ${pnlQuote}, expected ~${5.6 - expectedCost}`,
  );

  // The unsold 0.00010 remainder must be re-placed, not stranded.
  assert.equal(gateway.placed.length, placedBefore + 1, "remainder re-placed as a new SELL");
  const remainder = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(remainder.side, "SELL");
  assert.equal(remainder.price, "56000.00");
  assert.equal(remainder.qty, "0.00010");
  assert.ok(
    events.some((e) => e.includes("re-placing remainder 0.00010")),
    events.join("|"),
  );

  // No premature re-arm: the lot isn't fully closed yet.
  assert.ok(!gateway.placed.some((p) => p.side === "BUY" && p.price === "55000.00" && p !== buy));

  // The remainder is tracked (open order now) so risk/capital see it correctly.
  const openSell = store.openOrders().find((o) => o.side === "SELL");
  assert.ok(openSell !== undefined);
  assert.equal(openSell.origQty, "0.00010");
  store.close();
});

test("a rejected partial-SELL remainder survives the next book tick", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "11.00",
      lastExecutedPrice: "55000.00",
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  gateway.rejectWouldMatch = (placed) => placed.side === "SELL";

  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.60",
      lastExecutedPrice: "56000.00",
    }),
  );
  assert.equal(store.pendingPairs("BTCUSDT").length, 1, "the rejected replacement is durable");

  await engine.onBookTicker(55499, 55501);

  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1, "a book tick must not mistake a SELL remainder for a BUY-pair replay");
  assert.equal(pending[0]!.sourceClientOrderId, sell.clientOrderId);
  assert.equal(pending[0]!.originClientOrderId, buy.clientOrderId);
  assert.equal(pending[0]!.qty, "0.00010");
  store.close();
});

test("a reconcile-created partial-SELL remainder survives engine retry ticks", async () => {
  const { engine, store, gateway } = build();
  const buyId = "g1_B_L5_reconcile_origin";
  const sellId = "g1_S_L6_reconcile_partial";
  store.recordPendingNew({
    clientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 5,
    price: "55000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "11.00",
  });
  store.recordPendingNew({
    clientOrderId: sellId,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 6,
    price: "56000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  store.ackOrder(sellId, 808);
  store.setPair(buyId, sellId);
  const terminal: ExchangeOrder = {
    clientOrderId: sellId,
    orderId: 808,
    symbol: "BTCUSDT",
    side: "SELL",
    price: "56000.00",
    origQty: "0.00020",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.60",
    status: "CANCELED",
  };
  const reconciled = await reconcile(
    store,
    {
      openOrders: async () => [],
      queryOrder: async () => terminal,
      tradesForOrder: async () => [
        {
          symbol: "BTCUSDT",
          orderId: 808,
          tradeId: 8808,
          price: "56000.00",
          qty: "0.00010",
          quoteQty: "5.60",
          commission: 0,
          commissionAsset: null,
          time: 1,
        },
      ],
      accountBaseQty: async () => "0.00010",
    },
    { filters: FILTERS, gridLevels: engine.levels, environment: "testnet" },
  );
  assert.equal(reconciled.ok, true);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  gateway.rejectWouldMatch = (placed) => placed.side === "SELL";

  await engine.start(55499, 55501);
  await engine.onBookTicker(55499, 55501);

  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.sourceClientOrderId, sellId);
  assert.equal(pending[0]!.originClientOrderId, buyId);
  store.close();
});

test("a cross-generation partial SELL re-places at its filled price level", async () => {
  const { engine, store, gateway } = build({}, 2);
  store.recordPendingNew({
    clientOrderId: "g1_B_L0_cost",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 0,
    price: "52000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L0_cost",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.40",
  });
  store.recordPendingNew({
    clientOrderId: "g1_S_L1_cross",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 1,
    price: "53000.00",
    origQty: "0.00020",
    pairClientOrderId: "g1_B_L0_cost",
  });
  store.ackOrder("g1_S_L1_cross", 77);
  await engine.start(49999, 50001);
  gateway.placed.length = 0;

  await engine.onExecutionReport(
    report({
      clientOrderId: "g1_S_L1_cross",
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.30",
      lastExecutedPrice: "53000.00",
    }),
  );

  const remainder = gateway.placed.find((p) => p.side === "SELL");
  assert.ok(remainder);
  assert.equal(remainder.price, "53000.00", "old L1 must translate through 53000, not current L1=51000");
  assert.equal(remainder.qty, "0.00010");
  store.close();
});

test("bug fix: a partial-fill remainder that finally fully sells re-arms and banks like any completed cycle", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "11.00",
      lastExecutedPrice: "55000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.60",
      lastExecutedPrice: "56000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );
  const remainder = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(remainder.qty, "0.00010");
  const placedBeforeSecondFill = gateway.placed.length;

  await engine.onExecutionReport(
    report({
      clientOrderId: remainder.clientOrderId,
      side: "SELL",
      status: "FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.60",
      lastExecutedPrice: "56000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );

  const { pnlQuote, cycles } = store.realizedSince(0);
  assert.equal(cycles, 2, "two cycles: the partial slice and the final remainder slice");
  const totalCost = 11.0; // the two slices' proportional costs sum back to the whole buy
  assert.ok(Math.abs(pnlQuote - (5.6 + 5.6 - totalCost)) < 1e-9, `pnl was ${pnlQuote}`);

  // NOW the lot is fully closed: re-arm fires.
  assert.equal(gateway.placed.length, placedBeforeSecondFill + 1);
  const rearm = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(rearm.side, "BUY");
  assert.equal(rearm.price, "55000.00");
  store.close();
});

test("bug fix: a dust remainder after partial fill is warned about, never placed, never lost silently", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  const placedBefore = gateway.placed.length;

  // Only a dust remainder (0.00001, below the 5 USDT minNotional at 56000) is left.
  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "CANCELED",
      executedQty: "0.00017",
      cummulativeQuoteQty: "9.52",
      lastExecutedPrice: "56000.00",
      commission: 0,
      commissionAsset: null,
    }),
  );

  assert.equal(gateway.placed.length, placedBefore, "no order placed for dust");
  assert.ok(
    events.some((e) => e.includes("dust") && e.includes("durably tracked")),
    events.join("|"),
  );
  const obligations = store.pendingPairs("BTCUSDT");
  assert.equal(obligations.length, 1, "dust is a durable obligation, not merely a warning");
  assert.equal(obligations[0]!.qty, "0");
  assert.equal(obligations[0]!.dustQty, "0.00001");
  store.close();
});

test("gate red: paired SELL still placed, replacement BUY deferred until green", async () => {
  const { engine, store, gateway, gate } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  gate.green = false;
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL", "risk-reducing pair must be placed even when the gate is red");

  const placedBefore = gateway.placed.length;
  await engine.onExecutionReport(
    report({
      clientOrderId: sell.clientOrderId,
      side: "SELL",
      status: "FILLED",
      executedQty: sell.qty,
      cummulativeQuoteQty: "10.08",
      lastExecutedPrice: "56000.00",
    }),
  );
  assert.equal(gateway.placed.length, placedBefore, "no re-arm while red");

  gate.green = true;
  await engine.onCandleClose(CANDLE_IN_RANGE);
  const rearm = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(rearm.side, "BUY");
  assert.equal(rearm.price, "55000.00");
  store.close();
});

test("would-match rejection retries deterministically and logs the reprice", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  // Simulate the race: exchange rejects the first SELL attempt even though our
  // book check passed; the second attempt succeeds.
  let sellAttempts = 0;
  gateway.rejectWouldMatch = (p) => p.side === "SELL" && ++sellAttempts === 1;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  // 2026-10-17 review: a would-match means the exchange's book is at or through
  // 56000, so re-sending 56000 re-sends the same refused order. The reprice
  // moves up one level (Section 4) and says so.
  assert.equal(sell.price, "57000.00");
  assert.equal(store.ordersByStatus("REJECTED").length, 1, "rejected attempt row is closed, not lost");
  assert.ok(events.some((e) => e.includes("would immediately match")));
  assert.ok(
    events.some((e) => e.includes("repricing SELL: L6 -> L7")),
    "every reprice is logged",
  );
  store.close();
});

test("a kill from an earlier run: a missed BUY fill places nothing, and its coin is kept for the resume", async () => {
  const { engine, store, gateway } = build();
  store.recordPendingNew({
    clientOrderId: "g1_B_L5_missed",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 5,
    price: "55000.00",
    origQty: "0.00018",
    pairClientOrderId: null,
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L5_missed",
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
    exchangeOrderId: 7,
  });
  engine.latchHaltAtStartup("kill switch pressed earlier");
  await engine.processMissedFills([{ clientOrderId: "g1_B_L5_missed", executedQty: "0.00018" } as never]);
  await engine.onBookTicker(55499, 55501);
  assert.equal(gateway.placed.length, 0);
  await engine.haltNow("at startup: kill switch pressed earlier");
  assert.equal(engine.halted, true);
  assert.equal(gateway.cancelAllCalls, 1, "the latch must not swallow the halt's cancel-all");
  assert.equal(store.pendingPairs().length, 1);

  const resumed = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: () => {},
    onEvent: () => {},
  });
  await resumed.start(55499, 55501);
  await resumed.onBookTicker(55499, 55501);
  const sells = gateway.placed.filter((p) => p.side === "SELL");
  assert.deepEqual(
    sells.map((p) => p.price),
    ["56000.00"],
    "exactly one SELL after the resume",
  );
  store.close();
});

test("price above the whole grid: every level except the top gets a BUY", async () => {
  const { engine, store, gateway } = build();
  await engine.start(60100, 60101);
  assert.deepEqual(
    gateway.placed.map((p) => `${p.side} ${p.price}`),
    engine.levels
      .slice(0, -1)
      .reverse()
      .map((price) => `BUY ${price}`),
  );
  store.close();
});

test("no placeable level -> PENDING_PAIR, placed later from a tick", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(59499, 59501);
  const buy = gateway.placed.find((p) => p.price === "59000.00")!;

  await engine.onBookTicker(60050, 60100); // price spiked above the whole grid
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00016",
      cummulativeQuoteQty: "9.44",
      lastExecutedPrice: "59000.00",
    }),
  );

  assert.equal(store.pendingPairs().length, 1, "sell has no maker-placeable level above the ask");
  assert.ok(gateway.placed.every((p) => p.side === "BUY"));

  await engine.onBookTicker(59900, 59950); // book comes back under the top level
  assert.equal(store.pendingPairs().length, 0);
  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "60000.00");
  assert.equal(store.getOrder(sell.clientOrderId)!.pairClientOrderId, buy.clientOrderId);
  assert.equal(alerts.length, 0, "no 5-minute alert needed — pairing resolved quickly");
  store.close();
});

test("regression: quarantine at the REST boundary leaves a pending protective SELL obligation retryable", async () => {
  const { engine, store, gateway, gate, events, alerts } = build();
  const originClientOrderId = "g1_B_L5_pending_sell_origin";
  store.recordPendingNew({
    clientOrderId: originClientOrderId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 5,
    price: "55000.00",
    origQty: "0.00018",
  });
  store.applyOrderState({
    clientOrderId: originClientOrderId,
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
  });
  store.addPendingPair({
    originClientOrderId,
    symbol: "BTCUSDT",
    side: "SELL",
    level: 6,
    generation: 1,
    qty: "0.00018",
    costBasisQuote: 9.9,
    createdAt: Date.now(),
  });

  const recordPendingNew = store.recordPendingNew.bind(store);
  let latched = false;
  store.recordPendingNew = (order) => {
    recordPendingNew(order);
    if (order.side === "SELL" && !latched) {
      latched = true;
      void engine.quarantineNow("test quarantine latched after protective SELL write-ahead");
    }
  };

  await engine.start(55499, 55501);
  await engine.onBookTicker(55499, 55501);
  await engine.quarantineNow(engine.quarantineReason!);

  const obligation = store.pendingPairs("BTCUSDT")[0]!;
  assert.equal(latched, true, "the test must latch after the SELL write-ahead row");
  assert.equal(engine.quarantined, true);
  assert.equal(obligation.originClientOrderId, originClientOrderId);
  assert.equal(obligation.side, "SELL");
  assert.equal(obligation.qty, "0.00018");
  assert.equal(obligation.level, 6);
  assert.equal(obligation.replacementClientOrderId, null);
  assert.ok(
    store.ordersByStatus("REJECTED").some((order) => order.side === "SELL"),
    "the unsubmitted write-ahead order is durably closed",
  );
  assert.ok(!gateway.placed.some((order) => order.side === "SELL"));

  store.recordPendingNew = recordPendingNew;
  store.clearQuarantineWith("BTCUSDT", () => undefined);
  const resumed = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate,
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: (text) => alerts.push(text),
    onEvent: (kind, message) => events.push(`${kind}: ${message}`),
  });
  await resumed.start(55499, 55501);
  await resumed.onBookTicker(55499, 55501);

  const retriedSell = gateway.placed.find((order) => order.side === "SELL" && order.qty === "0.00018");
  assert.ok(retriedSell, "a later pending-pair retry places the protective SELL");
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  store.close();
});

test("daily-loss breach on candle close: halt latches, cancel-all fires, placements stop", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(55499, 55501);
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 1,
    qty: "0.0002",
    buyClientOrderId: "b",
    sellClientOrderId: "s",
    buyQuote: 35,
    sellQuote: 9,
    feeQuote: 0.01,
    pnlQuote: -26,
    closedAt: Date.now(),
  });

  await engine.onCandleClose(CANDLE_IN_RANGE);
  assert.equal(engine.halted, true);
  assert.ok(engine.haltReason!.includes("daily realized loss"));
  assert.equal(gateway.cancelAllCalls, 1);
  assert.ok(alerts.some((a) => a.startsWith("HARD HALT")));

  const placedBefore = gateway.placed.length;
  await engine.onCandleClose(CANDLE_IN_RANGE);
  await engine.onBookTicker(55499, 55501);
  assert.equal(gateway.placed.length, placedBefore, "halt must stop all placements");
  assert.equal(gateway.cancelAllCalls, 1, "halt latches — no repeat cancel-all");
  store.close();
});

test("capital preservation: a Layer-2 halt leaves every canceled protective SELL as a durable obligation", async () => {
  const { engine, store, gateway } = build();
  const buyId = "g1_B_L3_halt_inventory";
  const sellId = "g1_S_L9_halt_protection";
  store.recordPendingNew({
    clientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  store.recordPendingNew({
    clientOrderId: sellId,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 9,
    price: "59000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  store.ackOrder(sellId, 901);
  store.setPair(buyId, sellId);

  await engine.haltNow("Layer-2 loss brake drill");

  assert.equal(gateway.cancelAllCalls, 1);
  const obligation = store.pendingPairs("BTCUSDT")[0]!;
  assert.equal(obligation.sourceClientOrderId, sellId);
  assert.equal(obligation.originClientOrderId, buyId, "the acquired lot's source BUY identity is durable");
  assert.equal(obligation.qty, "0.00020");
  assert.equal(obligation.replacementClientOrderId, sellId);
  store.close();
});

test("capital preservation: risk reports non-zero ledger-held base after the Layer-2 halt", async () => {
  const { engine, store } = build();
  const buyId = "g1_B_L3_halt_risk_inventory";
  const sellId = "g1_S_L4_halt_risk_protection";
  store.recordPendingNew({
    clientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  store.recordPendingNew({
    clientOrderId: sellId,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  store.ackOrder(sellId, 903);
  store.setPair(buyId, sellId);

  await engine.haltNow("Layer-2 risk visibility drill");
  const inventory = new RiskMonitor(CONFIG, store).unrealized(50000).inventoryBase;
  assert.notEqual(inventory, 0, "the pre-fix open-SELL view incorrectly reported zero after cancel-all");
  assert.equal(inventory, 0.0002);
  store.close();
});

test("capital preservation: restart derives a halted obligation from current geometry and waits for authorization", async () => {
  const first = build();
  const buyId = "g1_B_L3_restart_inventory";
  const sellId = "g1_S_L9_stale_recorded_level";
  first.store.recordPendingNew({
    clientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  first.store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  first.store.recordPendingNew({
    clientOrderId: sellId,
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 9,
    price: "59000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  first.store.ackOrder(sellId, 902);
  first.store.setPair(buyId, sellId);
  await first.engine.haltNow("restart geometry drill");
  first.store.closeOrder(sellId, "CANCELED");

  const resumedGateway = new TestGateway();
  const resumedConfig = { ...CONFIG, lowerBound: 50000, upperBound: 60000 };
  const resumed = new Engine({
    config: resumedConfig,
    filters: FILTERS,
    store: first.store,
    gate: stubGate(),
    risk: new RiskMonitor(resumedConfig, first.store),
    gateway: resumedGateway,
    generation: 2,
    alert: () => {},
  });
  assert.equal(resumedGateway.placed.length, 0, "durability alone never authorizes order placement");
  await resumed.start(53490, 53510);
  await resumed.onBookTicker(53490, 53510);
  const replacement = resumedGateway.placed.find((order) => order.side === "SELL");
  assert.ok(replacement);
  assert.equal(replacement.price, "54000.00", "current-grid BUY price mapping wins over stale recorded L9");
  assert.notEqual(replacement.price, "59000.00");
  first.store.close();
});

test("capital cap: engine refuses to commit beyond totalQuoteCapital", async () => {
  const { engine, gateway, events, store } = build({ totalQuoteCapital: 35 });
  await engine.start(55499, 55501);
  assert.equal(gateway.placed.length, 3, "35 cap fits only 3 x ~10 quote orders");
  assert.ok(events.some((e) => e.startsWith("capital: ")));
  store.close();
});

test("bug fix: a PENDING_PAIR's cost counts against the capital cap, same as an open order's", async () => {
  const { engine, gateway, store } = build({ totalQuoteCapital: 35 });
  // Inventory bought (10 quote) but its paired SELL never got placed yet —
  // previously invisible to #committedQuote, so it never constrained new buys.
  store.addPendingPair({
    originClientOrderId: "ghost_buy",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 3,
    generation: 1,
    qty: "0.0002",
    costBasisQuote: 10,
    createdAt: Date.now(),
  });
  await engine.start(55499, 55501);
  assert.equal(
    gateway.placed.length,
    2,
    "10 already committed by the pending pair leaves room for only 2 more x 10",
  );
  store.close();
});

test("bug fix: pauseForStreamGap blocks new BUY placements; resumeAfterStreamGap re-arms them", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const placedBefore = gateway.placed.length;

  await engine.pauseForStreamGap("user data stream disconnected");
  const epoch = engine.userStreamGapEpoch!;
  assert.equal(engine.userStreamGap, true);
  // A tick that would normally re-arm (e.g. a fresh bookTicker after a cancel
  // freed capacity) must place NOTHING while the stream gap is open.
  await engine.onBookTicker(55499, 55501);
  assert.equal(gateway.placed.length, placedBefore, "no new orders while blind to fills");
  assert.ok(events.some((e) => e.includes("stream") && e.includes("pausing new orders")));

  await engine.resumeAfterStreamGap(epoch);
  assert.equal(engine.userStreamGap, false);
  assert.ok(events.some((e) => e.includes("stream") && e.includes("resuming")));
  store.close();
});

test("regression: a stale reconciliation epoch cannot clear a newer user-stream gap", async () => {
  const { engine, store, events } = build();
  await engine.start(55499, 55501);
  await engine.pauseForStreamGap("first");
  const firstEpoch = engine.userStreamGapEpoch!;
  await engine.pauseForStreamGap("second connection dropped before first reconcile finished");
  const secondEpoch = engine.userStreamGapEpoch!;
  assert.ok(secondEpoch > firstEpoch);

  await engine.resumeAfterStreamGap(firstEpoch);
  assert.equal(engine.userStreamGap, true, "R1 must not clear connection B's unreconciled gap");
  assert.equal(engine.userStreamGapEpoch, secondEpoch);
  assert.ok(events.some((event) => event.includes(`stale stream epoch ${firstEpoch}`)));

  // A failed R2 makes no resume call, so the actual latch remains set.
  assert.equal(engine.userStreamGap, true);
  await engine.resumeAfterStreamGap(secondEpoch);
  assert.equal(engine.userStreamGap, false);
  store.close();
});

test("regression: disconnect latches synchronously and stops an armGrid already between BUY placements", async () => {
  const { engine, store, gateway } = build();
  let releaseFirst!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  gateway.beforePlace = async () => {
    gateway.beforePlace = null;
    markEntered();
    await release;
  };

  const starting = engine.start(55499, 55501);
  await entered;
  const pausing = engine.pauseForStreamGap("disconnect during initial arm");
  assert.equal(engine.userStreamGap, true, "the disconnect callback must close BUY admission immediately");
  releaseFirst();
  await Promise.all([starting, pausing]);

  assert.equal(gateway.placed.length, 1, "the in-flight request may finish, but no later BUY may be sent");
  store.close();
});

test("bug fix: a pending pair left over from a DIFFERENT symbol is never retried by this engine", async () => {
  const { engine, gateway, store } = build();
  // Simulates the state right after a rotation: an old-symbol pending pair
  // that rotate.ts failed to clean up (or predates this fix) must stay inert.
  store.addPendingPair({
    originClientOrderId: "old_symbol_ghost",
    symbol: "ETHUSDT",
    side: "SELL",
    level: 3,
    generation: 1,
    qty: "5.0",
    costBasisQuote: 1000,
    createdAt: Date.now(),
  });
  await engine.start(55499, 55501);
  await engine.onBookTicker(55499, 55501); // drives #retryPendingPairs
  assert.ok(
    !gateway.placed.some((p) => p.qty === "5.0"),
    "the other symbol's pending pair must never be placed as an order on THIS symbol",
  );
  assert.equal(store.pendingPairs("ETHUSDT").length, 1, "left untouched for whoever owns ETHUSDT to resolve");
  store.close();
});

test("cancel after partial fill pairs exactly the filled quantity", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "CANCELED",
      executedQty: "0.00009",
      cummulativeQuoteQty: "4.95",
      lastExecutedPrice: "55000.00",
    }),
  );

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "56000.00");
  assert.equal(sell.qty, "0.00009");
  store.close();
});

test("missed fills from reconciliation run replace-on-fill retroactively", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  // Simulate what reconcile does while we were down: row updated, fill missed.
  store.applyOrderState({
    clientOrderId: buy.clientOrderId,
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
  });
  await engine.processMissedFills([
    {
      clientOrderId: buy.clientOrderId,
      side: "BUY",
      level: 5,
      generation: 1,
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      finalStatus: "FILLED",
    },
  ]);

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "56000.00");
  assert.equal(sell.qty, "0.00018");
  store.close();
});

test("duplicate FILLED reports never double-pair or double-count a cycle", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  const fillReport = report({
    clientOrderId: buy.clientOrderId,
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
    lastExecutedPrice: "55000.00",
    commission: 0.0074,
    commissionAsset: "USDT",
  });
  await engine.onExecutionReport(fillReport);
  const afterFirst = gateway.placed.length;
  await engine.onExecutionReport(fillReport);
  assert.equal(gateway.placed.length, afterFirst, "second identical report must be a no-op");
  assert.equal(store.getOrder(buy.clientOrderId)!.feeQuote, 0.0074, "the trade fee must be applied once");
  assert.equal(engine.halted, false, "a duplicate terminal BUY report must not halt the engine");

  const sell = gateway.placed[gateway.placed.length - 1]!;
  const sellFill = report({
    clientOrderId: sell.clientOrderId,
    side: "SELL",
    status: "FILLED",
    executedQty: sell.qty,
    cummulativeQuoteQty: "10.08",
    lastExecutedPrice: "56000.00",
  });
  await engine.onExecutionReport(sellFill);
  await engine.onExecutionReport(sellFill);
  assert.equal(store.realizedSince(0).cycles, 1);
  store.close();
});

test("regression: a delayed partial execution report cannot regress a reconciled terminal BUY", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((placed) => placed.price === "55000.00")!;
  const filled = report({
    clientOrderId: buy.clientOrderId,
    orderId: 1000 + gateway.placed.indexOf(buy),
    status: "FILLED",
    executedQty: "0.00018",
    cummulativeQuoteQty: "9.90",
    lastExecutedQty: "0.00018",
    lastExecutedPrice: "55000.00",
  });
  await engine.onExecutionReport(filled);
  const protectiveSells = gateway.placed.filter(
    (placed) => placed.side === "SELL" && placed.clientOrderId !== buy.clientOrderId,
  );
  assert.equal(protectiveSells.length, 1);

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId: filled.orderId,
      status: "PARTIALLY_FILLED",
      executedQty: "0.00009",
      cummulativeQuoteQty: "4.95",
      lastExecutedQty: "0",
      lastExecutedPrice: "55000.00",
    }),
  );

  const row = store.getOrder(buy.clientOrderId)!;
  assert.equal(row.status, "FILLED");
  assert.equal(row.executedQty, "0.00018");
  assert.equal(
    gateway.placed.filter((placed) => placed.side === "SELL").length,
    1,
    "inventory must remain represented once by the existing protective SELL",
  );
  assert.ok(events.some((event) => event.includes("ignored non-monotonic executionReport")));
  store.close();
});

test("regression: a discarded terminal execution report with more executed quantity quarantines without canceling protective SELLs", async () => {
  const { engine, store, gateway, events, alerts } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((placed) => placed.price === "55000.00")!;
  const orderId = 1000 + gateway.placed.indexOf(buy);
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedQty: "0.00018",
      lastExecutedPrice: "55000.00",
    }),
  );
  const protectiveSell = gateway.placed.find((placed) => placed.side === "SELL")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId,
      executionType: "CANCELED",
      status: "CANCELED",
      executedQty: "0.00019",
      cummulativeQuoteQty: "10.45",
      lastExecutedQty: "0",
      lastExecutedPrice: "55000.00",
    }),
  );
  await engine.quarantineNow(engine.quarantineReason!);

  const discrepancy =
    "exchange reported more executed quantity than the ledger holds for order " +
    `${buy.clientOrderId}: executed base exchange=0.00019, ledger=0.00018; ` +
    "cumulative quote exchange=10.45, ledger=9.90";
  assert.equal(engine.quarantined, true);
  assert.equal(engine.halted, false);
  assert.ok(events.some((event) => event.includes(discrepancy)));
  assert.ok(alerts.some((alert) => alert.includes(discrepancy)));
  assert.ok(
    store
      .unknownExecutionReports()
      .some(
        (evidence) =>
          evidence.clientOrderId === buy.clientOrderId &&
          evidence.rawPayload.includes('"executedQty":"0.00019"'),
      ),
    "the discrepant report is persisted as evidence",
  );
  assert.equal(gateway.cancelAllCalls, 0);
  assert.ok(
    !gateway.canceled.includes(protectiveSell.clientOrderId),
    "the resting protective SELL must survive quarantine cleanup",
  );
  store.close();
});

test("a duplicate terminal BUY report accepts a successor repriced to another level", async () => {
  const { engine, store, gateway } = build();
  await engine.start(53499, 53501);
  const buy = gateway.placed.find((p) => p.price === "53000.00")!;
  await engine.onBookTicker(57499, 57501);
  const fillReport = report({
    clientOrderId: buy.clientOrderId,
    status: "FILLED",
    executedQty: "0.000169",
    cummulativeQuoteQty: "8.957",
    lastExecutedPrice: "53000.00",
    commission: 0.000003,
    commissionAsset: "BTC",
  });

  await engine.onExecutionReport(fillReport);
  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "58000.00", "the moved book legitimately reprices L4 to L8");
  await engine.onExecutionReport(fillReport);

  assert.equal(engine.halted, false, "the replay must recognize the repriced successor");
  assert.equal(gateway.cancelAllCalls, 0);
  assert.equal(store.pendingPairs("BTCUSDT")[0]?.dustQty, "0.000006");
  store.close();
});

test("unknown executionReport persists evidence and quarantines while protective SELLs stay resting", async () => {
  const { engine, gateway, events, store } = build();
  await engine.start(55499, 55501);
  const placedBefore = gateway.placed.length;
  store.recordPendingNew({
    clientOrderId: "legacy-protective-sell",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 4,
    price: "56000.00",
    origQty: "0.00016",
  });
  store.ackOrder("legacy-protective-sell", 700);
  gateway.queryResult = {
    clientOrderId: "web_manual_1",
    orderId: 900,
    symbol: "BTCUSDT",
    side: "BUY",
    price: "1",
    origQty: "1",
    status: "FILLED",
    executedQty: "1",
    cummulativeQuoteQty: "1",
  };
  await engine.onExecutionReport(
    report({
      clientOrderId: "web_manual_1",
      orderId: 900,
      status: "FILLED",
      executedQty: "1",
      cummulativeQuoteQty: "1",
    }),
  );
  assert.equal(gateway.placed.length, placedBefore);
  assert.ok(events.some((e) => e.includes("unknown order web_manual_1")));
  assert.equal(engine.halted, false);
  assert.equal(engine.quarantined, true);
  assert.equal(gateway.cancelAllCalls, 0);
  assert.ok(gateway.canceled.length > 0, "known BUYs are canceled individually");
  assert.ok(!gateway.canceled.includes("legacy-protective-sell"), "protective SELL remains resting");
  assert.equal(gateway.queried[0], "web_manual_1");
  assert.ok(gateway.queried.includes("legacy-protective-sell"));
  assert.deepEqual(gateway.tradesQueried, [900]);
  assert.equal(store.unknownExecutionReports().length, 2, "raw and REST-resolved evidence are durable");
  await engine.onExecutionReport(
    report({
      clientOrderId: "web_manual_2",
      orderId: 901,
      status: "PARTIALLY_FILLED",
      executedQty: "0.5",
      cummulativeQuoteQty: "0.5",
      eventTime: Date.now() + 1,
    }),
  );
  assert.equal(
    store.unknownExecutionReports().length,
    3,
    "every report received after quarantine latches still preserves its raw evidence",
  );
  assert.ok(events.some((e) => e.includes("unknown order web_manual_2")));
  assert.equal(store.activeQuarantine("BTCUSDT")?.active, 1);
  store.close();
});

test("bug fix: an unrecognized exchange status quarantines instead of landing in the ledger", async () => {
  const { engine, gateway, events, store } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.side === "BUY")!;
  const before = store.getOrder(buy.clientOrderId)!.status;

  // Self-trade prevention. statusRank has no entry, so the monotonicity guard
  // passes it, `terminal` is false, and the raw string used to be written
  // straight into orders.status — a row neither open nor terminal, invisible
  // to openOrders() and holding no protective SELL for the base it acquired.
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      orderId: 4242,
      status: "EXPIRED_IN_MATCH",
      executedQty: "0.00008",
      cummulativeQuoteQty: "4.24",
    }),
  );

  assert.equal(engine.quarantined, true);
  assert.equal(store.getOrder(buy.clientOrderId)!.status, before, "the unknown status is never stored");
  assert.ok(events.some((e) => e.includes("unrecognized status") && e.includes("EXPIRED_IN_MATCH")));
  assert.equal(gateway.cancelAllCalls, 0, "quarantine cancels known BUYs, never symbol-wide");
  assert.equal(
    store.unknownExecutionReports().some((row) => row.status === "EXPIRED_IN_MATCH"),
    true,
    "the raw report is durable evidence",
  );
  // The quarantine cleanup is privileged queued work; let it finish before
  // the store closes under it.
  await engine.stopForRotation();
  store.close();
});

test("unknown-report quarantine queries order and trades for every lifecycle shape, including disappeared fills", async () => {
  const cases = [
    { name: "new", status: "NEW", executionType: "NEW", executedQty: "0", queryStatus: "NEW" },
    {
      name: "partial",
      status: "PARTIALLY_FILLED",
      executionType: "TRADE",
      executedQty: "0.5",
      queryStatus: "PARTIALLY_FILLED",
    },
    {
      name: "canceled",
      status: "CANCELED",
      executionType: "CANCELED",
      executedQty: "0",
      queryStatus: "CANCELED",
    },
    {
      name: "fill-and-disappear",
      status: "FILLED",
      executionType: "TRADE",
      executedQty: "1",
      queryStatus: null,
    },
  ] as const;
  for (const [index, item] of cases.entries()) {
    const { engine, gateway, store } = build();
    const clientOrderId = `unknown-${item.name}`;
    if (item.queryStatus !== null) {
      gateway.queryResult = {
        clientOrderId,
        orderId: 910 + index,
        symbol: "BTCUSDT",
        side: "BUY",
        price: "1",
        origQty: "1",
        executedQty: item.executedQty,
        cummulativeQuoteQty: item.executedQty,
        status: item.queryStatus,
      };
    }
    await engine.onExecutionReport(
      report({
        clientOrderId,
        orderId: 910 + index,
        status: item.status,
        executionType: item.executionType,
        executedQty: item.executedQty,
        cummulativeQuoteQty: item.executedQty,
        tradeId: item.executionType === "TRADE" ? 800 + index : -1,
      }),
    );
    assert.equal(engine.quarantined, true, item.name);
    assert.deepEqual(gateway.queried, [clientOrderId], item.name);
    assert.deepEqual(gateway.tradesQueried, [910 + index], item.name);
    assert.equal(store.unknownExecutionReports().length, 2, item.name);
    store.close();
  }
});

test("a live disposal execution report dispatches to the disposal ledger without quarantine", async () => {
  const { engine, gateway, store } = build();
  store.recordPendingDisposal({
    clientOrderId: "rotDstream1",
    planId: "rotation-live",
    symbol: "BTCUSDT",
    qty: "0.00016",
    price: "56000.00",
  });
  gateway.queryResult = {
    clientOrderId: "rotDstream1",
    orderId: 812,
    symbol: "BTCUSDT",
    side: "SELL",
    price: "56000.00000000",
    origQty: "0.00016000",
    executedQty: "0",
    cummulativeQuoteQty: "0",
    status: "NEW",
  };
  await engine.onExecutionReport(
    report({
      clientOrderId: "rotDstream1",
      orderId: 812,
      side: "SELL",
      executionType: "NEW",
      status: "NEW",
      tradeId: -1,
    }),
  );
  assert.equal(engine.quarantined, false);
  assert.equal(store.getDisposal("rotDstream1")?.exchangeOrderId, 812);
  assert.equal(store.getOrder("rotDstream1"), undefined);
  store.close();
});

test("bug fix: a disposal whose exchange status is unrecognized quarantines and keeps the row open", async () => {
  const { engine, gateway, events, store } = build();
  store.recordPendingDisposal({
    clientOrderId: "rotDstream2",
    planId: "rotation-live",
    symbol: "BTCUSDT",
    qty: "0.00016",
    price: "56000.00",
  });
  const before = store.getDisposal("rotDstream2")!.status;
  gateway.queryResult = {
    clientOrderId: "rotDstream2",
    orderId: 813,
    symbol: "BTCUSDT",
    side: "SELL",
    price: "56000.00000000",
    origQty: "0.00016000",
    executedQty: "0.00004",
    cummulativeQuoteQty: "2.24",
    status: "EXPIRED_IN_MATCH",
  };

  await engine.onExecutionReport(
    report({
      clientOrderId: "rotDstream2",
      orderId: 813,
      side: "SELL",
      executionType: "EXPIRED",
      status: "EXPIRED_IN_MATCH",
      tradeId: -1,
    }),
  );

  assert.equal(engine.quarantined, true);
  // openDisposals() filters on the three open statuses, so writing the unknown
  // one would drop this row out of the open set with base that never sold.
  assert.equal(store.getDisposal("rotDstream2")?.status, before, "the unknown status is never stored");
  assert.equal(store.openDisposals("BTCUSDT").length, 1, "the disposal stays visible for the operator");
  assert.ok(events.some((e) => e.includes("unrecognized status") && e.includes("EXPIRED_IN_MATCH")));
  await engine.stopForRotation();
  store.close();
});

test("a non-TRADE execution type never records or applies a fee even with a trade id", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      executionType: "NEW",
      status: "NEW",
      tradeId: 999999,
      commission: 1,
      commissionAsset: "USDT",
    }),
  );

  assert.equal(store.getOrder(buy.clientOrderId)!.feeQuote, 0);
  assert.deepEqual(store.fillsForOrder(buy.clientOrderId), []);
  store.close();
});

test("a recorded cycle satisfies a stale pending successor without placing another SELL", async () => {
  const { engine, store, gateway } = build();
  const buyId = "g1_B_L5_cycle1";
  store.recordPendingNew({
    clientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 5,
    price: "55000.00",
    origQty: "0.00018",
  });
  store.applyOrderStateWithPendingPair(
    {
      clientOrderId: buyId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
    },
    {
      originClientOrderId: buyId,
      symbol: "BTCUSDT",
      side: "SELL",
      level: 6,
      generation: 1,
      qty: "0.00018",
      costBasisQuote: 9.9,
      createdAt: 1,
    },
  );
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 6,
    qty: "0.00018",
    buyClientOrderId: buyId,
    sellClientOrderId: "g1_S_L6_cycle1",
    buyQuote: 9.9,
    sellQuote: 10.08,
    feeQuote: 0,
    pnlQuote: 0.18,
    closedAt: 2,
  });

  await engine.start(55499, 55501);
  const before = gateway.placed.length;
  await engine.onBookTicker(55499, 55501);

  assert.equal(gateway.placed.length, before, "the completed lot must not be sold twice");
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  store.close();
});

test("halt cleanup retries cancel-all through a network outage (the halt's own cause)", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  let failures = 2; // network down for the first two attempts
  gateway.cancelAllOpen = async () => {
    if (failures-- > 0) throw new Error("fetch failed");
    gateway.cancelAllCalls++;
    return 5;
  };
  const events: string[] = [];
  const alerts: string[] = [];
  const slept: number[] = [];
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    haltCancelRetryDelaysMs: [10, 20, 30],
    sleepFn: async (ms) => {
      slept.push(ms);
    },
  });
  await engine.haltNow("market data stale for 10.9s");
  assert.equal(gateway.cancelAllCalls, 1, "eventually succeeded exactly once");
  assert.deepEqual(slept, [10, 20], "backed off per schedule, stopped after success");
  assert.ok(events.some((e) => e.includes("attempt 1/4 FAILED") && e.includes("retrying")));
  assert.ok(events.some((e) => e.includes("cancel-all issued (5 orders) on attempt 3")));
  assert.ok(
    alerts.some((a) => a.includes("recovered")),
    "owner is told the cleanup landed",
  );
  store.close();
});

test("a repeated halt awaits the in-flight cancel-all cleanup", async () => {
  const { engine, gateway, store } = build();
  let releaseCancel!: () => void;
  gateway.cancelAllOpen = () =>
    new Promise<number>((resolve) => {
      releaseCancel = () => resolve(0);
    });

  const first = engine.haltNow("first reason");
  const repeated = engine.haltNow("stale data");
  assert.equal(repeated, first, "all halt callers share the actual cleanup promise");

  let settled = false;
  void repeated.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false, "repeated halt must not resolve before cancel-all");
  releaseCancel();
  await repeated;
  store.close();
});

test("bug fix: a halt still cancels everything when preserving obligations throws", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  // addPendingPair throws by design on a non-equivalent obligation, and a
  // legacy exponential dust string throws in toUnits. Either way the throw
  // used to reject the cleanup promise BEFORE cancel-all — leaving every
  // order resting through a hard halt.
  store.openProtectiveSells = () => {
    throw new Error("non-equivalent inventory obligation already exists");
  };
  const gateway = new TestGateway();
  const events: string[] = [];
  const alerts: string[] = [];
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    haltCancelRetryDelaysMs: [1, 1],
    sleepFn: async () => {},
  });

  await engine.haltNow("preservation failure drill");

  assert.equal(gateway.cancelAllCalls, 1, "the safety action must run even when bookkeeping fails");
  assert.ok(
    events.some((e) => e.includes("preserving protective SELL obligations FAILED")),
    "the failure is recorded, not swallowed",
  );
  assert.ok(
    alerts.some((a) => a.includes("HALT CLEANUP")),
    "and the operator is told",
  );
  store.close();
});

test("halt cleanup exhausting all retries alerts loudly with the flatten instruction", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  gateway.cancelAllOpen = async () => {
    throw new Error("fetch failed");
  };
  const events: string[] = [];
  const alerts: string[] = [];
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    haltCancelRetryDelaysMs: [1, 1],
    sleepFn: async () => {},
  });
  await engine.haltNow("test halt");
  assert.ok(events.some((e) => e.includes("attempt 3/3 FAILED") && e.includes("flatten manually")));
  assert.ok(alerts.some((a) => a.includes("FAILED after halt (3 attempts)")));
  store.close();
});

test("bug fix: an engine error awaits halt cleanup — the call does not resolve while cancel-all is still pending", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  store.openOrders = () => {
    throw new Error("boom");
  };
  const gateway = new TestGateway();
  let cancelStarted = false;
  let cancelResolve: (() => void) | null = null;
  gateway.cancelAllOpen = () =>
    new Promise((resolve) => {
      cancelStarted = true;
      cancelResolve = () => resolve(0);
    });
  const events: string[] = [];
  const engine = new Engine({
    config: CONFIG,
    filters: FILTERS,
    store,
    gate: stubGate(),
    risk: new RiskMonitor(CONFIG, store),
    gateway,
    alert: () => {},
    onEvent: (k, m) => events.push(`${k}: ${m}`),
  });

  let resolved = false;
  const p = engine.start(55499, 55501).then(() => {
    resolved = true;
  });
  await new Promise((r) => setTimeout(r, 5)); // let the queue reach the throw and start cancel-all
  assert.ok(cancelStarted, "halt cleanup must have started");
  assert.equal(
    resolved,
    false,
    "must NOT resolve while cancel-all is still in flight (previously fire-and-forget)",
  );
  cancelResolve!();
  await p;
  assert.equal(resolved, true);
  assert.equal(engine.halted, true);
  assert.ok(events.some((e) => e.includes("halt") && e.includes("boom")));
  store.close();
});

test("arming records the generation's entry price once, from the mid", async () => {
  const { engine, store } = build({}, 7);
  await engine.start(55499, 55501);
  const row = store.generationStart(7, "BTCUSDT", "testnet");
  assert.ok(row, "the first arming records a start row");
  assert.equal(row.entryPrice, "55500.00"); // mid of the book, rounded to tick
  assert.equal(row.generation, 7);

  // Re-arming does not rewrite it: the generation entered once.
  const before = row.startedAt;
  await engine.onCandleClose({
    openTime: Date.now(),
    open: 55500,
    high: 55600,
    low: 55400,
    close: 55500,
    closeTime: Date.now() + 1,
  } as Candle);
  assert.equal(store.generationStart(7, "BTCUSDT", "testnet")?.startedAt, before);
  store.close();
});

test("a failed entry-price capture never blocks arming", async () => {
  const { engine, store, gateway, events } = build({}, 8);
  const original = store.recordGenerationStart.bind(store);
  store.recordGenerationStart = () => {
    throw new Error("disk full");
  };
  await engine.start(55499, 55501);
  assert.ok(gateway.placed.length > 0, "BUYs were still placed");
  assert.ok(
    events.some((e) => e.includes("generation start price not recorded")),
    `events were ${events.join(" | ")}`,
  );
  assert.equal(
    original({ generation: 8, symbol: "BTCUSDT", environment: "testnet", startedAt: 1, entryPrice: "1.00" }),
    true,
    "no row had been written",
  );
  store.close();
});

test("a generation that already placed orders gets no entry price at all", async () => {
  // The restart case: this build arms a generation that started days ago. The
  // price right now is not that generation's market entry, so recording it
  // would anchor the benchmark to the restart. It must stay unrecorded.
  const { engine, store } = build({}, 9);
  store.recordPendingNew({
    clientOrderId: "g9_B_L2_old",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 9,
    level: 2,
    price: "52000.00",
    origQty: "0.00020",
    now: Date.now() - 3 * HOUR,
  });
  await engine.start(55499, 55501);
  assert.equal(store.generationStart(9, "BTCUSDT", "testnet"), null);
  store.close();
});

test("review (22) finding 4: the generation start is stamped with the engine's clock, not the wall clock", async () => {
  const virtualNow = Date.UTC(2026, 0, 1, 12);
  const { engine, store } = build({}, 11, () => virtualNow);
  await engine.start(55499, 55501);
  assert.equal(store.generationStart(11, "BTCUSDT", "testnet")?.startedAt, virtualNow);
  store.close();
});

test("Amendment 2026-09-24 B: a restart out of range starts with buys paused, places none, and resumes back inside", async () => {
  const { engine, store, gateway, alerts, events } = build({ pauseBuysOnRangeExit: true });
  engine.pauseBuysOutOfRangeAtStartup("price 65000 at startup is outside grid range [50000, 60000]");
  await engine.start(64999, 65001);
  assert.equal(gateway.placed.length, 0, "start() armed nothing while out of range");
  assert.match(engine.buysPaused ?? "", /outside grid range/);
  assert.ok(events.some((e) => /^risk: buys paused: price 65000 at startup/.test(e)));
  assert.equal(alerts.length, 0, "the caller sends the one startup alert, not the engine");

  // Still outside: the pause holds, and no second announcement.
  await engine.onCandleClose({ openTime: 1, open: 64000, high: 64000, low: 64000, close: 64000 });
  assert.equal(gateway.placed.length, 0);
  assert.equal(alerts.filter((a) => /Buys paused/.test(a)).length, 0);

  // Back inside: the ordinary candle-close path lifts it and arms the grid.
  await engine.onCandleClose({ openTime: 2, open: 55000, high: 55000, low: 55000, close: 55000 });
  assert.equal(engine.buysPaused, null);
  assert.ok(alerts.some((a) => /Buys resumed/.test(a)));
  assert.ok(
    gateway.placed.some((p) => p.side === "BUY"),
    "buys arm once the price is back inside",
  );
  store.close();
});

test("Amendment 2026-09-24 B: the startup pause cannot land after start() has armed the grid", async () => {
  const { engine, store } = build();
  await engine.start(55499, 55501);
  assert.throws(() => engine.pauseBuysOutOfRangeAtStartup("late"), /before start/);
  store.close();
});

test("range pause is announced once, not on every candle whose close changes the reason text", async () => {
  const { engine, store, alerts } = build({ pauseBuysOnRangeExit: true });
  await engine.start(55499, 55501);
  for (const [i, close] of [61000, 61500, 62000].entries()) {
    await engine.onCandleClose({ openTime: i, open: close, high: close, low: close, close });
  }
  assert.equal(alerts.filter((a) => /Buys paused/.test(a)).length, 1);
  assert.match(engine.buysPaused ?? "", /price closed at 62000/, "the reason text stays current");
  store.close();
});

test("Amendment 2026-09-24 B: a ledger holds a grid once it has an open order for the symbol", async () => {
  const { engine, store } = build();
  assert.equal(ledgerHoldsGrid(store, CONFIG), false, "a fresh ledger is a fresh grid");
  await engine.start(55499, 55501);
  assert.equal(ledgerHoldsGrid(store, CONFIG), true);
  assert.equal(
    ledgerHoldsGrid(store, { ...CONFIG, symbol: "ETHUSDT" }),
    false,
    "another symbol's orders do not count",
  );
  store.close();
});

test("review: shadow orders expire at restart, so they are no grid (shadow inventory still is)", async () => {
  const { engine, store } = build({ shadowMode: true });
  await engine.start(55499, 55501);
  assert.ok(store.openOrders().length > 0, "the shadow engine did place orders");
  assert.equal(ledgerHoldsGrid(store, { ...CONFIG, shadowMode: true }), false);
  store.close();
});

// ---- 2026-10-17: pending-pair retry throttle and the reprice direction ----------

test("a pending SELL that keeps being refused is retried at most every 2s, not on every tick", async () => {
  let clock = 1_000_000;
  const { engine, store, gateway } = build({}, undefined, () => clock);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  gateway.rejectWouldMatch = (p) => p.side === "SELL";
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  assert.equal(
    store.pendingPairs("BTCUSDT").length,
    1,
    "every attempt was refused, so the obligation is durable",
  );

  const afterFill = gateway.attempts;
  // A whipsaw: fifty book updates inside one second, the exchange refusing each time.
  for (let i = 0; i < 50; i++) {
    clock += 20;
    await engine.onBookTicker(55499, 55501);
  }
  assert.ok(
    gateway.attempts - afterFill <= 5,
    `one retry (up to 5 attempts) inside the 2s window, not 50 x 5: made ${gateway.attempts - afterFill}`,
  );

  clock += 2_000;
  const before = gateway.attempts;
  await engine.onBookTicker(55499, 55501);
  assert.ok(gateway.attempts > before, "after the window the retry runs again");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1, "still pending: nothing was ever placed");
  store.close();
});

test("a refused SELL never lands below its lot's intended level, even when a lower level is free", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  // Another SELL already rests on the pair's intended level (56000), so the
  // intended level is occupied. The old search ran from level 0 upward and
  // would take the first free level above the ask: 55000, the lot's own cost.
  store.recordPendingNew({
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 6,
    price: "56000.00",
    origQty: "0.00010",
    pairClientOrderId: null,
    clientOrderId: "g1_S_L6_squat",
  });
  store.ackOrder("g1_S_L6_squat", 777);
  await engine.onBookTicker(54899, 54901); // the ask is now BELOW the buy's own price

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  const sells = gateway.placed.filter((p) => p.side === "SELL");
  assert.ok(sells.length > 0, "the sell is placed somewhere");
  for (const sell of sells) {
    assert.ok(
      Number(sell.price) > 55000,
      `a sell at ${sell.price} is at or below the lot's cost 55000.00 and cannot profit`,
    );
  }
  assert.equal(sells[sells.length - 1]!.price, "57000.00", "the next free level above the intended one");
  store.close();
});

// ---- 2026-10-17: an order the exchange refused is not an order of unknown fate ----

const NO_BALANCE = () =>
  new OrderRefused("insufficient balance", "Account has insufficient balance for requested action.");
const candleInRange = (at: number): Candle => ({
  openTime: at - 60_000,
  open: 55000,
  high: 55050,
  low: 54950,
  close: 55000,
});

test("a BUY refused for balance pauses buys; it never halts and never cancels the book", async () => {
  let clock = 5_000_000;
  const { engine, store, gateway, alerts } = build({}, undefined, () => clock);
  gateway.refuse = (p) => (p.side === "BUY" ? NO_BALANCE() : null);
  await engine.start(55499, 55501);

  assert.equal(engine.halted, false, "a refusal is a known outcome, not a reason to cancel everything");
  assert.equal(gateway.cancelAllCalls, 0);
  assert.equal(
    gateway.attempts,
    1,
    "the arming pass stops at the first refusal: every level is the same size",
  );
  assert.equal(store.openOrders().length, 0);
  assert.equal(store.ordersByStatus("REJECTED").length, 1, "the write-ahead row is closed, not left pending");
  assert.match(engine.buysPaused ?? "", /insufficient balance/);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /refused a BUY \(insufficient balance\)/);

  // Still refusing when the pause ends: one more attempt, paused again.
  clock += 10 * 60_000;
  await engine.onCandleClose(candleInRange(clock));
  assert.equal(gateway.attempts, 2, "exactly one retry after the pause, not one per level");
  assert.equal(engine.halted, false);
  assert.match(engine.buysPaused ?? "", /insufficient balance/);

  // The cause clears (a sell freed quote): the next window arms the grid again.
  gateway.refuse = () => null;
  clock += 10 * 60_000;
  await engine.onCandleClose(candleInRange(clock));
  assert.equal(engine.buysPaused, null, "the pause lifts by itself");
  assert.ok(
    store.openOrders().some((o) => o.side === "BUY"),
    "buys are resting again",
  );
  store.close();
});

test("a SELL refused by the exchange keeps its pairing pending and halts nothing", async () => {
  let clock = 7_000_000;
  const { engine, store, gateway, alerts } = build({}, undefined, () => clock);
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  gateway.refuse = (p) => (p.side === "SELL" ? new OrderRefused("rate limited", "429") : null);

  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  assert.equal(engine.halted, false);
  assert.equal(gateway.cancelAllCalls, 0, "a halt here would cancel the other resting buys too");
  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1, "the bought coin's obligation is durable");
  assert.equal(pending[0]!.qty, "0.00018");
  assert.match(engine.buysPaused ?? "", /rate limited/, "no NEW risk while a sell cannot be placed");
  assert.equal(alerts.filter((a) => /refused a SELL/.test(a)).length, 1);

  // The cause persists. The very first refusal (before the PENDING_PAIR row
  // existed) already earned the pairing a long backoff: no write-ahead row and
  // no event every 2 seconds.
  const afterFirstRefusal = gateway.attempts;
  for (const dt of [2_000, 10_000, 20_000, 25_000]) {
    clock += dt;
    await engine.onBookTicker(55499, 55501);
  }
  assert.equal(gateway.attempts, afterFirstRefusal, "no attempt for 57s after the first refusal");
  clock += 4_000;
  await engine.onBookTicker(55499, 55501);
  assert.equal(gateway.attempts, afterFirstRefusal + 1, "one attempt once the 60s backoff is over");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);

  gateway.refuse = () => null;
  clock += 61_000;
  await engine.onBookTicker(55499, 55501);
  assert.equal(store.pendingPairs("BTCUSDT").length, 0, "settled once the sell is placed");
  const sell = gateway.placed.filter((p) => p.side === "SELL");
  assert.equal(sell.length, 1);
  assert.equal(sell[0]!.price, "56000.00");
  store.close();
});

test("a placement error that proves nothing still halts: the outcome is unknown", async () => {
  const { engine, store, gateway, events } = build();
  gateway.refuse = () => new Error("network error: outcome unknown and POST was not retried");
  await engine.start(55499, 55501);
  assert.equal(engine.halted, true);
  assert.equal(gateway.cancelAllCalls, 1);
  assert.ok(events.some((e) => e.startsWith("halt:") && e.includes("placement outcome unknown")));
  store.close();
});

test("a would-match reprice climbs a level per attempt instead of re-sending the refused price", async () => {
  const { engine, store, gateway, events } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  const tried: string[] = [];
  gateway.rejectWouldMatch = (p) => {
    if (p.side !== "SELL") return false;
    tried.push(p.price);
    return true;
  };
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  assert.deepEqual(
    tried,
    ["56000.00", "57000.00", "58000.00", "59000.00", "60000.00"],
    "five different prices, each above the last",
  );
  assert.equal(
    store.pendingPairs("BTCUSDT").length,
    1,
    "nothing placeable: durable, retried on a later tick",
  );
  assert.ok(events.some((e) => e.includes("repricing SELL: L6 -> L7")));
  store.close();
});

test("a SELL refused for balance is a ledger/exchange disagreement: quarantine, not a retry loop", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  gateway.refuse = (p) => (p.side === "SELL" ? NO_BALANCE() : null);
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  assert.equal(engine.quarantined, true);
  assert.match(
    engine.quarantineReason ?? "",
    /insufficient balance: the ledger holds base the account does not/,
  );
  assert.equal(engine.halted, false, "quarantine keeps resting SELLs; a halt would cancel them");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1, "the obligation survives for reconcile");
  assert.ok(alerts.some((a) => a.startsWith("QUARANTINE:")));
  // Quarantine's cleanup runs on the engine queue after the callback returns;
  // let it finish before the store closes underneath it.
  await engine.quarantineNow("test: wait for the privileged cleanup");
  assert.ok(gateway.canceled.length > 0, "cleanup cancelled the resting BUYs and kept the SELLs");
  store.close();
});

test("2026-10-17: a burst of book updates queues ONE engine task, and the gate still sees every one", async () => {
  const { engine, store, gateway, gate } = build();
  let gateSamples = 0;
  gate.onBookTicker = () => {
    gateSamples++;
  };
  await engine.start(55499, 55501);
  const placedBefore = gateway.placed.length;
  // Each engine book task reads the pending pairs exactly once: count the tasks.
  let tasks = 0;
  const realPendingPairs = store.pendingPairs.bind(store);
  store.pendingPairs = ((...args: Parameters<typeof store.pendingPairs>) => {
    tasks++;
    return realPendingPairs(...args);
  }) as typeof store.pendingPairs;

  // 500 updates arrive back to back, faster than any task can finish.
  const settled: Promise<void>[] = [];
  for (let i = 0; i < 500; i++) settled.push(engine.onBookTicker(55499 + (i % 3), 55501 + (i % 3)));
  assert.equal(gateSamples, 500, "the spread window samples every update, synchronously");
  await Promise.all(settled);
  assert.equal(tasks, 1, `500 updates, one engine task (an unbounded queue ran ${tasks})`);
  // The LAST update wins: i = 499 -> offset 1.
  assert.equal(engine.currentPrice, (55500 + 55502) / 2);
  assert.equal(gateway.placed.length, placedBefore, "no orders: nothing was pending");

  // After the burst drains, the next update is queued normally.
  await engine.onBookTicker(55400, 55402);
  assert.equal(engine.currentPrice, 55401);
  store.close();
});

test("our own order-rate guard pauses buys for seconds, quietly, and never backs a SELL off", async () => {
  let clock = 9_000_000;
  const { engine, gateway, alerts, store } = build({}, undefined, () => clock);
  gateway.refuse = (p) =>
    p.side === "BUY" ? new OrderRefused("order-rate guard", "local order-rate guard: 46 orders") : null;
  await engine.start(55499, 55501);
  assert.match(engine.buysPaused ?? "", /order-rate guard/);
  assert.equal(alerts.length, 0, "a throttle that clears by itself is not an alert");
  assert.equal(engine.halted, false);

  gateway.refuse = () => null;
  clock += 14_000;
  await engine.onCandleClose(candleInRange(clock));
  assert.match(engine.buysPaused ?? "", /order-rate guard/, "still inside the 15 s window");
  clock += 2_000;
  await engine.onCandleClose(candleInRange(clock));
  assert.equal(engine.buysPaused, null, "15 s, not the 10 minutes a real refusal earns");
  assert.ok(store.openOrders().some((o) => o.side === "BUY"));
  store.close();
});

test("two pairings of one origin have separate retry gates", async () => {
  const clock = 11_000_000;
  const { engine, store, gateway } = build({}, undefined, () => clock);
  await engine.start(55499, 55501);
  const base = {
    originClientOrderId: "g1_B_L5_origin",
    symbol: "BTCUSDT",
    side: "SELL" as const,
    generation: 1,
    costBasisQuote: 9.9,
    createdAt: clock,
  };
  store.addPendingPair({ ...base, sourceClientOrderId: "g1_B_L5_origin", level: 6, qty: "0.00018" });
  store.addPendingPair({ ...base, sourceClientOrderId: "g1_S_L6_remainder", level: 7, qty: "0.00010" });
  // Only the first is refused. The second is a different pairing and must still go out.
  gateway.refuse = (p) => (p.qty === "0.00018" ? new OrderRefused("rate limited", "429") : null);
  await engine.onBookTicker(55499, 55501);
  const placedQty = gateway.placed.filter((p) => p.side === "SELL").map((p) => p.qty);
  assert.deepEqual(placedQty, ["0.00010"], "the second pairing was not starved by the first one's gate");
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  store.close();
});

test("a SELL refused for balance quarantines only when the account really is short", async () => {
  for (const [held, expectQuarantine] of [
    ["0", true],
    ["1", false],
  ] as const) {
    const { engine, store, gateway } = build();
    (gateway as unknown as { accountBaseQty: (a: string) => Promise<string> }).accountBaseQty = async () =>
      held;
    await engine.start(55499, 55501);
    const buy = gateway.placed.find((p) => p.price === "55000.00")!;
    gateway.refuse = (p) => (p.side === "SELL" ? NO_BALANCE() : null);
    await engine.onExecutionReport(
      report({
        clientOrderId: buy.clientOrderId,
        status: "FILLED",
        executedQty: "0.00018",
        cummulativeQuoteQty: "9.90",
        lastExecutedPrice: "55000.00",
      }),
    );
    assert.equal(engine.quarantined, expectQuarantine, `account holds ${held} BTC`);
    if (!expectQuarantine) {
      assert.match(
        engine.buysPaused ?? "",
        /insufficient balance/,
        "treated as a transient refusal: pairing retried, buys wait",
      );
    }
    assert.equal(store.pendingPairs("BTCUSDT").length, 1);
    await engine.quarantineNow("test: drain");
    store.close();
  }
});

test("a gate that throws on a book update halts the engine instead of escaping into the socket", async () => {
  const { engine, store, gate, gateway } = build();
  await engine.start(55499, 55501);
  gate.onBookTicker = () => {
    throw new Error("gate exploded");
  };
  await engine.onBookTicker(55499, 55501);
  assert.equal(engine.halted, true);
  assert.match(engine.haltReason ?? "", /gate exploded/);
  assert.equal(gateway.cancelAllCalls, 1);
  store.close();
});

test("a SELL refused for balance while the account HOLDS the base quarantines after five in a row", async () => {
  let clock = 15_000_000;
  const { engine, store, gateway } = build({}, undefined, () => clock);
  (gateway as unknown as { accountBaseQty: (a: string) => Promise<string> }).accountBaseQty = async () => "1";
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  gateway.refuse = (p) => (p.side === "SELL" ? NO_BALANCE() : null);
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      status: "FILLED",
      executedQty: "0.00018",
      cummulativeQuoteQty: "9.90",
      lastExecutedPrice: "55000.00",
    }),
  );
  for (let i = 0; i < 3; i++) {
    assert.equal(engine.quarantined, false, `refusal ${i + 1}: the account holds the base, so still a retry`);
    clock += 61_000;
    await engine.onBookTicker(55499, 55501);
  }
  assert.equal(engine.quarantined, false, "four so far");
  clock += 61_000;
  await engine.onBookTicker(55499, 55501);
  assert.equal(engine.quarantined, true, "the fifth in a row is an unexplained disagreement");
  assert.match(engine.quarantineReason ?? "", /5 times in a row although the account holds the base/);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  await engine.quarantineNow("test: drain");
  store.close();
});

test("the host can hold new buys and release them; sells and pairings are untouched", async () => {
  const { engine, store, gateway, events } = build();
  engine.holdBuys("alert-channel", "Telegram unreachable");
  await engine.start(55499, 55501);
  assert.equal(gateway.placed.length, 0, "nothing was armed while held");
  assert.match(engine.buysPaused ?? "", /Telegram unreachable/);
  engine.releaseBuys("alert-channel");
  await engine.onBookTicker(55499, 55501); // drains the queue the release enqueued
  assert.equal(engine.buysPaused, null);
  assert.ok(
    gateway.placed.some((p) => p.side === "BUY"),
    "armed once released",
  );
  assert.ok(events.some((e) => e.includes("buys held")) && events.some((e) => e.includes("buys released")));
  store.close();
});

// ---- Amendment 2026-12-23 --------------------------------------------------

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 1));

test("a halt while the grid is arming stops placing and cancels the BUY already on the wire", async () => {
  const { engine, gateway, store } = build();
  const landedAtCancel: number[] = [];
  gateway.cancelAllOpen = async () => landedAtCancel.push(gateway.placed.length);
  let calls = 0;
  let halt = Promise.resolve();
  gateway.beforePlace = async () => {
    if (++calls !== 2) return;
    await tick();
    halt = engine.haltNow("kill switch");
    await tick();
  };
  await engine.start(57999, 58001);
  await halt;
  assert.equal(gateway.placed.length, 2, "nothing is sent after the halt");
  assert.deepEqual(landedAtCancel, [1, 2], "the second cancel-all runs after the late BUY landed");
  store.close();
});

test("a halt while a protective SELL is on the wire keeps its obligation", async () => {
  const { engine, gateway, store } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  let halt = Promise.resolve();
  gateway.beforePlace = async () => {
    await tick();
    halt = engine.haltNow("kill switch");
    await tick();
  };
  await engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      executedQty: buy.qty,
      cummulativeQuoteQty: String(Number(buy.qty) * 55000),
      lastExecutedQty: buy.qty,
      lastExecutedPrice: "55000.00",
    }),
  );
  await halt;
  const sell = gateway.placed.find((p) => p.side === "SELL")!;
  const pending = store.pendingPairs("BTCUSDT");
  assert.equal(pending.length, 1, "exactly one obligation, not zero and not two");
  assert.equal(pending[0]!.sourceClientOrderId, sell.clientOrderId);
  assert.equal(pending[0]!.originClientOrderId, buy.clientOrderId);
  store.close();
});

/** A lot bought at 57000 by generation 1, waiting to be sold by generation 2. */
function heldLot(store: GridStore): void {
  store.recordPendingNew({
    clientOrderId: "g1_B_L7_held",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 7,
    price: "57000.00",
    origQty: "0.00017",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L7_held",
    status: "FILLED",
    executedQty: "0.00017",
    cummulativeQuoteQty: "9.69",
  });
  store.addPendingPair({
    originClientOrderId: "g1_B_L7_held",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 8,
    generation: 1,
    qty: "0.00017",
    costBasisQuote: 9.69,
    createdAt: 0,
  });
}

test("a lot from an older grid is held and alerted when no new level covers its cost", async () => {
  // 47000-57000: the top level covers the price paid but not the sell fee.
  for (const [lowerBound, upperBound] of [
    [40000, 50000],
    [47000, 57000],
  ] as const) {
    const { engine, gateway, store, alerts } = build({ lowerBound, upperBound }, 2);
    heldLot(store);
    await engine.start(lowerBound + 4999, lowerBound + 5001);
    await engine.onBookTicker(lowerBound + 4999, lowerBound + 5001);
    assert.deepEqual(
      gateway.placed.filter((p) => p.side === "SELL"),
      [],
      `${upperBound}: never offered below cost`,
    );
    assert.equal(store.pendingPairs("BTCUSDT").length, 1);
    assert.ok(
      alerts.some((a) => a.includes("no level of this range covers its cost")),
      alerts.join("|"),
    );
    store.close();
  }
});

test("a missed fill processed after a halt places no SELL and keeps its obligation", async () => {
  const { engine, gateway, store } = build({}, 2);
  await engine.start(55499, 55501);
  gateway.placed.length = 0;
  heldLot(store);
  await engine.haltNow("kill switch");
  await engine.processMissedFills([
    {
      clientOrderId: "g1_B_L7_held",
      side: "BUY",
      level: 7,
      generation: 1,
      executedQty: "0.00017",
      cummulativeQuoteQty: "9.69",
      finalStatus: "FILLED",
    },
  ]);
  assert.deepEqual(gateway.placed, []);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  store.close();
});

test("a lot from an older grid sells at the first new level above its cost and the sell fee", async () => {
  // Levels 48000, 49000 ... 58000: 57000 only covers the price paid, not the fee.
  const { engine, gateway, store } = build({ lowerBound: 48000, upperBound: 58000 }, 2);
  heldLot(store);
  await engine.start(52999, 53001);
  await engine.onBookTicker(52999, 53001);
  assert.deepEqual(
    gateway.placed.filter((p) => p.side === "SELL").map((p) => p.price),
    ["58000.00"],
  );
  assert.equal(store.pendingPairs("BTCUSDT").length, 0);
  store.close();
});

test("runExclusive waits for the SELL being placed and gives its error to the caller", async () => {
  const { engine, gateway, store } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;
  let release!: () => void;
  const onWire = new Promise<void>((r) => (release = r));
  gateway.beforePlace = () => onWire;
  const fill = engine.onExecutionReport(
    report({
      clientOrderId: buy.clientOrderId,
      executedQty: buy.qty,
      cummulativeQuoteQty: String(Number(buy.qty) * 55000),
      lastExecutedQty: buy.qty,
      lastExecutedPrice: "55000.00",
    }),
  );
  await tick();
  const seen = engine.runExclusive(async () => store.openOrders().find((o) => o.side === "SELL")?.status);
  release();
  await fill;
  assert.equal(await seen, "NEW", "never the half-placed PENDING_NEW a reconcile would close");
  await assert.rejects(
    engine.runExclusive(async () => {
      throw new Error("network");
    }),
    /network/,
  );
  assert.equal(engine.halted, false, "a failed check is not an engine error");
  store.close();
});
