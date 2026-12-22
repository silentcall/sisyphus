// The most important test in the project (BUILD_SPEC.md Section 8): SIGKILL a
// live trading session at a random moment, restart, and prove reconciliation
// restores a consistent state — or halts loudly. Never silently wrong.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GridStore, isOpenStatus } from "./state.js";
import {
  reconcile as reconcileWithOptions,
  formatReconcileReport,
  type ExchangeOrder,
  type ExchangeView,
} from "./reconcile.js";
import { decimalsEqual, parseSymbolFilters } from "./exchangeFilters.js";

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

const reconcile = (store: GridStore, exchange: ExchangeView) =>
  reconcileWithOptions(store, exchange, {
    filters: FILTERS,
    gridLevels: GRID_LEVELS,
    environment: "testnet",
  });

const WORKER = fileURLToPath(new URL("./chaosWorker.js", import.meta.url));

interface ExchangeFile {
  orders: Record<string, ExchangeOrder>;
  nextId: number;
}

function loadExchange(path: string): ExchangeFile {
  if (!existsSync(path)) return { orders: {}, nextId: 1 };
  return JSON.parse(readFileSync(path, "utf8")) as ExchangeFile;
}

function viewOf(data: ExchangeFile): ExchangeView {
  return {
    openOrders: async () =>
      Object.values(data.orders).filter((o) => o.status === "NEW" || o.status === "PARTIALLY_FILLED"),
    queryOrder: async (id) => data.orders[id] ?? null,
    tradesForOrder: async (_symbol, orderId) => {
      const order = Object.values(data.orders).find((candidate) => candidate.orderId === orderId);
      if (!order || !(Number(order.executedQty) > 0)) return [];
      const fee = Number(order.cummulativeQuoteQty) * 0.00075;
      return [
        {
          symbol: order.symbol,
          orderId,
          tradeId: orderId,
          price: order.price,
          qty: order.executedQty,
          quoteQty: order.cummulativeQuoteQty,
          commission: fee,
          commissionAsset: "USDT",
          time: 1,
        },
      ];
    },
    accountBaseQty: async () => {
      const net = Object.values(data.orders).reduce(
        (sum, order) => sum + (order.side === "BUY" ? 1 : -1) * Number(order.executedQty),
        0,
      );
      return String(Math.max(0, net));
    },
  };
}

/** Run the worker, SIGKILL it after killAfterMs (or let it finish when null). */
function runWorker(
  dbPath: string,
  exchangePath: string,
  seed: number,
  killAfterMs: number | null,
): Promise<{ killed: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, dbPath, exchangePath, String(seed), "300"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    let killed = false;
    let timer: NodeJS.Timeout | undefined;
    if (killAfterMs !== null) {
      timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, killAfterMs);
    }
    child.on("exit", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (!killed && code !== 0) reject(new Error(`worker failed: code=${code} signal=${signal}`));
      else resolve({ killed });
    });
    child.on("error", reject);
  });
}

/** After a successful reconcile, DB and exchange must agree numerically on open state. */
function assertConsistent(store: GridStore, data: ExchangeFile, context: string): void {
  const dbOpen = store.openOrders();
  const exchangeOpen = Object.values(data.orders).filter(
    (o) => o.status === "NEW" || o.status === "PARTIALLY_FILLED",
  );

  for (const row of dbOpen) {
    assert.notEqual(
      row.status,
      "PENDING_NEW",
      `${context}: PENDING_NEW must never survive reconcile (${row.clientOrderId})`,
    );
    const eo = data.orders[row.clientOrderId];
    assert.ok(eo, `${context}: DB open order ${row.clientOrderId} missing on exchange`);
    assert.ok(
      isOpenStatus(eo.status),
      `${context}: DB open order ${row.clientOrderId} is ${eo.status} on exchange`,
    );
    assert.ok(
      decimalsEqual(row.executedQty, eo.executedQty),
      `${context}: executedQty drift on ${row.clientOrderId}`,
    );
    assert.equal(row.status, eo.status, `${context}: status drift on ${row.clientOrderId}`);
  }

  const dbOpenIds = new Set(dbOpen.map((r) => r.clientOrderId));
  for (const eo of exchangeOpen) {
    assert.ok(
      dbOpenIds.has(eo.clientOrderId),
      `${context}: exchange open order ${eo.clientOrderId} not tracked in DB`,
    );
  }

  const pendingOrigins = new Set(store.pendingPairs().map((p) => p.originClientOrderId));
  const cycledBuys = new Set(store.allCycles().map((c) => c.buyClientOrderId));
  for (const buy of store.ordersByStatus("FILLED").filter((o) => o.side === "BUY")) {
    const pairedSell =
      buy.pairClientOrderId !== null && store.getOrder(buy.pairClientOrderId)?.side === "SELL";
    assert.ok(
      pairedSell || pendingOrigins.has(buy.clientOrderId) || cycledBuys.has(buy.clientOrderId),
      `${context}: terminally FILLED BUY ${buy.clientOrderId} has no paired SELL, PENDING_PAIR, or recorded cycle`,
    );
  }
}

test("chaos: kill at random points x10, every restart reconciles consistently", async () => {
  for (let run = 0; run < 10; run++) {
    const seed = 1000 + run * 7919;
    const killAfterMs = 25 + Math.floor(Math.random() * 250);
    const dir = mkdtempSync(join(tmpdir(), `gridbot-chaos-${run}-`));
    const dbPath = join(dir, "state.db");
    const exchangePath = join(dir, "exchange.json");

    const { killed } = await runWorker(dbPath, exchangePath, seed, killAfterMs);

    const store = new GridStore(dbPath); // "restart"
    const data = loadExchange(exchangePath);
    const report = await reconcile(store, viewOf(data));

    const context = `run ${run} (seed ${seed}, killed=${killed} @${killAfterMs}ms)`;
    assert.equal(report.ok, true, `${context}:\n${formatReconcileReport(report)}`);
    assertConsistent(store, data, context);

    // Reconcile must be idempotent: a second pass finds nothing left to repair.
    const second = await reconcile(store, viewOf(data));
    assert.equal(second.ok, true, context);
    assert.equal(
      second.adopted.length + second.closedNeverPlaced.length + second.missedFills.length,
      0,
      `${context}: second reconcile should be a no-op`,
    );

    store.close();
  }
});

test("chaos: an uninterrupted session also reconciles cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-chaos-clean-"));
  const dbPath = join(dir, "state.db");
  const exchangePath = join(dir, "exchange.json");
  await runWorker(dbPath, exchangePath, 424242, null);

  const store = new GridStore(dbPath);
  const data = loadExchange(exchangePath);
  const report = await reconcile(store, viewOf(data));
  assert.equal(report.ok, true, formatReconcileReport(report));
  assertConsistent(store, data, "clean run");
  store.close();
});

test("chaos: tampered exchange state (ghost order) halts loudly instead of guessing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-chaos-ghost-"));
  const dbPath = join(dir, "state.db");
  const exchangePath = join(dir, "exchange.json");
  await runWorker(dbPath, exchangePath, 31337, null);

  const store = new GridStore(dbPath);
  const data = loadExchange(exchangePath);
  // Sabotage: erase an exchange order the DB believes is open and acknowledged.
  const victim = store.openOrders().find((r) => r.status !== "PENDING_NEW");
  if (victim) {
    delete data.orders[victim.clientOrderId];
    const report = await reconcile(store, viewOf(data));
    assert.equal(report.ok, false, "ghost order must be unresolvable");
    assert.ok(report.unresolved.some((u) => u.includes(victim.clientOrderId)));
  }
  store.close();
});
