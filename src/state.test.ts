import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { GridStore } from "./state.js";

function freshStore(): GridStore {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-state-"));
  return new GridStore(join(dir, "test.db"));
}

const BASE = {
  symbol: "BTCUSDT",
  side: "BUY" as const,
  generation: 1,
  level: 3,
  price: "53000.00",
  origQty: "0.00016",
};

test("WAL journal mode is active on a file-backed store", () => {
  const store = freshStore();
  assert.equal(store.journalMode, "wal");
  store.close();
});

test("write-ahead lifecycle: PENDING_NEW -> NEW -> PARTIALLY_FILLED -> FILLED", () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_a1" });

  let row = store.getOrder("g1_B_L3_a1");
  assert.ok(row);
  assert.equal(row.status, "PENDING_NEW");
  assert.equal(row.exchangeOrderId, null);
  assert.equal(store.openOrders().length, 1);

  assert.equal(store.ackOrder("g1_B_L3_a1", 42), true);
  row = store.getOrder("g1_B_L3_a1")!;
  assert.equal(row.status, "NEW");
  assert.equal(row.exchangeOrderId, 42);

  store.applyExecution({
    clientOrderId: "g1_B_L3_a1",
    status: "PARTIALLY_FILLED",
    executedQty: "0.00008",
    cummulativeQuoteQty: "4.24",
    feeQuoteDelta: 0.003,
  });
  row = store.getOrder("g1_B_L3_a1")!;
  assert.equal(row.status, "PARTIALLY_FILLED");
  assert.equal(row.executedQty, "0.00008");
  assert.ok(store.openOrders().some((o) => o.clientOrderId === "g1_B_L3_a1"));

  store.applyExecution({
    clientOrderId: "g1_B_L3_a1",
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
    feeQuoteDelta: 0.003,
  });
  row = store.getOrder("g1_B_L3_a1")!;
  assert.equal(row.status, "FILLED");
  assert.ok(Math.abs(row.feeQuote - 0.006) < 1e-9, "fees accumulate across fills");
  assert.equal(store.openOrders().length, 0);
  store.close();
});

test("ackOrder is a no-op when an executionReport already advanced the status", () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_b1" });
  store.applyExecution({
    clientOrderId: "g1_B_L3_b1",
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
    exchangeOrderId: 7,
  });
  assert.equal(store.ackOrder("g1_B_L3_b1", 7), false, "must not regress FILLED back to NEW");
  assert.equal(store.getOrder("g1_B_L3_b1")!.status, "FILLED");
  store.close();
});

test("applyExecution returns false for unknown orders (caller decides adoption)", () => {
  const store = freshStore();
  assert.equal(
    store.applyExecution({ clientOrderId: "g9_S_L1_zz", status: "FILLED", executedQty: "1", cummulativeQuoteQty: "1" }),
    false,
  );
  store.close();
});

test("cycles: realizedSince sums PnL only inside the window", () => {
  const store = freshStore();
  const now = Date.now();
  const cycle = {
    generation: 1, level: 2, qty: "0.00016",
    buyClientOrderId: "b", sellClientOrderId: "s",
    buyQuote: 8.48, sellQuote: 8.64, feeQuote: 0.013,
  };
  store.recordCycle({ ...cycle, pnlQuote: 0.15, closedAt: now - 1000 });
  store.recordCycle({ ...cycle, pnlQuote: -0.05, closedAt: now - 2000 });
  store.recordCycle({ ...cycle, pnlQuote: 99, closedAt: now - 48 * 3600_000 }); // outside window
  const today = store.realizedSince(now - 24 * 3600_000);
  assert.equal(today.cycles, 2);
  assert.ok(Math.abs(today.pnlQuote - 0.1) < 1e-9);
  store.close();
});

test("transactions roll back atomically on failure", () => {
  const store = freshStore();
  assert.throws(() =>
    store.transaction(() => {
      store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_tx1" });
      throw new Error("boom");
    }),
  );
  assert.equal(store.getOrder("g1_B_L3_tx1"), undefined, "insert inside failed txn must not persist");
  store.close();
});

test("pendingPairs(symbol) filters to that symbol; the no-arg call sees everything (cross-symbol diagnostics)", () => {
  const store = freshStore();
  store.addPendingPair({ originClientOrderId: "a", symbol: "BTCUSDT", side: "SELL", level: 1, generation: 1, qty: "1", costBasisQuote: 10, createdAt: 1 });
  store.addPendingPair({ originClientOrderId: "b", symbol: "ETHUSDT", side: "SELL", level: 1, generation: 1, qty: "1", costBasisQuote: 10, createdAt: 1 });
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  assert.equal(store.pendingPairs("ETHUSDT").length, 1);
  assert.equal(store.pendingPairs("SOLUSDT").length, 0);
  assert.equal(store.pendingPairs().length, 2);
  store.close();
});

test("migration: a DB from before pending_pairs.symbol existed gets the column added automatically", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-state-"));
  const path = join(dir, "legacy.db");
  const raw = new Database(path);
  raw.exec(`
    CREATE TABLE pending_pairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      originClientOrderId TEXT NOT NULL,
      side TEXT NOT NULL,
      level INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      qty TEXT NOT NULL,
      costBasisQuote REAL NOT NULL,
      createdAt INTEGER NOT NULL,
      alerted INTEGER NOT NULL DEFAULT 0
    );
  `);
  raw
    .prepare(
      `INSERT INTO pending_pairs (originClientOrderId, side, level, generation, qty, costBasisQuote, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("legacy_buy", "SELL", 3, 1, "1.0", 10, 1000);
  raw.close();

  const store = new GridStore(path); // must not throw, must add the column
  const rows = store.pendingPairs();
  assert.equal(rows.length, 1, "the pre-existing row survives the migration");
  assert.equal(rows[0]!.symbol, "", "legacy rows default to '' rather than crashing or guessing a symbol");
  store.close();
});

test("daily_stats upsert is idempotent per (day, generation, source)", () => {
  const store = freshStore();
  const stats = {
    cycles: 2, grossQuote: 4, feeQuote: 0.1, netQuote: 3.9,
    medianCycleMin: 750, medianFillLatencyMin: 30,
    gateRedPct: 25, outOfRangePct: 25, inventoryPctTW: 5,
    inventoryDrawdownQuote: -1, zigzagReversals: 3, captureRatio: 2 / 3,
  };
  store.upsertDailyStats({ day: "2026-07-18", generation: 3, symbol: "LINKUSDT", stats, now: 1 });
  store.upsertDailyStats({ day: "2026-07-18", generation: 3, symbol: "LINKUSDT", stats: { ...stats, cycles: 5 }, now: 2 });
  const rows = store.listDailyStats();
  assert.equal(rows.length, 1, "recomputing a day replaces, never duplicates");
  assert.equal(rows[0]!["cycles"], 5);
  assert.equal(rows[0]!["captureRatio"], 2 / 3);
  store.close();
});

test("meta and events round-trip", () => {
  const store = freshStore();
  store.setMeta("generation", "3");
  store.setMeta("generation", "4");
  assert.equal(store.getMeta("generation"), "4");
  assert.equal(store.getMeta("missing"), undefined);
  for (let i = 1; i <= 15; i++) store.addEvent("fill", `event ${i}`, i);
  const recent = store.recentEvents(10);
  assert.equal(recent.length, 10);
  assert.equal(recent[0]!.message, "event 15", "newest first");
  store.close();
});
