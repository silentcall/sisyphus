import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildConfig, configFingerprint } from "./config.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import {
  assertMigrationStartupReady,
  runLedgerStamp,
  runMigrationExport,
  runMigrationRestore,
  type MigrationExchange,
} from "./migration.js";
import type { ExchangeOrder } from "./reconcile.js";
import { GridStore, ledgerEnvironment } from "./state.js";

const T0 = Date.UTC(2026, 7, 14, 3, 0, 0);
const CONFIG = buildConfig({ lowerBound: 50_000, upperBound: 60_000 });
const MIGRATION_CONFIG = {
  configFingerprint: configFingerprint(CONFIG),
  geometry: {
    lowerBound: CONFIG.lowerBound,
    upperBound: CONFIG.upperBound,
    numGrids: CONFIG.numGrids,
  },
} as const;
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
const LEVELS = ["50000.00", "51000.00", "52000.00", "53000.00", "54000.00", "55000.00"];

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "gridbot-migration-"));
}

function order(
  over: Partial<ExchangeOrder> & Pick<ExchangeOrder, "clientOrderId" | "orderId" | "side">,
): ExchangeOrder {
  return {
    symbol: "BTCUSDT",
    price: over.side === "SELL" ? "55000.00" : "50000.00",
    origQty: "0.00020",
    executedQty: "0",
    cummulativeQuoteQty: "0",
    status: "NEW",
    ...over,
  };
}

class ReadOnlyExchange implements MigrationExchange {
  open: ExchangeOrder[] = [];
  byId = new Map<string, ExchangeOrder>();
  placements: { clientOrderId: string; time: number }[] = [];
  calls: string[] = [];

  async openOrders(): Promise<ExchangeOrder[]> {
    this.calls.push("openOrders");
    return this.open;
  }

  async queryOrder(clientOrderId: string): Promise<ExchangeOrder | null> {
    this.calls.push(`query:${clientOrderId}`);
    return this.byId.get(clientOrderId) ?? null;
  }

  async tradesForOrder(_symbol: string, orderId: number) {
    this.calls.push(`trades:${orderId}`);
    return [];
  }

  async placementActivitySince(_symbol: string, _since: number) {
    this.calls.push("placementActivitySince");
    return this.placements;
  }
}

function seedStoppedHost(dbPath: string): { buy: ExchangeOrder; sell: ExchangeOrder } {
  const store = new GridStore(dbPath);
  store.assertLedgerEnvironment(ledgerEnvironment(CONFIG));
  store.recordPendingNew({
    clientOrderId: "g0_B_L1_filled",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 0,
    level: 1,
    price: "50000.00",
    origQty: "0.00020",
    now: T0 - 3_000,
  });
  store.ackOrder("g0_B_L1_filled", 100, T0 - 2_900);
  store.applyOrderState({
    clientOrderId: "g0_B_L1_filled",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10",
    exchangeOrderId: 100,
    now: T0 - 2_800,
  });
  store.recordPendingNew({
    clientOrderId: "g1_B_L1_seedbuy",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 1,
    price: "50000.00",
    origQty: "0.00020",
    now: T0 - 2_000,
  });
  store.ackOrder("g1_B_L1_seedbuy", 101, T0 - 1_900);
  store.recordPendingNew({
    clientOrderId: "g1_S_L2_protect",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 2,
    price: "55000.00",
    origQty: "0.00020",
    pairClientOrderId: "g0_B_L1_filled",
    now: T0 - 1_000,
  });
  store.ackOrderAndLinkPair("g1_S_L2_protect", 102, "g0_B_L1_filled", T0 - 900);
  store.close();
  return {
    buy: order({ clientOrderId: "g1_B_L1_seedbuy", orderId: 101, side: "BUY", price: "50000.00" }),
    sell: order({ clientOrderId: "g1_S_L2_protect", orderId: 102, side: "SELL", price: "55000.00" }),
  };
}

async function exportedFixture() {
  const dir = freshDir();
  const source = join(dir, "old", "gridbot.db");
  const snapshot = join(dir, "transfer.db");
  const destination = join(dir, "new", "gridbot.db");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, "old"));
  mkdirSync(join(dir, "new"));
  const exchangeOrders = seedStoppedHost(source);
  await runMigrationExport({
    ...MIGRATION_CONFIG,
    dbPath: source,
    snapshotPath: snapshot,
    symbol: "BTCUSDT",
    now: () => T0,
    transferId: "transfer-test-001",
  });
  return { dir, source, snapshot, destination, ...exchangeOrders };
}

test("migration export takes the database lock and fails loudly while the engine may be active", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "gridbot.db");
  new GridStore(dbPath).close();
  const held = acquireDatabaseLock(dbPath);
  try {
    await assert.rejects(
      runMigrationExport({
        ...MIGRATION_CONFIG,
        dbPath,
        snapshotPath: join(dir, "transfer.db"),
        symbol: "BTCUSDT",
        now: () => T0,
        transferId: "blocked-export",
      }),
      /database lock is already held/,
    );
    assert.equal(existsSync(join(dir, "transfer.db")), false);
  } finally {
    held.release();
  }
});

test("a failed export removes its partial seal and releases the source lock", async () => {
  const dir = freshDir();
  const dbPath = join(dir, "gridbot.db");
  const snapshotPath = join(dir, "transfer.db");
  new GridStore(dbPath).close();
  await assert.rejects(
    runMigrationExport({
      ...MIGRATION_CONFIG,
      dbPath,
      snapshotPath,
      symbol: "BTCUSDT",
      now: () => T0,
      transferId: "failed-export",
      verify: () => {
        throw new Error("injected verification failure");
      },
    }),
    /injected verification failure/,
  );
  assert.equal(existsSync(snapshotPath), false);
  const store = new GridStore(dbPath);
  assert.doesNotThrow(() => assertMigrationStartupReady(store, "BTCUSDT"));
  store.close();
  const lock = acquireDatabaseLock(dbPath);
  lock.release();
});

test("stopped-host export and new-host restore retain and reconcile legitimate open orders without placement", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  exchange.open = [f.buy, f.sell];
  exchange.byId.set(f.buy.clientOrderId, f.buy);
  exchange.byId.set(f.sell.clientOrderId, f.sell);

  const result = await runMigrationRestore({
    ...MIGRATION_CONFIG,
    snapshotPath: f.snapshot,
    dbPath: f.destination,
    symbol: "BTCUSDT",
    exchange,
    filters: FILTERS,
    gridLevels: LEVELS,
    environment: ledgerEnvironment(CONFIG),
    now: () => T0 + 10_000,
  });

  assert.equal(result.report.ok, true);
  assert.deepEqual(result.report.unexplained, []);
  const restored = new GridStore(f.destination);
  assert.deepEqual(
    restored.openOrders().map((row) => row.clientOrderId),
    [f.buy.clientOrderId, f.sell.clientOrderId],
  );
  assert.equal(restored.getOrder("g0_B_L1_filled")?.pairClientOrderId, f.sell.clientOrderId);
  assert.equal(
    restored.representedBaseQty("BTCUSDT", ledgerEnvironment(CONFIG)),
    0.0002,
    "acquired base remains represented exactly once",
  );
  assert.doesNotThrow(() => assertMigrationStartupReady(restored, "BTCUSDT"));
  restored.close();
  assert.deepEqual(
    exchange.calls,
    ["placementActivitySince", "openOrders", "placementActivitySince"],
    "restore has no exchange placement/cancellation capability and retained both resting orders",
  );

  const old = new GridStore(f.source);
  assert.throws(() => assertMigrationStartupReady(old, "BTCUSDT"), /exported.*refusing.*source/i);
  old.close();
});

test("regression: restore refuses destination grid geometry or fingerprint that differs from the export", async () => {
  const f = await exportedFixture();
  const destinationConfig = buildConfig({ lowerBound: 45_000, upperBound: 50_000 });
  const destinationGeometry = {
    lowerBound: destinationConfig.lowerBound,
    upperBound: destinationConfig.upperBound,
    numGrids: destinationConfig.numGrids,
  };

  await assert.rejects(
    runMigrationRestore({
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange: new ReadOnlyExchange(),
      filters: FILTERS,
      gridLevels: ["45000.00", "46000.00", "47000.00", "48000.00", "49000.00", "50000.00"],
      environment: ledgerEnvironment(destinationConfig),
      configFingerprint: configFingerprint(destinationConfig),
      geometry: destinationGeometry,
      now: () => T0 + 10_000,
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(`${MIGRATION_CONFIG.configFingerprint} [50000, 60000] x 10`) &&
      error.message.includes(`${configFingerprint(destinationConfig)} [45000, 50000] x 10`) &&
      /re-range workflow/i.test(error.message),
  );
  assert.equal(existsSync(f.destination), false);
});

test("regression: restoring consumes the exact snapshot and names the host that claimed it", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  exchange.open = [f.buy, f.sell];
  exchange.byId = new Map(exchange.open.map((row) => [row.clientOrderId, row]));
  await runMigrationRestore({
    ...MIGRATION_CONFIG,
    snapshotPath: f.snapshot,
    dbPath: f.destination,
    symbol: "BTCUSDT",
    exchange,
    filters: FILTERS,
    gridLevels: LEVELS,
    environment: ledgerEnvironment(CONFIG),
    claimantId: "destination-a",
    now: () => T0 + 10_000,
  });

  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: join(f.dir, "second", "gridbot.db"),
      symbol: "BTCUSDT",
      exchange,
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      claimantId: "destination-b",
      now: () => T0 + 20_000,
    }),
    (error: unknown) =>
      error instanceof Error &&
      /already claimed by destination-a/i.test(error.message) &&
      /copy made before the claim cannot be detected/i.test(error.message) &&
      /cannot prove another host is not running/i.test(error.message),
  );
});

test("restore refuses an unknown same-symbol exchange order and leaves the target untouched", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  const unknown = order({ clientOrderId: "manual-unknown", orderId: 999, side: "SELL" });
  exchange.open = [f.buy, f.sell, unknown];
  exchange.byId = new Map(exchange.open.map((row) => [row.clientOrderId, row]));

  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange,
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0 + 10_000,
    }),
    /unexplained:\s*manual-unknown/i,
  );
  assert.equal(existsSync(f.destination), false);
});

test("restore refuses when a restored open row cannot be resolved on the exchange", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  exchange.open = [f.buy];
  exchange.byId.set(f.buy.clientOrderId, f.buy);

  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange,
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0 + 10_000,
    }),
    /protect.*exchange has no record/i,
  );
});

test("restore refuses a cloned live identity even when its copied heartbeat is stale", async () => {
  const dir = freshDir();
  const copiedLiveDb = join(dir, "copied-live.db");
  const destination = join(dir, "restored.db");
  const store = new GridStore(copiedLiveDb);
  store.setMeta("enginePid", "4242");
  store.setMeta("heartbeatTs", String(T0 - 86_400_000));
  store.close();

  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: copiedLiveDb,
      dbPath: destination,
      symbol: "BTCUSDT",
      exchange: new ReadOnlyExchange(),
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0,
    }),
    /live database copy|stopped export seal|enginePid/i,
  );
});

test("restore refuses an existing target sidecar instead of deleting possible financial history", async () => {
  const f = await exportedFixture();
  writeFileSync(`${f.destination}-wal`, "unknown prior state");
  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange: new ReadOnlyExchange(),
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0 + 10_000,
    }),
    /stale SQLite sidecar/,
  );
  assert.equal(existsSync(`${f.destination}-wal`), true);
});

test("restore refuses when exchange placement activity is newer than the sealed snapshot", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  exchange.open = [f.buy, f.sell];
  exchange.byId = new Map(exchange.open.map((row) => [row.clientOrderId, row]));
  exchange.placements = [{ clientOrderId: "placed-after-export", time: T0 + 1 }];

  await assert.rejects(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange,
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0 + 10_000,
    }),
    /snapshot predates known placement activity.*placed-after-export/i,
  );
});

test("restore does not categorically refuse authorized protective SELLs", async () => {
  const f = await exportedFixture();
  const exchange = new ReadOnlyExchange();
  exchange.open = [f.buy, f.sell];
  exchange.byId = new Map(exchange.open.map((row) => [row.clientOrderId, row]));
  await assert.doesNotReject(
    runMigrationRestore({
      ...MIGRATION_CONFIG,
      snapshotPath: f.snapshot,
      dbPath: f.destination,
      symbol: "BTCUSDT",
      exchange,
      filters: FILTERS,
      gridLevels: LEVELS,
      environment: ledgerEnvironment(CONFIG),
      now: () => T0 + 10_000,
    }),
  );
});

// ---- declaring an existing ledger's environment (2026-08-16) ----------------
//
// Startup refuses a populated but unstamped database rather than guessing. That
// refusal has to have a way out, or an upgrade strands every existing operator.

function unstampedLedger(): string {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gridbot-stamp-")), "gridbot.db");
  const store = new GridStore(dbPath);
  store.recordPendingNew({
    clientOrderId: "g0_B_L1_seed",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 0,
    level: 1,
    price: "50000.00",
    origQty: "0.00020",
    now: T0,
  });
  store.close();
  return dbPath;
}

test("stamping declares the environment only when the operator types it", async () => {
  const dbPath = unstampedLedger();
  const lines: string[] = [];
  const result = await runLedgerStamp({
    dbPath,
    environment: "testnet",
    confirm: async () => "testnet",
    out: (line) => lines.push(line),
  });
  assert.equal(result.stamped, true);
  const store = new GridStore(dbPath);
  try {
    assert.equal(store.getMeta("ledgerEnvironment"), "testnet");
    // The point of the stamp: startup now accepts this ledger, and only this one.
    store.assertLedgerEnvironment("testnet");
    assert.throws(() => store.assertLedgerEnvironment("live"), /TESTNET.*LIVE|refusing to mix/i);
  } finally {
    store.close();
  }
  assert.ok(
    lines.some((line) => /carry no environment of their own/i.test(line)),
    "it shows the evidence it has",
  );
});

test("a wrong answer aborts and leaves the ledger unstamped", async () => {
  const dbPath = unstampedLedger();
  const result = await runLedgerStamp({
    dbPath,
    environment: "live",
    confirm: async () => "yes",
    out: () => {},
  });
  assert.equal(result.stamped, false);
  const store = new GridStore(dbPath);
  try {
    assert.equal(store.getMeta("ledgerEnvironment"), undefined);
  } finally {
    store.close();
  }
});

test("an already-stamped ledger is never restamped into another environment", async () => {
  const dbPath = unstampedLedger();
  const store = new GridStore(dbPath);
  store.setMeta("ledgerEnvironment", "testnet");
  store.close();
  await assert.rejects(
    runLedgerStamp({ dbPath, environment: "live", confirm: async () => "live", out: () => {} }),
    /already stamped TESTNET/,
  );
});

test("the ledger's own cycles overrule the operator: a testnet ledger cannot be stamped live", async () => {
  const dbPath = unstampedLedger();
  const store = new GridStore(dbPath);
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 0,
    level: 1,
    qty: "0.00020",
    buyClientOrderId: "g0_B_L1_seed",
    sellClientOrderId: "g0_S_L2_seed",
    buyQuote: 10,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 1,
    unvalued: 0,
    closedAt: T0,
  });
  store.close();
  await assert.rejects(
    runLedgerStamp({ dbPath, environment: "live", confirm: async () => "live", out: () => {} }),
    /cycles say TESTNET/,
  );
});

test("a legacy ledger whose cycles predate the environment column can still be stamped", async () => {
  // The additive migration defaults old cycles to 'unknown'. That is the ABSENCE
  // of evidence — reading it as a contradiction made every legacy ledger
  // unstampable while startup refused to run it: a trap with no exit.
  const dbPath = unstampedLedger();
  const store = new GridStore(dbPath);
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "unknown",
    generation: 0,
    level: 1,
    qty: "0.00020",
    buyClientOrderId: "g0_B_L1_seed",
    sellClientOrderId: "g0_S_L2_legacy",
    buyQuote: 10,
    sellQuote: 11,
    feeQuote: 0,
    pnlQuote: 1,
    unvalued: 0,
    closedAt: T0,
  });
  store.close();

  const lines: string[] = [];
  const result = await runLedgerStamp({
    dbPath,
    environment: "testnet",
    confirm: async () => "testnet",
    out: (line) => lines.push(line),
  });
  assert.equal(result.stamped, true);
  assert.ok(lines.some((line) => /predate the environment column/.test(line)));
});

test("a ledger that already mixes environments is refused outright, not stamped", async () => {
  const dbPath = unstampedLedger();
  const store = new GridStore(dbPath);
  for (const [environment, id] of [
    ["testnet", "mix_t"],
    ["live", "mix_l"],
  ] as const) {
    store.recordCycle({
      symbol: "BTCUSDT",
      environment,
      generation: 0,
      level: 1,
      qty: "0.00020",
      buyClientOrderId: "g0_B_L1_seed",
      sellClientOrderId: id,
      buyQuote: 10,
      sellQuote: 11,
      feeQuote: 0,
      pnlQuote: 1,
      unvalued: 0,
      closedAt: T0,
    });
  }
  store.close();

  await assert.rejects(
    runLedgerStamp({ dbPath, environment: "live", confirm: async () => "live", out: () => {} }),
    /already mixes environments/,
  );
});
