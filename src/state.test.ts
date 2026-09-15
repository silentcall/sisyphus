import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";

import {
  GridStore,
  DEFAULT_BUSY_TIMEOUT_MS,
  REQUIRED_SCHEMA_VERSION,
  ledgerDatabasePath,
  ledgerEnvironment,
  modeLabel,
} from "./state.js";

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

    const followPlan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM events WHERE kind = ? AND id > ? ORDER BY id ASC LIMIT ?`)
      .all("gate", 10, 100) as { detail: string }[];
    assert.match(followPlan.map((row) => row.detail).join("\n"), /idx_events_kind_id/);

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

test("ledger inventory bounded recompute does not re-read full order history when unchanged", () => {
  const store = freshStore();
  store.assertLedgerEnvironment("testnet");

  for (let i = 0; i < 100; i++) {
    const buyId = `history_buy_${i}`;
    const sellId = `history_sell_${i}`;
    store.recordPendingNew({
      ...BASE,
      clientOrderId: buyId,
      origQty: "0.00010",
      now: i * 2,
    });
    store.applyOrderState({
      clientOrderId: buyId,
      status: "FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5",
      now: i * 2,
    });
    store.recordPendingNew({
      ...BASE,
      clientOrderId: sellId,
      side: "SELL",
      origQty: "0.00010",
      pairClientOrderId: buyId,
      now: i * 2 + 1,
    });
    store.applyOrderState({
      clientOrderId: sellId,
      status: "FILLED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.1",
      now: i * 2 + 1,
    });
  }
  store.recordPendingNew({ ...BASE, clientOrderId: "open_inventory", origQty: "0.00020" });
  store.applyOrderState({
    clientOrderId: "open_inventory",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.6",
  });

  const first = store.ledgerInventory("BTCUSDT", "testnet");
  const second = store.ledgerInventory("BTCUSDT", "testnet");
  assert.deepEqual(second, first);
  assert.equal(
    store.ledgerInventoryRecomputations,
    1,
    "an unchanged status poll uses the revision cache instead of rematerializing 201 filled orders",
  );

  store.recordPendingNew({ ...BASE, clientOrderId: "new_fill", origQty: "0.00010" });
  store.applyOrderState({
    clientOrderId: "new_fill",
    status: "FILLED",
    executedQty: "0.00010",
    cummulativeQuoteQty: "5.3",
  });
  const refreshed = store.ledgerInventory("BTCUSDT", "testnet");
  assert.ok(Math.abs(refreshed.inventoryBase - 0.0003) < 1e-12);
  assert.equal(store.ledgerInventoryRecomputations, 2, "a new fill invalidates and exactly recomputes once");

  store.addPendingPair({
    originClientOrderId: "open_inventory",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 4,
    generation: 1,
    qty: "0.00020",
    costBasisQuote: 10.6,
    createdAt: 1,
  });
  assert.equal(store.ledgerInventory("BTCUSDT", "testnet").representedBase, 0.0002);
  assert.equal(store.ledgerInventoryRecomputations, 3, "an obligation change invalidates the cache");

  store.recordInventoryAdjustment({
    symbol: "BTCUSDT",
    kind: "DUST",
    qty: "0.00001",
    costBasisQuote: 0.53,
    note: "bounded-cache invalidation proof",
  });
  assert.ok(Math.abs(store.ledgerInventory("BTCUSDT", "testnet").inventoryBase - 0.00029) < 1e-12);
  assert.equal(store.ledgerInventoryRecomputations, 4, "an adjustment change invalidates the cache");
  store.close();
});

test("shadow on live data is a different environment, and a different ledger file, from shadow on testnet", () => {
  const shadowTestnet = { shadowMode: true, useTestnet: true };
  const shadowLive = { shadowMode: true, useTestnet: false };

  assert.equal(ledgerEnvironment(shadowTestnet), "shadow");
  assert.equal(ledgerEnvironment(shadowLive), "shadow-live");
  assert.equal(ledgerEnvironment({ shadowMode: false, useTestnet: true }), "testnet");
  assert.equal(ledgerEnvironment({ shadowMode: false, useTestnet: false }), "live");

  // 17.4(c) runs shadow against the live market; its cycles must not land in
  // the file holding testnet-priced shadow cycles.
  assert.equal(ledgerDatabasePath(shadowTestnet), "gridbot.shadow.db");
  assert.equal(ledgerDatabasePath(shadowLive), "gridbot.shadow.live.db");
  assert.notEqual(ledgerDatabasePath(shadowLive), ledgerDatabasePath(shadowTestnet));
  assert.equal(ledgerDatabasePath({ shadowMode: false, useTestnet: true }), "gridbot.db");
  assert.equal(ledgerDatabasePath({ shadowMode: false, useTestnet: false }), "gridbot.db");

  assert.equal(modeLabel(shadowLive), "SHADOW-LIVE", "the operator can see which market it is watching");
  assert.equal(modeLabel(shadowTestnet), "SHADOW");
});

test("a shadow ledger and a shadow-live ledger refuse each other", () => {
  const testnetShadow = freshStore();
  testnetShadow.assertLedgerEnvironment("shadow");
  assert.throws(
    () => testnetShadow.assertLedgerEnvironment("shadow-live"),
    /SHADOW.*SHADOW-LIVE.*refusing to mix ledgers/i,
  );
  // The legacy stamp keeps its old meaning, so ledgers written before the
  // split still open under shadow-on-testnet without a migration.
  testnetShadow.assertLedgerEnvironment("shadow");
  testnetShadow.close();

  const liveShadow = freshStore();
  liveShadow.assertLedgerEnvironment("shadow-live");
  assert.equal(liveShadow.getMeta("ledgerEnvironment"), "shadow-live");
  assert.throws(
    () => liveShadow.assertLedgerEnvironment("shadow"),
    /SHADOW-LIVE.*SHADOW.*refusing to mix ledgers/i,
  );
  assert.throws(() => liveShadow.assertLedgerEnvironment("live"), /refusing to mix ledgers/i);
  liveShadow.close();
});

test("a populated legacy ledger refuses automatic environment stamping", () => {
  const store = freshStore();
  store.recordPendingNew({ ...BASE, clientOrderId: "legacy_unstamped_order" });
  assert.throws(
    () => store.assertLedgerEnvironment("live"),
    /database ledger environment is UNSTAMPED.*running config is LIVE.*refusing to stamp a populated ledger/i,
  );
  assert.equal(store.getMeta("ledgerEnvironment"), undefined);
  store.close();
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
      feeUnvalued: 0,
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
  store.recordCycle({ ...cycle, sellClientOrderId: "s1", pnlQuote: 0.15, closedAt: now - 1000 });
  store.recordCycle({ ...cycle, sellClientOrderId: "s2", pnlQuote: -0.05, closedAt: now - 2000 });
  store.recordCycle({ ...cycle, sellClientOrderId: "s3", pnlQuote: 99, closedAt: now - 48 * 3600_000 }); // outside window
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

test("terminal SELL replay rejects a pre-existing non-equivalent cycle", () => {
  const store = freshStore();
  store.recordPendingNew({
    clientOrderId: "g1_S_L3_replay",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.ackOrder("g1_S_L3_replay", 10);
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 3,
    qty: "0.00020",
    buyClientOrderId: "buy",
    sellClientOrderId: "g1_S_L3_replay",
    buyQuote: 10,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 1,
    closedAt: 1,
  });

  assert.throws(
    () =>
      store.applyTerminalSellConsequence(
        {
          clientOrderId: "g1_S_L3_replay",
          status: "FILLED",
          executedQty: "0.00020",
          cummulativeQuoteQty: "11",
        },
        {
          symbol: "BTCUSDT",
          environment: "testnet",
          generation: 1,
          level: 3,
          qty: "0.00020",
          buyClientOrderId: "buy",
          sellClientOrderId: "g1_S_L3_replay",
          buyQuote: 10,
          sellQuote: 11,
          feeQuote: 0.2,
          pnlQuote: 0.8,
          closedAt: 2,
        },
      ),
    /non-equivalent cycle/,
  );
  assert.equal(store.getOrder("g1_S_L3_replay")!.status, "NEW", "the failed replay rolls state back");
  store.close();
});

test("terminal SELL replay accepts equivalent exchange quantities with fixed decimal padding", () => {
  const store = freshStore();
  const clientOrderId = "g1_S_L3_cycle_format_replay";
  store.recordPendingNew({ ...BASE, clientOrderId, side: "SELL" });
  const state = {
    clientOrderId,
    status: "FILLED" as const,
    executedQty: "0.00020",
    cummulativeQuoteQty: "11",
  };
  const cycle = {
    symbol: "BTCUSDT",
    environment: "testnet" as const,
    generation: 1,
    level: 3,
    qty: "0.00020",
    buyClientOrderId: "g1_B_L2_cycle_format_replay",
    sellClientOrderId: clientOrderId,
    buyQuote: 10.6,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 0.4,
    closedAt: 2,
  };
  assert.equal(store.applyTerminalSellConsequence(state, cycle), true);
  assert.equal(
    store.applyTerminalSellConsequence(
      {
        ...state,
        executedQty: "0.00020000",
        cummulativeQuoteQty: "11.00000000",
      },
      {
        ...cycle,
        qty: "0.00020000",
      },
    ),
    false,
  );
  store.close();
});

test("terminal BUY replay rejects a pre-existing non-equivalent obligation", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_pending_replay";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 11);
  store.addPendingPair({
    sourceClientOrderId: clientOrderId,
    originClientOrderId: clientOrderId,
    symbol: "BTCUSDT",
    side: "SELL",
    level: 4,
    generation: 1,
    qty: "0.00010",
    costBasisQuote: 5.3,
    createdAt: 1,
  });

  assert.throws(
    () =>
      store.applyOrderStateWithPendingPair(
        {
          clientOrderId,
          status: "FILLED",
          executedQty: "0.00020",
          cummulativeQuoteQty: "10.60",
        },
        {
          sourceClientOrderId: clientOrderId,
          originClientOrderId: clientOrderId,
          symbol: "BTCUSDT",
          side: "SELL",
          level: 4,
          generation: 1,
          qty: "0.00020",
          costBasisQuote: 10.6,
          createdAt: 2,
        },
      ),
    /non-equivalent inventory obligation/,
  );
  assert.equal(store.getOrder(clientOrderId)!.status, "NEW", "the mismatch rolls terminal state back");
  store.close();
});

test("terminal BUY equivalent replay returns false instead of claiming a new consequence", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_pending_equivalent";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 12);
  const pending = {
    sourceClientOrderId: clientOrderId,
    originClientOrderId: clientOrderId,
    symbol: "BTCUSDT",
    side: "SELL" as const,
    level: 4,
    generation: 1,
    qty: "0.00020",
    costBasisQuote: 10.6,
    createdAt: 2,
  };
  const state = {
    clientOrderId,
    status: "FILLED" as const,
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  };

  assert.equal(store.applyOrderStateWithPendingPair(state, pending), true);
  assert.equal(
    store.applyOrderStateWithPendingPair(state, {
      ...pending,
      level: 5,
      generation: 2,
    }),
    false,
  );
  store.close();
});

test("an unplaced obligation replay treats level, generation, and formatting as informational", () => {
  const store = freshStore();
  const pending = {
    sourceClientOrderId: "g1_B_L3_pending_metadata",
    originClientOrderId: "g1_B_L3_pending_metadata",
    symbol: "BTCUSDT",
    side: "SELL" as const,
    level: 4,
    generation: 1,
    qty: "0.00020",
    dustQty: "0",
    costBasisQuote: 10.6,
    createdAt: 1,
  };
  assert.equal(store.addPendingPair(pending), true);
  assert.equal(
    store.addPendingPair({
      ...pending,
      level: 8,
      generation: 2,
      qty: "0.00020000",
      dustQty: "0.00000000",
      replacementClientOrderId: "g2_S_L8_write_ahead",
    }),
    false,
  );
  store.close();
});

test("terminal BUY replay is benign after its successor obligation was settled", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_pending_settled";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 13);
  const pending = {
    sourceClientOrderId: clientOrderId,
    originClientOrderId: clientOrderId,
    symbol: "BTCUSDT",
    side: "SELL" as const,
    level: 4,
    generation: 1,
    qty: "0.00019",
    dustQty: "0.00001",
    costBasisQuote: 10.6,
    createdAt: 2,
  };
  const state = {
    clientOrderId,
    status: "FILLED" as const,
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  };
  assert.equal(store.applyOrderStateWithPendingPair(state, pending), true);
  const obligation = store.pendingPairs("BTCUSDT")[0]!;
  const replacement = "g1_S_L5_pending_settled";
  store.setPendingPairReplacement(obligation.id, replacement);
  store.recordPendingNew({
    ...BASE,
    clientOrderId: replacement,
    side: "SELL",
    level: 5,
    price: "55000.00",
    origQty: "0.00019",
    pairClientOrderId: clientOrderId,
  });
  store.ackOrderAndLinkPair(replacement, 14, clientOrderId);
  store.settlePendingPair(obligation.id);

  assert.equal(store.pendingPairs("BTCUSDT")[0]?.qty, "0", "only the settled dust row survives");
  assert.equal(store.applyOrderStateWithPendingPair(state, pending), false);
  store.close();
});

test("resolving a SELL fee gap does not add sell commission to its unsold remainder", () => {
  const store = freshStore();
  const sellId = "g1_S_L4_partial_fee";
  store.recordPendingNew({
    ...BASE,
    clientOrderId: sellId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
  });
  store.ackOrder(sellId, 31);
  store.applyTerminalSellConsequence(
    {
      clientOrderId: sellId,
      status: "CANCELED",
      executedQty: "0.00010",
      cummulativeQuoteQty: "5.40",
    },
    {
      symbol: "BTCUSDT",
      environment: "testnet",
      generation: 1,
      level: 4,
      qty: "0.00010",
      buyClientOrderId: "unknown",
      sellClientOrderId: sellId,
      buyQuote: 5.3,
      sellQuote: 5.4,
      feeQuote: 0,
      pnlQuote: 0.1,
      closedAt: 2,
    },
    {
      sourceClientOrderId: sellId,
      originClientOrderId: sellId,
      symbol: "BTCUSDT",
      side: "SELL",
      level: 4,
      generation: 1,
      qty: "0.00010",
      costBasisQuote: 5.3,
      createdAt: 2,
    },
  );
  store.recordFeeGap({
    dedupeKey: "partial-sell-fee",
    symbol: "BTCUSDT",
    clientOrderId: sellId,
    exchangeOrderId: 31,
    tradeId: null,
    evidenceIdentity: "31:fee",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing SELL fee",
    rawPayload: "{}",
  });

  store.resolveFeeGap("partial-sell-fee", JSON.stringify({ feeQuote: 0.01, feeBase: 0 }));

  assert.equal(store.allCycles()[0]!.feeQuote, 0.01);
  assert.ok(Math.abs(store.allCycles()[0]!.pnlQuote - 0.09) < 1e-12);
  assert.equal(store.pendingPairs("BTCUSDT")[0]!.costBasisQuote, 5.3);
  store.close();
});

test("represented base does not double-count a linked resting SELL or an unacked SELL", () => {
  const store = freshStore();
  store.assertLedgerEnvironment("testnet");
  const buyId = "g1_B_L3_linked_representation";
  store.recordPendingNew({ ...BASE, clientOrderId: buyId });
  store.ackOrder(buyId, 20);
  store.applyOrderStateWithPendingPair(
    {
      clientOrderId: buyId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "10.60",
    },
    {
      sourceClientOrderId: buyId,
      originClientOrderId: buyId,
      symbol: "BTCUSDT",
      side: "SELL",
      level: 4,
      generation: 1,
      qty: "0.00020",
      costBasisQuote: 10.6,
      createdAt: 1,
    },
  );
  const pending = store.pendingPairs("BTCUSDT")[0]!;
  const sellId = "g1_S_L4_linked_representation";
  store.setPendingPairReplacement(pending.id, sellId);
  store.recordPendingNew({
    ...BASE,
    clientOrderId: sellId,
    side: "SELL",
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: buyId,
  });
  assert.equal(
    store.representedBaseQty("BTCUSDT", "testnet"),
    0.0002,
    "PENDING_NEW remains represented by its obligation",
  );
  store.ackOrderAndLinkPair(sellId, 21, buyId);
  assert.equal(
    store.representedBaseQty("BTCUSDT", "testnet"),
    0.0002,
    "NEW replacement owns the quantity exactly once",
  );
  store.close();
});

test("BUY fee resolution updates only the obligation uniquely sourced by that BUY", () => {
  const store = freshStore();
  const buyId = "g1_B_L3_fee_source";
  store.recordPendingNew({ ...BASE, clientOrderId: buyId, origQty: "0.00020" });
  store.applyOrderState({
    clientOrderId: buyId,
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  store.addPendingPair({
    sourceClientOrderId: buyId,
    originClientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "SELL",
    level: 4,
    generation: 1,
    qty: "0",
    dustQty: "0.00001",
    costBasisQuote: 0.53,
    createdAt: 1,
  });
  store.addPendingPair({
    sourceClientOrderId: "g1_S_L4_fee_source",
    originClientOrderId: buyId,
    symbol: "BTCUSDT",
    side: "SELL",
    level: 4,
    generation: 1,
    qty: "0.00005",
    costBasisQuote: 2.65,
    createdAt: 2,
  });
  store.recordFeeGap({
    dedupeKey: "fee-source-gap",
    symbol: "BTCUSDT",
    clientOrderId: buyId,
    exchangeOrderId: 30,
    tradeId: null,
    evidenceIdentity: "30:fee",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing BUY fee",
    rawPayload: "{}",
  });
  store.resolveFeeGap("fee-source-gap", JSON.stringify({ feeQuote: 0.02, feeBase: 0 }));
  const bySource = new Map(store.pendingPairs("BTCUSDT").map((row) => [row.sourceClientOrderId, row]));
  assert.equal(bySource.get("g1_S_L4_fee_source")!.costBasisQuote, 2.65);
  assert.ok(bySource.get(buyId)!.costBasisQuote > 0.53);
  store.close();
});

test("a pending deferred consequence is a fee-integrity issue even after its gaps resolve", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_orphan";
  store.recordPendingNew({ ...BASE, clientOrderId });
  const gap = store.recordFeeGap({
    dedupeKey: "gap-orphan",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 70,
    tradeId: null,
    evidenceIdentity: "70:filled",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
  });
  store.deferConsequence({
    dedupeKey: "deferred-orphan",
    clientOrderId,
    consequenceKind: "BUY_PAIR",
    terminalState: JSON.stringify({
      clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "10.60",
      exchangeOrderId: 70,
    }),
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
    buyClientOrderId: clientOrderId,
    buyCostSnapshot: "{}",
    gapKeys: [gap.dedupeKey],
    consequencePayload: "{}",
  });

  (
    store as unknown as {
      resolveFeeGap: (dedupeKey: string, payload: string) => boolean;
    }
  ).resolveFeeGap(gap.dedupeKey, JSON.stringify({ alreadyApplied: true }));

  assert.equal(store.hasOpenFeeGaps(), false);
  assert.equal(
    (store as unknown as { hasFeeIntegrityIssues: () => boolean }).hasFeeIntegrityIssues(),
    true,
    "PENDING deferral must keep trading paused",
  );
  store.close();
});

test("fee-gap resolution atomically resolves evidence and applies a deferred BUY consequence", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_resolve";
  store.recordPendingNew({ ...BASE, clientOrderId });
  store.ackOrder(clientOrderId, 60);
  const gap = store.recordFeeGap({
    dedupeKey: "gap-resolve",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: 60,
    tradeId: null,
    evidenceIdentity: "60:filled",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
    now: 10,
  });
  const deferred = store.deferConsequence({
    dedupeKey: "deferred-resolve",
    clientOrderId,
    consequenceKind: "BUY_PAIR",
    terminalState: JSON.stringify({
      clientOrderId,
      status: "FILLED",
      executedQty: "0.00020",
      cummulativeQuoteQty: "10.6",
      exchangeOrderId: 60,
      now: 20,
    }),
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.6",
    buyClientOrderId: clientOrderId,
    buyCostSnapshot: "{}",
    gapKeys: [gap.dedupeKey],
    consequencePayload: "{}",
    now: 10,
  });

  assert.equal(
    store.resolveDeferredConsequence({
      id: deferred.id,
      resolutions: [{ dedupeKey: gap.dedupeKey, payload: JSON.stringify({ feeQuote: 0.01, feeBase: 0 }) }],
      state: {
        clientOrderId,
        status: "FILLED",
        executedQty: "0.00020",
        cummulativeQuoteQty: "10.6",
        exchangeOrderId: 60,
        now: 20,
      },
      pending: {
        sourceClientOrderId: clientOrderId,
        originClientOrderId: clientOrderId,
        symbol: "BTCUSDT",
        side: "SELL",
        level: 4,
        generation: 1,
        qty: "0.00020",
        costBasisQuote: 10.61,
        createdAt: 20,
      },
      now: 20,
    }),
    true,
  );

  assert.equal(store.feeGaps()[0]!.status, "RESOLVED");
  assert.equal(store.deferredConsequences()[0]!.status, "APPLIED");
  assert.equal(store.getOrder(clientOrderId)!.status, "FILLED");
  assert.equal(store.getOrder(clientOrderId)!.feeQuote, 0.01);
  assert.equal(store.pendingPairs("BTCUSDT").length, 1);
  store.close();
});

test("a failed deferred resolution rolls its fee-gap updates back", () => {
  const store = freshStore();
  const clientOrderId = "g1_B_L3_resolve_fail";
  store.recordPendingNew({ ...BASE, clientOrderId });
  const gap = store.recordFeeGap({
    dedupeKey: "gap-resolve-fail",
    symbol: "BTCUSDT",
    clientOrderId,
    exchangeOrderId: null,
    tradeId: null,
    evidenceIdentity: "bad",
    kind: "missing_trades",
    severity: "fatal",
    message: "missing",
    rawPayload: "{}",
  });
  const deferred = store.deferConsequence({
    dedupeKey: "deferred-resolve-fail",
    clientOrderId,
    consequenceKind: "BUY_PAIR",
    terminalState: "{}",
    executedQty: "1",
    cummulativeQuoteQty: "1",
    buyClientOrderId: clientOrderId,
    buyCostSnapshot: "{}",
    gapKeys: [gap.dedupeKey],
    consequencePayload: "{}",
  });

  assert.throws(
    () =>
      store.resolveDeferredConsequence({
        id: deferred.id,
        resolutions: [{ dedupeKey: gap.dedupeKey, payload: JSON.stringify({ feeQuote: -1 }) }],
        state: { clientOrderId, status: "FILLED", executedQty: "1", cummulativeQuoteQty: "1" },
        pending: {
          originClientOrderId: clientOrderId,
          symbol: "BTCUSDT",
          side: "SELL",
          level: 4,
          generation: 1,
          qty: "1",
          costBasisQuote: 1,
          createdAt: 1,
        },
      }),
    /invalid fee resolution/,
  );
  assert.equal(store.feeGaps()[0]!.status, "OPEN");
  assert.equal(store.deferredConsequences()[0]!.status, "PENDING");
  assert.equal(store.getOrder(clientOrderId)!.status, "PENDING_NEW");
  store.close();
});

test("unvalued cycles remain visible but are excluded from realized totals", () => {
  const store = freshStore();
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 3,
    qty: "1",
    buyClientOrderId: "buy",
    sellClientOrderId: "sell-unvalued",
    buyQuote: 10,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 1,
    unvalued: 1,
    closedAt: 1,
  });
  assert.equal(store.allCycles().length, 1);
  assert.equal(store.unvaluedCycles().length, 1);
  assert.deepEqual(store.realizedSince(0), { pnlQuote: 0, cycles: 0 });
  store.close();
});

test("terminal SELL inventory remains exactly-once across all five placement kill windows", async (t) => {
  const make = () => {
    const path = join(mkdtempSync(join(tmpdir(), "gridbot-kill-window-")), "state.db");
    const store = new GridStore(path);
    store.recordPendingNew({
      clientOrderId: "g1_S_L3_source",
      symbol: "BTCUSDT",
      side: "SELL",
      generation: 1,
      level: 3,
      price: "53000.00",
      origQty: "0.00020",
      pairClientOrderId: "g1_B_L2_origin",
    });
    store.ackOrder("g1_S_L3_source", 10);
    return { path, store };
  };
  const consequence = (store: GridStore) =>
    store.applyTerminalSellConsequence(
      {
        clientOrderId: "g1_S_L3_source",
        status: "CANCELED",
        executedQty: "0.00015",
        cummulativeQuoteQty: "7.95",
        exchangeOrderId: 10,
        now: 100,
      },
      {
        symbol: "BTCUSDT",
        environment: "testnet",
        generation: 1,
        level: 3,
        qty: "0.00015",
        buyClientOrderId: "g1_B_L2_origin",
        sellClientOrderId: "g1_S_L3_source",
        buyQuote: 7.5,
        sellQuote: 7.95,
        feeQuote: 0,
        pnlQuote: 0.45,
        closedAt: 100,
      },
      {
        sourceClientOrderId: "g1_S_L3_source",
        originClientOrderId: "g1_B_L2_origin",
        symbol: "BTCUSDT",
        side: "SELL",
        level: 3,
        generation: 1,
        qty: "0.00005",
        dustQty: "0",
        costBasisQuote: 2.5,
        createdAt: 100,
      },
    );
  const accounted = (store: GridStore): number => {
    const sold = store.allCycles().reduce((sum, c) => sum + Number(c.qty), 0);
    const resting = store
      .openOrders()
      .filter((o) => o.side === "SELL" && o.status !== "PENDING_NEW")
      .reduce((sum, o) => sum + Number(o.origQty) - Number(o.executedQty), 0);
    const obligated = store.pendingPairs().reduce((sum, p) => {
      const replacement = p.replacementClientOrderId ? store.getOrder(p.replacementClientOrderId) : undefined;
      const linked = replacement?.status === "NEW" || replacement?.status === "PARTIALLY_FILLED";
      return sum + (linked ? 0 : Number(p.qty)) + Number(p.dustQty);
    }, 0);
    return Math.round((sold + resting + obligated) * 1e12) / 1e12;
  };
  const reopen = (path: string, store: GridStore) => {
    store.close();
    return new GridStore(path);
  };

  await t.test("before the consequence transaction", () => {
    const x = make();
    const restarted = reopen(x.path, x.store);
    assert.equal(accounted(restarted), 0.0002);
    restarted.close();
  });

  await t.test("after commit, before REST", () => {
    const x = make();
    assert.equal(consequence(x.store), true);
    assert.equal(consequence(x.store), false, "an equivalent ignored cycle insert propagates as replay");
    const restarted = reopen(x.path, x.store);
    assert.equal(accounted(restarted), 0.0002);
    assert.equal(restarted.allCycles().length, 1);
    assert.equal(restarted.pendingPairs().length, 1);
    restarted.close();
  });

  for (const accepted of [false, true]) {
    await t.test(
      accepted ? "after exchange acceptance, before local ack" : "after PENDING_NEW, before REST",
      () => {
        const x = make();
        consequence(x.store);
        const obligation = x.store.pendingPairs()[0]!;
        x.store.transaction(() => {
          x.store.recordPendingNew({
            clientOrderId: "g1_S_L3_replacement",
            symbol: "BTCUSDT",
            side: "SELL",
            generation: 1,
            level: 3,
            price: "53000.00",
            origQty: "0.00005",
            pairClientOrderId: "g1_B_L2_origin",
          });
          x.store.setPendingPairReplacement(obligation.id, "g1_S_L3_replacement");
        });
        const restarted = reopen(x.path, x.store);
        assert.equal(accounted(restarted), 0.0002);
        assert.equal(restarted.pendingPairs()[0]!.replacementClientOrderId, "g1_S_L3_replacement");
        assert.equal(restarted.openOrders().filter((o) => o.status === "PENDING_NEW").length, 1);
        restarted.close();
      },
    );
  }

  await t.test("after linking, before obligation cleanup", () => {
    const x = make();
    consequence(x.store);
    const obligation = x.store.pendingPairs()[0]!;
    x.store.transaction(() => {
      x.store.recordPendingNew({
        clientOrderId: "g1_S_L3_replacement",
        symbol: "BTCUSDT",
        side: "SELL",
        generation: 1,
        level: 3,
        price: "53000.00",
        origQty: "0.00005",
        pairClientOrderId: "g1_B_L2_origin",
      });
      x.store.setPendingPairReplacement(obligation.id, "g1_S_L3_replacement");
    });
    x.store.ackOrderAndLinkPair("g1_S_L3_replacement", 11, "g1_B_L2_origin", 200);
    const restarted = reopen(x.path, x.store);
    assert.equal(
      accounted(restarted),
      0.0002,
      "linked order replaces, rather than duplicates, obligation qty",
    );
    assert.equal(restarted.pendingPairs().length, 1, "cleanup may safely happen after linking");
    restarted.settlePendingPair(obligation.id);
    assert.equal(restarted.pendingPairs().length, 0);
    assert.equal(accounted(restarted), 0.0002);
    restarted.close();
  });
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

test("migration refuses duplicate cycle consequences instead of deleting financial history", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-dirty-cycle-")), "dirty.db");
  const store = new GridStore(path);
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 3,
    qty: "1",
    buyClientOrderId: "buy",
    sellClientOrderId: "duplicate-sell",
    buyQuote: 10,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 1,
    closedAt: 1,
  });
  store.close();
  const raw = new Database(path);
  raw.exec(`
    DROP INDEX uq_cycles_sell;
    INSERT INTO cycles
      (symbol, environment, generation, level, qty, buyClientOrderId, sellClientOrderId,
       buyQuote, sellQuote, feeQuote, pnlQuote, closedAt)
    SELECT symbol, environment, generation, level, qty, buyClientOrderId, sellClientOrderId,
           buyQuote, sellQuote, feeQuote, pnlQuote, closedAt
    FROM cycles LIMIT 1;
  `);
  raw.close();
  assert.throws(
    () => new GridStore(path),
    /migration refused: 2 cycles share sellClientOrderId duplicate-sell/,
  );
});

test("migration refuses duplicate obligation sources instead of guessing which inventory row is real", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-dirty-obligation-")), "dirty.db");
  const store = new GridStore(path);
  store.addPendingPair({
    sourceClientOrderId: "duplicate-source",
    originClientOrderId: "buy",
    symbol: "BTCUSDT",
    side: "SELL",
    level: 3,
    generation: 1,
    qty: "1",
    costBasisQuote: 10,
    createdAt: 1,
  });
  store.close();
  const raw = new Database(path);
  raw.exec(`
    DROP INDEX uq_pending_pairs_source;
    INSERT INTO pending_pairs
      (sourceClientOrderId, originClientOrderId, symbol, side, level, generation, qty, dustQty,
       replacementClientOrderId, costBasisQuote, createdAt, alerted)
    SELECT sourceClientOrderId, originClientOrderId, symbol, side, level, generation, qty, dustQty,
           replacementClientOrderId, costBasisQuote, createdAt, alerted
    FROM pending_pairs LIMIT 1;
  `);
  raw.close();
  assert.throws(
    () => new GridStore(path),
    /migration refused: 2 inventory obligations share sourceClientOrderId duplicate-source/,
  );
});

test("migration refuses duplicate pending deferrals instead of deleting fee evidence", () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-dirty-deferral-")), "dirty.db");
  const store = new GridStore(path);
  store.recordPendingNew({ ...BASE, clientOrderId: "deferred-order" });
  store.recordFeeGap({
    dedupeKey: "dirty-gap",
    symbol: "BTCUSDT",
    clientOrderId: "deferred-order",
    exchangeOrderId: null,
    tradeId: null,
    evidenceIdentity: "dirty",
    kind: "missing_trades",
    severity: "fatal",
    message: "dirty",
    rawPayload: "{}",
  });
  store.deferConsequence({
    dedupeKey: "dirty-deferral-1",
    clientOrderId: "deferred-order",
    consequenceKind: "BUY_PAIR",
    terminalState: "{}",
    executedQty: "1",
    cummulativeQuoteQty: "1",
    buyClientOrderId: "deferred-order",
    buyCostSnapshot: "{}",
    gapKeys: ["dirty-gap"],
    consequencePayload: "{}",
  });
  store.close();
  const raw = new Database(path);
  raw.exec(`
    DROP INDEX uq_deferred_pending_order;
    INSERT INTO deferred_consequences
      (dedupeKey, clientOrderId, consequenceKind, terminalState, executedQty,
       cummulativeQuoteQty, buyClientOrderId, buyCostSnapshot, gapKeys,
       consequencePayload, status, createdAt)
    SELECT 'dirty-deferral-2', clientOrderId, consequenceKind, terminalState, executedQty,
           cummulativeQuoteQty, buyClientOrderId, buyCostSnapshot, gapKeys,
           consequencePayload, status, createdAt
    FROM deferred_consequences LIMIT 1;
  `);
  raw.close();
  assert.throws(
    () => new GridStore(path),
    /migration refused: 2 pending deferred consequences share order deferred-order/,
  );
});

test("authorized ledgers refuse client-order-id collisions instead of choosing precedence", () => {
  const store = freshStore();
  store.recordPendingDisposal({
    clientOrderId: "collision-id",
    planId: "rotation-1",
    symbol: "BTCUSDT",
    qty: "0.001",
    price: "50000.00",
  });
  assert.throws(
    () =>
      store.recordPendingNew({
        clientOrderId: "collision-id",
        symbol: "BTCUSDT",
        side: "BUY",
        generation: 1,
        level: 1,
        price: "50000.00",
        origQty: "0.001",
      }),
    /authorized-ledger collision/i,
  );
  assert.equal(store.getAuthorizedOrder("collision-id")?.kind, "disposal");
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
  store.deleteMeta("generation");
  assert.equal(store.getMeta("generation"), undefined);
  assert.equal(store.getMeta("missing"), undefined);
  for (let i = 1; i <= 15; i++) store.addEvent("fill", `event ${i}`, i);
  const recent = store.recentEvents(10);
  assert.equal(recent.length, 10);
  assert.equal(recent[0]!.message, "event 15", "newest first");
  store.close();
});

test("a ledger written by a newer build is refused, not silently downgraded", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gridbot-schema-")), "test.db");
  const store = new GridStore(dbPath);
  store.setMeta("schemaVersion", String(REQUIRED_SCHEMA_VERSION + 1));
  store.close();

  // Before this guard the marker was written on every open and never read, so a
  // future ledger was re-stamped downward and used with columns this build does
  // not understand.
  assert.throws(() => new GridStore(dbPath), /newer than this build understands/);
});

test("a daily_stats row written without an end-of-day mark stays NULL, not 0", () => {
  const store = freshStore();
  const stats = {
    cycles: 1,
    grossQuote: 1,
    feeQuote: 0,
    netQuote: 1,
    medianCycleMin: null,
    medianFillLatencyMin: null,
    gateRedPct: 0,
    outOfRangePct: 0,
    inventoryPctTW: 0,
    inventoryDrawdownQuote: 0,
    zigzagReversals: 0,
    captureRatio: null,
  };
  // No inventoryMtmQuote at all — the shape a pre-22.1 caller writes.
  store.upsertDailyStats({ day: "2026-09-01", generation: 1, symbol: "BTCUSDT", stats, now: 1 });
  assert.equal(store.listDailyStats()[0]!["inventoryMtmQuote"], null);

  // An explicit null is preserved too, and a real mark round-trips.
  store.upsertDailyStats({
    day: "2026-09-02",
    generation: 1,
    symbol: "BTCUSDT",
    stats: { ...stats, inventoryMtmQuote: null },
    now: 1,
  });
  store.upsertDailyStats({
    day: "2026-09-03",
    generation: 1,
    symbol: "BTCUSDT",
    stats: { ...stats, inventoryMtmQuote: -42.5 },
    now: 1,
  });
  const rows = store.listDailyStats();
  assert.equal(rows[1]!["inventoryMtmQuote"], null);
  assert.equal(rows[2]!["inventoryMtmQuote"], -42.5);
  store.close();
});

test("the inventoryMtmQuote migration leaves existing rows NULL", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-state-"));
  const path = join(dir, "old.db");
  // Build the pre-22.1 shape by hand, populate it, then let GridStore migrate.
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE daily_stats (
      day TEXT NOT NULL, generation INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'live', symbol TEXT NOT NULL,
      cycles INTEGER NOT NULL, grossQuote REAL NOT NULL, feeQuote REAL NOT NULL,
      netQuote REAL NOT NULL, medianCycleMin REAL, medianFillLatencyMin REAL,
      gateRedPct REAL NOT NULL, outOfRangePct REAL NOT NULL,
      inventoryPctTW REAL NOT NULL, inventoryDrawdownQuote REAL NOT NULL,
      zigzagReversals INTEGER NOT NULL, captureRatio REAL, computedAt INTEGER NOT NULL,
      PRIMARY KEY (day, generation, source)
    )`);
  legacy
    .prepare(
      `INSERT INTO daily_stats VALUES ('2026-08-01', 1, 'live', 'BTCUSDT', 1, 1, 0, 1, NULL, NULL, 0, 0, 0, 0, 0, NULL, 1)`,
    )
    .run();
  legacy.close();

  const store = new GridStore(path);
  const row = store.listDailyStats()[0]!;
  assert.equal(row["day"], "2026-08-01");
  assert.equal(row["inventoryMtmQuote"], null, "a pre-migration day is unknown, never flat");
  store.close();
});

test("a generation start price is written once and never updated", () => {
  const store = freshStore();
  const row = {
    generation: 4,
    symbol: "BTCUSDT",
    environment: "testnet",
    startedAt: 1_000,
    entryPrice: "61000.00",
  };
  assert.equal(store.recordGenerationStart(row), true);
  assert.equal(store.recordGenerationStart({ ...row, startedAt: 2_000, entryPrice: "99999.00" }), false);
  assert.deepEqual(store.generationStart(4, "BTCUSDT", "testnet"), row);

  // Different generation, symbol or environment is a different row.
  assert.equal(store.recordGenerationStart({ ...row, generation: 5 }), true);
  assert.equal(store.recordGenerationStart({ ...row, symbol: "LINKUSDT" }), true);
  assert.equal(store.recordGenerationStart({ ...row, environment: "live" }), true);
  assert.equal(store.generationStart(4, "BTCUSDT", "live")?.environment, "live");
  assert.equal(store.generationStart(9, "BTCUSDT", "testnet"), null);
  store.close();
});
