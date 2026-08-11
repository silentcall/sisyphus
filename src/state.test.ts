import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";

import { GridStore, DEFAULT_BUSY_TIMEOUT_MS } from "./state.js";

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

test("busy_timeout is set on the connection (19.2)", () => {
  const store = freshStore();
  assert.equal(store.busyTimeoutMs, DEFAULT_BUSY_TIMEOUT_MS);
  const impatient = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-state-")), "t.db"), 0);
  assert.equal(impatient.busyTimeoutMs, 0);
  store.close();
  impatient.close();
});

test("event history indexes cover kind history and timestamp windows", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gridbot-state-")), "events.db");
  const store = new GridStore(dbPath);
  store.close();
  const db = new Database(dbPath, { readonly: true });
  try {
    const indexes = db.pragma("index_list('events')") as { name: string }[];
    assert.ok(indexes.some((row) => row.name === "idx_events_kind_id"));
    assert.ok(indexes.some((row) => row.name === "idx_events_kind_ts"));

    const byKindPlan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?`)
      .all("gate", 100) as { detail: string }[];
    assert.match(byKindPlan.map((row) => row.detail).join("\n"), /idx_events_kind_id/);

    const betweenPlan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM events WHERE kind = ? AND ts >= ? AND ts < ? ORDER BY ts`)
      .all("halt", 0, 1) as { detail: string }[];
    assert.match(betweenPlan.map((row) => row.detail).join("\n"), /idx_events_kind_ts/);

    // The INTEGER PRIMARY KEY is the rowid B-tree. SQLite rewinds directly
    // to its first leaf and stops after LIMIT 1; no scan sort or temp table is
    // introduced even though EXPLAIN QUERY PLAN labels the access "SCAN".
    const firstEventOps = db.prepare(`EXPLAIN SELECT ts FROM events ORDER BY id LIMIT 1`).all() as {
      opcode: string;
    }[];
    assert.ok(firstEventOps.some((row) => row.opcode === "Rewind"));
    assert.ok(!firstEventOps.some((row) => row.opcode === "Sort" || row.opcode === "SorterOpen"));
  } finally {
    db.close();
  }
});

/** Spawns the lock worker and resolves once it holds the write lock. */
async function holdWriteLock(dbPath: string, holdMs: number): Promise<Worker> {
  const worker = new Worker(new URL("./dbLockWorker.js", import.meta.url), {
    workerData: { dbPath, holdMs },
  });
  await new Promise<void>((resolve, reject) => {
    worker.once("message", (m) =>
      m === "locked" ? resolve() : reject(new Error(`unexpected ${String(m)}`)),
    );
    worker.once("error", reject);
  });
  return worker;
}

test("a contended write backs off and succeeds instead of failing on SQLITE_BUSY", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gridbot-state-")), "contended.db");
  const store = new GridStore(dbPath); // 5 s wait; schema created before the lock exists
  const worker = await holdWriteLock(dbPath, 200);

  // Synchronous and therefore genuinely blocked: better-sqlite3 sleeps inside
  // SQLite until the other thread commits, then completes the write.
  const started = Date.now();
  store.setMeta("written-under-contention", "yes");
  const waited = Date.now() - started;

  assert.equal(store.getMeta("written-under-contention"), "yes");
  assert.ok(waited >= 100, `expected the write to wait for the lock, took ${waited} ms`);
  store.close();
  await worker.terminate();
});

test("without the pragma the same contended write fails immediately", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gridbot-state-")), "impatient.db");
  const store = new GridStore(dbPath, 0);
  const worker = await holdWriteLock(dbPath, 2000);

  const started = Date.now();
  assert.throws(
    () => store.setMeta("written-under-contention", "yes"),
    /SQLITE_BUSY|database is locked/,
    "a zero busy_timeout should surface the lock as an error",
  );
  assert.ok(Date.now() - started < 200, "it should fail instantly, not wait");
  store.close();
  await worker.terminate();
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

  store.applyOrderState({
    clientOrderId: "g1_B_L3_a1",
    status: "PARTIALLY_FILLED",
    executedQty: "0.00008",
    cummulativeQuoteQty: "4.24",
  });
  store.applyTrade({
    symbol: "BTCUSDT",
    tradeId: 1,
    clientOrderId: "g1_B_L3_a1",
    feeAsset: "USDT",
    feeRaw: 0.003,
    feeQuote: 0.003,
    feeBase: 0,
  });
  row = store.getOrder("g1_B_L3_a1")!;
  assert.equal(row.status, "PARTIALLY_FILLED");
  assert.equal(row.executedQty, "0.00008");
  assert.ok(store.openOrders().some((o) => o.clientOrderId === "g1_B_L3_a1"));

  store.applyOrderState({
    clientOrderId: "g1_B_L3_a1",
    status: "FILLED",
    executedQty: "0.00016",
    cummulativeQuoteQty: "8.48",
  });
  store.applyTrade({
    symbol: "BTCUSDT",
    tradeId: 2,
    clientOrderId: "g1_B_L3_a1",
    feeAsset: "USDT",
    feeRaw: 0.003,
    feeQuote: 0.003,
    feeBase: 0,
  });
  row = store.getOrder("g1_B_L3_a1")!;
  assert.equal(row.status, "FILLED");
  assert.ok(Math.abs(row.feeQuote - 0.006) < 1e-9, "fees accumulate across fills");
  assert.equal(store.openOrders().length, 0);
  store.close();
});

test("identified trades atomically deduplicate fees and retain the raw commission", () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_fee1" });
  store.ackOrder("g1_B_L3_fee1", 42);

  const trade = {
    symbol: "BTCUSDT",
    tradeId: 917,
    clientOrderId: "g1_B_L3_fee1",
    feeAsset: "BNB",
    feeRaw: 0.00001,
    feeQuote: 0.006,
    feeBase: 0,
    now: 1234,
  };
  assert.equal(store.applyTrade(trade), "applied");
  assert.equal(store.applyTrade(trade), "duplicate");

  const row = store.getOrder("g1_B_L3_fee1")!;
  assert.equal(row.feeQuote, 0.006);
  assert.equal(row.feeBase, 0);
  assert.deepEqual(store.fillsForOrder("g1_B_L3_fee1"), [
    {
      symbol: "BTCUSDT",
      tradeId: 917,
      clientOrderId: "g1_B_L3_fee1",
      feeAsset: "BNB",
      feeRaw: 0.00001,
      feeQuote: 0.006,
      feeBase: 0,
      createdAt: 1234,
    },
  ]);
  store.close();
});

test("ackOrder is a no-op when an executionReport already advanced the status", () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "g1_B_L3_b1" });
  store.applyOrderState({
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

test("applyOrderState returns false for unknown orders (caller decides adoption)", () => {
  const store = freshStore();
  assert.equal(
    store.applyOrderState({
      clientOrderId: "g9_S_L1_zz",
      status: "FILLED",
      executedQty: "1",
      cummulativeQuoteQty: "1",
    }),
    false,
  );
  store.close();
});

test("cycles: realizedSince sums PnL only inside the window", () => {
  const store = freshStore();
  const now = Date.now();
  const cycle = {
    symbol: "BTCUSDT",
    environment: "testnet" as const,
    generation: 1,
    level: 2,
    qty: "0.00016",
    buyClientOrderId: "b",
    sellClientOrderId: "s",
    buyQuote: 8.48,
    sellQuote: 8.64,
    feeQuote: 0.013,
  };
  store.recordCycle({ ...cycle, pnlQuote: 0.15, closedAt: now - 1000 });
  store.recordCycle({ ...cycle, pnlQuote: -0.05, closedAt: now - 2000 });
  store.recordCycle({ ...cycle, pnlQuote: 99, closedAt: now - 48 * 3600_000 }); // outside window
  const today = store.realizedSince(now - 24 * 3600_000);
  assert.equal(today.cycles, 2);
  assert.ok(Math.abs(today.pnlQuote - 0.1) < 1e-9);
  store.close();
});

test("cycle scopes separate strategy views while unknown environment can fail safe", () => {
  const store = freshStore();
  const now = Date.now();
  const cycle = {
    generation: 1,
    level: 2,
    qty: "1",
    buyClientOrderId: "b",
    buyQuote: 10,
    sellQuote: 9,
    feeQuote: 0,
    pnlQuote: -1,
    closedAt: now,
  };
  store.recordCycle({ ...cycle, symbol: "BTCUSDT", environment: "testnet", sellClientOrderId: "s1" });
  store.recordCycle({ ...cycle, symbol: "ETHUSDT", environment: "testnet", sellClientOrderId: "s2" });
  store.recordCycle({ ...cycle, symbol: "BTCUSDT", environment: "live", sellClientOrderId: "s3" });
  store.recordCycle({ ...cycle, symbol: "unknown", environment: "unknown", sellClientOrderId: "s4" });

  assert.equal(store.realizedSince(0, { symbol: "BTCUSDT", environment: "testnet" }).pnlQuote, -1);
  assert.equal(store.realizedSince(0, { environment: "testnet" }).pnlQuote, -2);
  assert.equal(
    store.realizedSince(0, { environment: "testnet", includeUnknownEnvironment: true }).pnlQuote,
    -3,
  );
  store.close();
});

test("migration labels pre-scope cycles and bank rows unknown", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-state-old-ledger-")), "old.db");
  const old = new Database(path);
  old.exec(`
    CREATE TABLE cycles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, generation INTEGER NOT NULL, level INTEGER NOT NULL,
      qty TEXT NOT NULL, buyClientOrderId TEXT NOT NULL, sellClientOrderId TEXT NOT NULL,
      buyQuote REAL NOT NULL, sellQuote REAL NOT NULL, feeQuote REAL NOT NULL,
      pnlQuote REAL NOT NULL, closedAt INTEGER NOT NULL
    );
    INSERT INTO cycles (generation, level, qty, buyClientOrderId, sellClientOrderId,
      buyQuote, sellQuote, feeQuote, pnlQuote, closedAt)
    VALUES (1, 1, '1', 'b', 's', 10, 9, 0, -1, 1234);
    CREATE TABLE bank (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
      amountQuote REAL NOT NULL, lifetimeNetQuote REAL NOT NULL
    );
    INSERT INTO bank (ts, amountQuote, lifetimeNetQuote) VALUES (1234, 2, 2);
  `);
  old.close();

  const store = new GridStore(path);
  assert.equal(store.allCycles()[0]!.symbol, "unknown");
  assert.equal(store.allCycles()[0]!.environment, "unknown");
  assert.equal(store.bankedTotal("unknown"), 2);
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
  store.addPendingPair({
    originClientOrderId: "a",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 1,
    generation: 1,
    qty: "1",
    costBasisQuote: 10,
    createdAt: 1,
  });
  store.addPendingPair({
    originClientOrderId: "b",
    symbol: "ETHUSDT",
    side: "SELL",
    level: 1,
    generation: 1,
    qty: "1",
    costBasisQuote: 10,
    createdAt: 1,
  });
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
    cycles: 2,
    grossQuote: 4,
    feeQuote: 0.1,
    netQuote: 3.9,
    medianCycleMin: 750,
    medianFillLatencyMin: 30,
    gateRedPct: 25,
    outOfRangePct: 25,
    inventoryPctTW: 5,
    inventoryDrawdownQuote: -1,
    zigzagReversals: 3,
    captureRatio: 2 / 3,
  };
  store.upsertDailyStats({ day: "2026-07-18", generation: 3, symbol: "LINKUSDT", stats, now: 1 });
  store.upsertDailyStats({
    day: "2026-07-18",
    generation: 3,
    symbol: "LINKUSDT",
    stats: { ...stats, cycles: 5 },
    now: 2,
  });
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
