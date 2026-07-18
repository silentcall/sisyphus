import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Engine, WouldMatchRejection, type OrderGateway, type GateLike } from "./engine.js";
import { buildConfig } from "./config.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { parseClientOrderId } from "./grid.js";
import { GridStore } from "./state.js";
import { RiskMonitor } from "./risk.js";
import type { ExecutionReport } from "./binanceWs.js";
import type { Candle } from "./regime.js";

const CONFIG = buildConfig({ lowerBound: 50000, upperBound: 60000 });
const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT",
  filters: [
    { filterType: "PRICE_FILTER", minPrice: "0.01000000", maxPrice: "1000000.00000000", tickSize: "0.01000000" },
    { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
    { filterType: "NOTIONAL", minNotional: "5.00000000" },
  ],
});

interface PlacedOrder { symbol: string; side: "BUY" | "SELL"; price: string; qty: string; clientOrderId: string }

class TestGateway implements OrderGateway {
  placed: PlacedOrder[] = [];
  cancelAllCalls = 0;
  /** Return true to reject a placement as would-immediately-match. */
  rejectWouldMatch: (p: PlacedOrder, attempt: number) => boolean = () => false;
  #attempts = 0;
  #nextId = 1000;

  async placeLimitMaker(p: PlacedOrder): Promise<{ orderId: number }> {
    this.#attempts++;
    if (this.rejectWouldMatch(p, this.#attempts)) throw new WouldMatchRejection();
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

function build(configOver: Partial<typeof CONFIG> = {}, generation?: number) {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  const gate = stubGate();
  const config = { ...CONFIG, ...configOver };
  const events: string[] = [];
  const alerts: string[] = [];
  const risk = new RiskMonitor(config, store);
  const engine = new Engine({
    config, filters: FILTERS, store, gate, risk, gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    ...(generation !== undefined ? { generation } : {}),
  });
  return { engine, store, gateway, gate, events, alerts };
}

function report(over: Partial<ExecutionReport> & { clientOrderId: string }): ExecutionReport {
  return {
    symbol: "BTCUSDT", orderId: 1, side: "BUY", status: "FILLED",
    executedQty: "0", cummulativeQuoteQty: "0", lastExecutedQty: "0", lastExecutedPrice: "0",
    commission: 0, commissionAsset: null, eventTime: Date.now(),
    ...over,
  };
}

const CANDLE_IN_RANGE: Candle = { openTime: 0, open: 55000, high: 55100, low: 54900, close: 55000 };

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
  store.recordPendingNew({ clientOrderId: "g1_B_L2_old1", symbol: "BTCUSDT", side: "BUY", generation: 1, level: 2, price: "52000.00", origQty: "0.00019" });
  store.ackOrder("g1_B_L2_old1", 11);
  store.recordPendingNew({ clientOrderId: "g1_S_L6_old2", symbol: "BTCUSDT", side: "SELL", generation: 1, level: 6, price: "56000.00", origQty: "0.00019" });
  store.ackOrder("g1_S_L6_old2", 12);

  await engine.start(55499, 55501);

  assert.deepEqual(gateway.canceled, ["g1_B_L2_old1"], "exactly the stale BUY is canceled, never the SELL");
  const open = store.openOrders();
  assert.ok(open.some((o) => o.clientOrderId === "g1_S_L6_old2"), "the stale SELL keeps guarding its inventory");
  assert.ok(!open.some((o) => o.clientOrderId === "g1_B_L2_old1"), "the stale BUY row is closed");
  const l2 = gateway.placed.find((p) => parseClientOrderId(p.clientOrderId)!.level === 2);
  assert.ok(l2 !== undefined && l2.clientOrderId.startsWith("g2_"), "L2 is re-placed under the current generation");
  assert.ok(events.some((e) => e.includes("re-placing at current sizing")), events.join("|"));
  store.close();
});

test("generation bump: a stale BUY already gone on the exchange is left for reconcile", async () => {
  const { engine, store, gateway, events } = build({}, 2);
  gateway.cancelResult = "gone"; // filled or canceled out from under us
  store.recordPendingNew({ clientOrderId: "g1_B_L2_old1", symbol: "BTCUSDT", side: "BUY", generation: 1, level: 2, price: "52000.00", origQty: "0.00019" });
  store.ackOrder("g1_B_L2_old1", 11);

  await engine.start(55499, 55501);

  const row = store.openOrders().find((o) => o.clientOrderId === "g1_B_L2_old1");
  assert.ok(row !== undefined, "the row must NOT be closed on a guess — reconcile settles it");
  assert.ok(events.some((e) => e.includes("leaving the row to reconcile")), events.join("|"));
  // The level stays occupied by the unsettled row, so no double placement.
  assert.ok(!gateway.placed.some((p) => parseClientOrderId(p.clientOrderId)!.level === 2 && p.side === "BUY"));
  store.close();
});

test("BUY fill -> paired SELL one level up, sized for base-asset fees", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90",
    lastExecutedQty: "0.00018", lastExecutedPrice: "55000.00",
    commission: 0.00000018, commissionAsset: "BTC", // fee taken in base
  }));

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

test("SELL fill -> cycle with PnL from actual quote amounts and fees, then re-arm", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90",
    lastExecutedPrice: "55000.00", commission: 0.0074, commissionAsset: "USDT",
  }));
  const sell = gateway.placed[gateway.placed.length - 1]!;
  const placedBefore = gateway.placed.length;

  await engine.onExecutionReport(report({
    clientOrderId: sell.clientOrderId, side: "SELL", status: "FILLED",
    executedQty: sell.qty, cummulativeQuoteQty: "10.08",
    lastExecutedPrice: "56000.00", commission: 0.0076, commissionAsset: "USDT",
  }));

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

test("gate red: paired SELL still placed, replacement BUY deferred until green", async () => {
  const { engine, store, gateway, gate } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  gate.green = false;
  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90", lastExecutedPrice: "55000.00",
  }));
  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL", "risk-reducing pair must be placed even when the gate is red");

  const placedBefore = gateway.placed.length;
  await engine.onExecutionReport(report({
    clientOrderId: sell.clientOrderId, side: "SELL", status: "FILLED",
    executedQty: sell.qty, cummulativeQuoteQty: "10.08", lastExecutedPrice: "56000.00",
  }));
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

  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90", lastExecutedPrice: "55000.00",
  }));

  const sell = gateway.placed[gateway.placed.length - 1]!;
  assert.equal(sell.side, "SELL");
  assert.equal(sell.price, "56000.00");
  assert.equal(store.ordersByStatus("REJECTED").length, 1, "rejected attempt row is closed, not lost");
  assert.ok(events.some((e) => e.includes("would immediately match")));
  store.close();
});

test("no placeable level -> PENDING_PAIR, placed later from a tick", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(59499, 59501);
  const buy = gateway.placed.find((p) => p.price === "59000.00")!;

  await engine.onBookTicker(60050, 60100); // price spiked above the whole grid
  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00016", cummulativeQuoteQty: "9.44", lastExecutedPrice: "59000.00",
  }));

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

test("daily-loss breach on candle close: halt latches, cancel-all fires, placements stop", async () => {
  const { engine, store, gateway, alerts } = build();
  await engine.start(55499, 55501);
  store.recordCycle({
    generation: 1, level: 1, qty: "0.0002", buyClientOrderId: "b", sellClientOrderId: "s",
    buyQuote: 35, sellQuote: 9, feeQuote: 0.01, pnlQuote: -26, closedAt: Date.now(),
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

test("capital cap: engine refuses to commit beyond totalQuoteCapital", async () => {
  const { engine, gateway, events, store } = build({ totalQuoteCapital: 35 });
  await engine.start(55499, 55501);
  assert.equal(gateway.placed.length, 3, "35 cap fits only 3 x ~10 quote orders");
  assert.ok(events.some((e) => e.startsWith("capital: ")));
  store.close();
});

test("cancel after partial fill pairs exactly the filled quantity", async () => {
  const { engine, store, gateway } = build();
  await engine.start(55499, 55501);
  const buy = gateway.placed.find((p) => p.price === "55000.00")!;

  await engine.onExecutionReport(report({
    clientOrderId: buy.clientOrderId, status: "CANCELED",
    executedQty: "0.00009", cummulativeQuoteQty: "4.95", lastExecutedPrice: "55000.00",
  }));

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
  store.applyExecution({
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90",
  });
  await engine.processMissedFills([{
    clientOrderId: buy.clientOrderId, side: "BUY", level: 5, generation: 1,
    executedQty: "0.00018", cummulativeQuoteQty: "9.90", finalStatus: "FILLED",
  }]);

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
    clientOrderId: buy.clientOrderId, status: "FILLED",
    executedQty: "0.00018", cummulativeQuoteQty: "9.90", lastExecutedPrice: "55000.00",
  });
  await engine.onExecutionReport(fillReport);
  const afterFirst = gateway.placed.length;
  await engine.onExecutionReport(fillReport);
  assert.equal(gateway.placed.length, afterFirst, "second identical report must be a no-op");

  const sell = gateway.placed[gateway.placed.length - 1]!;
  const sellFill = report({
    clientOrderId: sell.clientOrderId, side: "SELL", status: "FILLED",
    executedQty: sell.qty, cummulativeQuoteQty: "10.08", lastExecutedPrice: "56000.00",
  });
  await engine.onExecutionReport(sellFill);
  await engine.onExecutionReport(sellFill);
  assert.equal(store.realizedSince(0).cycles, 1);
  store.close();
});

test("unknown executionReport is logged and ignored", async () => {
  const { engine, gateway, events, store } = build();
  await engine.start(55499, 55501);
  const placedBefore = gateway.placed.length;
  await engine.onExecutionReport(report({
    clientOrderId: "web_manual_1", status: "FILLED", executedQty: "1", cummulativeQuoteQty: "1",
  }));
  assert.equal(gateway.placed.length, placedBefore);
  assert.ok(events.some((e) => e.includes("unknown order web_manual_1")));
  assert.equal(engine.halted, false);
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
    config: CONFIG, filters: FILTERS, store, gate: stubGate(), risk: new RiskMonitor(CONFIG, store), gateway,
    alert: (t) => alerts.push(t),
    onEvent: (k, m) => events.push(`${k}: ${m}`),
    haltCancelRetryDelaysMs: [10, 20, 30],
    sleepFn: async (ms) => { slept.push(ms); },
  });
  await engine.haltNow("market data stale for 10.9s");
  assert.equal(gateway.cancelAllCalls, 1, "eventually succeeded exactly once");
  assert.deepEqual(slept, [10, 20], "backed off per schedule, stopped after success");
  assert.ok(events.some((e) => e.includes("attempt 1/4 FAILED") && e.includes("retrying")));
  assert.ok(events.some((e) => e.includes("cancel-all issued (5 orders) on attempt 3")));
  assert.ok(alerts.some((a) => a.includes("recovered")), "owner is told the cleanup landed");
  store.close();
});

test("halt cleanup exhausting all retries alerts loudly with the flatten instruction", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-engine-")), "test.db"));
  const gateway = new TestGateway();
  gateway.cancelAllOpen = async () => { throw new Error("fetch failed"); };
  const events: string[] = [];
  const alerts: string[] = [];
  const engine = new Engine({
    config: CONFIG, filters: FILTERS, store, gate: stubGate(), risk: new RiskMonitor(CONFIG, store), gateway,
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
