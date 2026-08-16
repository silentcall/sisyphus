// Phase 3.1 lift-and-shift. A scheduled online backup is useful for disaster
// recovery, but it is not a migration handoff: this path takes the same OS lock
// as the engine, seals the stopped source, validates exchange activity, and
// reconciles a staging copy before atomically promoting it.

import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { sqliteSnapshot, verifySnapshot } from "./backup.js";
import { BinanceApiError, BinanceRest } from "./binanceRest.js";
import { configFingerprint, loadConfigFile, loadCredentials } from "./config.js";
import { acquireDatabaseLock, type DatabaseLock } from "./exclusiveLock.js";
import { computeGridLevels } from "./grid.js";
import { parseSymbolFilters, type SymbolFilters } from "./exchangeFilters.js";
import {
  formatReconcileReport,
  reconcile,
  type ExchangeOrder,
  type ExchangeTrade,
  type ExchangeView,
  type ReconcileReport,
} from "./reconcile.js";
import { GridStore, ledgerEnvironment, type ActiveLedgerEnvironment } from "./state.js";

const TRANSFER_META = "migrationTransfer";
const TRANSFER_VERSION = 2;

export interface MigrationGeometry {
  lowerBound: number;
  upperBound: number;
  numGrids: number;
}

export interface MigrationTransfer {
  version: 2;
  transferId: string;
  symbol: string;
  state: "exported" | "claimed" | "restored";
  exportedAt: number;
  lastPlacementAt: number | null;
  configFingerprint: string;
  geometry: MigrationGeometry;
  claimedBy?: string;
  claimedAt?: number;
  restoredAt?: number;
}

export interface PlacementActivity {
  clientOrderId: string;
  time: number;
}

export interface MigrationExchange extends ExchangeView {
  /** Exchange-side placements at or after the export cutoff, including orders
   * that are already terminal and therefore absent from openOrders. */
  placementActivitySince(symbol: string, since: number): Promise<PlacementActivity[]>;
}

function parseTransfer(raw: string | undefined): MigrationTransfer | null {
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("invalid migration transfer seal");
  }
  if (typeof value !== "object" || value === null) throw new Error("invalid migration transfer seal");
  const row = value as Partial<MigrationTransfer>;
  if (
    row.version !== TRANSFER_VERSION ||
    typeof row.transferId !== "string" ||
    row.transferId === "" ||
    typeof row.symbol !== "string" ||
    row.symbol === "" ||
    (row.state !== "exported" && row.state !== "claimed" && row.state !== "restored") ||
    typeof row.exportedAt !== "number" ||
    !Number.isSafeInteger(row.exportedAt) ||
    (row.lastPlacementAt !== null &&
      (typeof row.lastPlacementAt !== "number" || !Number.isSafeInteger(row.lastPlacementAt))) ||
    typeof row.configFingerprint !== "string" ||
    row.configFingerprint === "" ||
    typeof row.geometry !== "object" ||
    row.geometry === null ||
    typeof row.geometry.lowerBound !== "number" ||
    typeof row.geometry.upperBound !== "number" ||
    typeof row.geometry.numGrids !== "number" ||
    !Number.isInteger(row.geometry.numGrids) ||
    ((row.state === "claimed" || row.state === "restored") &&
      (typeof row.claimedBy !== "string" ||
        row.claimedBy === "" ||
        typeof row.claimedAt !== "number" ||
        !Number.isSafeInteger(row.claimedAt)))
  ) {
    throw new Error("invalid migration transfer seal");
  }
  return row as MigrationTransfer;
}

function writeTransfer(store: GridStore, transfer: MigrationTransfer): void {
  store.setMeta(TRANSFER_META, JSON.stringify(transfer));
}

/** Normal databases start as before. An exported source is deliberately
 * retired until it is re-exported/restored; this closes the old-host restart
 * half of split brain without trusting a heartbeat timestamp. */
export function assertMigrationStartupReady(store: GridStore, symbol: string): void {
  const transfer = parseTransfer(store.getMeta(TRANSFER_META));
  if (transfer === null) return;
  if (transfer.symbol !== symbol) {
    throw new Error(`migration transfer ${transfer.transferId} belongs to ${transfer.symbol}, not ${symbol}`);
  }
  if (transfer.state === "exported") {
    throw new Error(
      `database was exported as transfer ${transfer.transferId}; refusing to restart the retired source`,
    );
  }
  if (transfer.state === "claimed") {
    throw new Error(
      `database is the claimed snapshot for transfer ${transfer.transferId}; refusing to start an unpromoted migration snapshot`,
    );
  }
}

export interface MigrationExportOptions {
  dbPath: string;
  snapshotPath: string;
  symbol: string;
  configFingerprint: string;
  geometry: MigrationGeometry;
  now?: () => number;
  transferId?: string;
  acquireLock?: (dbPath: string) => DatabaseLock;
  snapshot?: (source: string, destination: string) => Promise<void>;
  verify?: (path: string) => void;
}

export interface MigrationExportResult {
  snapshotPath: string;
  transfer: MigrationTransfer;
}

/** Export only while this process owns the engine's database-relative lock.
 * The seal is written before SQLite copies, so the snapshot and retired source
 * carry the same transfer identity. */
export async function runMigrationExport(opts: MigrationExportOptions): Promise<MigrationExportResult> {
  const dbPath = resolve(opts.dbPath);
  const snapshotPath = resolve(opts.snapshotPath);
  if (dbPath === snapshotPath) throw new Error("migration snapshot must not replace its source database");
  if (existsSync(snapshotPath)) throw new Error(`migration snapshot already exists: ${snapshotPath}`);
  mkdirSync(dirname(snapshotPath), { recursive: true });

  const lock = (opts.acquireLock ?? acquireDatabaseLock)(dbPath);
  let store: GridStore | null = null;
  let oldTransfer: string | undefined;
  let oldEnginePid: string | undefined;
  let sealWritten = false;
  const tempPath = `${snapshotPath}.tmp-${process.pid}`;
  try {
    store = new GridStore(lock.databasePath);
    const sourceStore = store;
    oldTransfer = sourceStore.getMeta(TRANSFER_META);
    oldEnginePid = sourceStore.getMeta("enginePid");
    // Refuse corrupt transfer metadata instead of silently overwriting it.
    parseTransfer(oldTransfer);
    const exportedAt = (opts.now ?? Date.now)();
    const transfer: MigrationTransfer = {
      version: TRANSFER_VERSION,
      transferId: opts.transferId ?? randomUUID(),
      symbol: opts.symbol,
      state: "exported",
      exportedAt,
      lastPlacementAt: sourceStore.latestPlacementAt(opts.symbol),
      configFingerprint: opts.configFingerprint,
      geometry: opts.geometry,
    };
    if (transfer.lastPlacementAt !== null && transfer.lastPlacementAt > exportedAt) {
      throw new Error("latest durable placement is newer than the requested export time");
    }

    // Acquiring the OS lock is the proof that no engine using this database is
    // alive. A PID or heartbeat is not used as negative proof; stale markers
    // can now be removed under the lock before sealing the handoff.
    sourceStore.transaction(() => {
      sourceStore.deleteMeta("enginePid");
      writeTransfer(sourceStore, transfer);
    });
    sealWritten = true;
    await (opts.snapshot ?? sqliteSnapshot)(dbPath, tempPath);
    (opts.verify ?? verifySnapshot)(tempPath);
    renameSync(tempPath, snapshotPath);
    return { snapshotPath, transfer };
  } catch (error) {
    rmSync(tempPath, { force: true });
    // A dirty-schema constructor failure still releases the OS lock without
    // trying to edit financial history. Failures after sealing return the
    // stopped source to its exact pre-export markers.
    if (store !== null && sealWritten) {
      const openStore = store;
      openStore.transaction(() => {
        if (oldTransfer === undefined) openStore.deleteMeta(TRANSFER_META);
        else openStore.setMeta(TRANSFER_META, oldTransfer);
        if (oldEnginePid === undefined) openStore.deleteMeta("enginePid");
        else openStore.setMeta("enginePid", oldEnginePid);
      });
    }
    throw error;
  } finally {
    store?.close();
    lock.release();
  }
}

function claimedSnapshotRefusal(transfer: MigrationTransfer): Error {
  const claimedAt = new Date(transfer.claimedAt!).toISOString();
  return new Error(
    `migration snapshot ${transfer.transferId} was already claimed by ${transfer.claimedBy} at ${claimedAt}; ` +
      "refusing single-use snapshot reuse. This proves only that this snapshot file was claimed; " +
      "a copy made before the claim cannot be detected, and this destination cannot prove another host is not running",
  );
}

function inspectStoppedExport(path: string, symbol: string): MigrationTransfer {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const meta = db
      .prepare("SELECT key, value FROM meta WHERE key IN (?, ?)")
      .all(TRANSFER_META, "enginePid") as { key: string; value: string }[];
    const enginePid = meta.find((row) => row.key === "enginePid")?.value;
    if (enginePid !== undefined) {
      throw new Error(
        `restore refused a live database copy carrying enginePid ${enginePid}; a stale heartbeat is not proof the old engine stopped`,
      );
    }
    const transfer = parseTransfer(meta.find((row) => row.key === TRANSFER_META)?.value);
    if (transfer?.state === "claimed" || transfer?.state === "restored") {
      throw claimedSnapshotRefusal(transfer);
    }
    if (transfer === null || transfer.state !== "exported") {
      throw new Error("restore requires a stopped export seal created by npm run migrate -- export");
    }
    if (transfer.symbol !== symbol) {
      throw new Error(`transfer symbol ${transfer.symbol} does not match configured symbol ${symbol}`);
    }
    if (transfer.lastPlacementAt !== null && transfer.lastPlacementAt > transfer.exportedAt) {
      throw new Error("migration seal says the snapshot predates its own known placement activity");
    }
    return transfer;
  } finally {
    db.close();
  }
}

/** Atomically consume the source snapshot before any asynchronous exchange
 * validation. This prevents two restores that point at this same file. It
 * cannot detect a byte-for-byte copy made before this claim, and therefore is
 * explicitly not proof that another destination or old host is absent. */
function claimStoppedExport(
  path: string,
  symbol: string,
  claimedBy: string,
  claimedAt: number,
): MigrationTransfer {
  const db = new Database(path, { fileMustExist: true });
  try {
    return db.transaction(() => {
      const meta = db
        .prepare("SELECT key, value FROM meta WHERE key IN (?, ?)")
        .all(TRANSFER_META, "enginePid") as { key: string; value: string }[];
      const enginePid = meta.find((row) => row.key === "enginePid")?.value;
      if (enginePid !== undefined) {
        throw new Error(
          `restore refused a live database copy carrying enginePid ${enginePid}; a stale heartbeat is not proof the old engine stopped`,
        );
      }
      const current = parseTransfer(meta.find((row) => row.key === TRANSFER_META)?.value);
      if (current?.state === "claimed" || current?.state === "restored") {
        throw claimedSnapshotRefusal(current);
      }
      if (current === null || current.state !== "exported" || current.symbol !== symbol) {
        throw new Error("restore requires a matching stopped export seal created by npm run migrate -- export");
      }
      const claimed: MigrationTransfer = {
        ...current,
        state: "claimed",
        claimedBy,
        claimedAt,
      };
      db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(JSON.stringify(claimed), TRANSFER_META);
      return claimed;
    }).immediate();
  } finally {
    db.close();
  }
}

function geometryName(geometry: MigrationGeometry): string {
  return `[${geometry.lowerBound}, ${geometry.upperBound}] x ${geometry.numGrids}`;
}

export interface MigrationRestoreOptions {
  snapshotPath: string;
  dbPath: string;
  symbol: string;
  exchange: MigrationExchange;
  filters: SymbolFilters;
  gridLevels: readonly string[];
  configFingerprint: string;
  geometry: MigrationGeometry;
  environment: ActiveLedgerEnvironment;
  now?: () => number;
  acquireLock?: (dbPath: string) => DatabaseLock;
  verify?: (path: string) => void;
  claimantId?: string;
}

export interface MigrationRestoreResult {
  dbPath: string;
  transfer: MigrationTransfer;
  report: ReconcileReport;
}

/** Validate and reconcile a private staging copy. Nothing is placed or
 * cancelled on the exchange, and the destination appears only after every
 * refusal gate is green. */
export async function runMigrationRestore(opts: MigrationRestoreOptions): Promise<MigrationRestoreResult> {
  const snapshotPath = resolve(opts.snapshotPath);
  const dbPath = resolve(opts.dbPath);
  if (snapshotPath === dbPath) throw new Error("restore snapshot and destination must be different files");
  mkdirSync(dirname(dbPath), { recursive: true });
  const assertEmptyDestination = (): void => {
    if (existsSync(dbPath)) {
      throw new Error(
        `restore destination already exists: ${dbPath}; preserve or remove it explicitly first`,
      );
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${dbPath}${suffix}`)) {
        throw new Error(`restore destination has a stale SQLite sidecar: ${dbPath}${suffix}`);
      }
    }
  };
  assertEmptyDestination();

  const lock = (opts.acquireLock ?? acquireDatabaseLock)(dbPath);
  const stagePath = `${dbPath}.restore-${process.pid}.tmp`;
  let store: GridStore | null = null;
  try {
    // Close the exists-check/lock race for every cooperating process.
    assertEmptyDestination();
    (opts.verify ?? verifySnapshot)(snapshotPath);
    const exported = inspectStoppedExport(snapshotPath, opts.symbol);
    const geometryMatches =
      exported.geometry.lowerBound === opts.geometry.lowerBound &&
      exported.geometry.upperBound === opts.geometry.upperBound &&
      exported.geometry.numGrids === opts.geometry.numGrids;
    if (!geometryMatches || exported.configFingerprint !== opts.configFingerprint) {
      throw new Error(
        `migration config mismatch: exported ${exported.configFingerprint} ${geometryName(exported.geometry)}; ` +
          `destination ${opts.configFingerprint} ${geometryName(opts.geometry)}. ` +
          "Migration moves an unchanged grid; use the re-range workflow to change geometry",
      );
    }
    const claimTime = (opts.now ?? Date.now)();
    const transfer = claimStoppedExport(
      snapshotPath,
      opts.symbol,
      opts.claimantId ?? hostname(),
      claimTime,
    );
    const assertNoLaterPlacement = async (): Promise<void> => {
      const later = (await opts.exchange.placementActivitySince(opts.symbol, transfer.exportedAt))
        .filter((activity) => activity.time > transfer.exportedAt)
        .sort((a, b) => a.time - b.time);
      if (later.length > 0) {
        throw new Error(
          `snapshot predates known placement activity: ${later.map((row) => `${row.clientOrderId}@${row.time}`).join(", ")}`,
        );
      }
    };
    await assertNoLaterPlacement();

    copyFileSync(snapshotPath, stagePath);
    store = new GridStore(stagePath);
    const quarantine = store.activeQuarantine(opts.symbol);
    if (quarantine) {
      throw new Error(`restored database has an active quarantine: ${quarantine.reason}`);
    }
    const report = await reconcile(store, opts.exchange, {
      filters: opts.filters,
      gridLevels: opts.gridLevels,
      environment: opts.environment,
      quoteAsset: opts.filters.quoteAsset,
    });
    if (!report.ok) {
      throw new Error(`restore reconciliation refused:\n${formatReconcileReport(report)}`);
    }
    // Close the history/openOrders race: a fast terminal order placed by an
    // old identity during reconciliation is absent from the second snapshot
    // but remains visible in allOrders.
    await assertNoLaterPlacement();

    const restored: MigrationTransfer = {
      ...transfer,
      state: "restored",
      restoredAt: (opts.now ?? Date.now)(),
    };
    writeTransfer(store, restored);
    store.close();
    store = null;
    renameSync(stagePath, dbPath);
    return { dbPath, transfer: restored, report };
  } finally {
    store?.close();
    rmSync(stagePath, { force: true });
    lock.release();
  }
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function exchangeFromRest(rest: BinanceRest, symbol: string): MigrationExchange {
  return {
    openOrders: async () => (await rest.signed("GET", "/api/v3/openOrders", { symbol })) as ExchangeOrder[],
    queryOrder: async (clientOrderId) => {
      try {
        return (await rest.signed("GET", "/api/v3/order", {
          symbol,
          origClientOrderId: clientOrderId,
        })) as ExchangeOrder;
      } catch (error) {
        if (error instanceof BinanceApiError && error.binanceCode === -2013) return null;
        throw error;
      }
    },
    tradesForOrder: async (tradeSymbol, orderId) => {
      const rows = (await rest.signed("GET", "/api/v3/myTrades", {
        symbol: tradeSymbol,
        orderId,
      })) as Array<{
        id: number;
        orderId: number;
        price: string;
        qty: string;
        quoteQty: string;
        commission: string;
        commissionAsset: string | null;
        time: number;
      }>;
      return rows.map((row): ExchangeTrade => ({
        symbol: tradeSymbol,
        orderId: row.orderId,
        tradeId: row.id,
        price: row.price,
        qty: row.qty,
        quoteQty: row.quoteQty,
        commission: Number(row.commission),
        commissionAsset: row.commissionAsset,
        time: row.time,
      }));
    },
    accountBaseQty: async (baseAsset) => {
      const account = (await rest.signed("GET", "/api/v3/account")) as {
        balances: Array<{ asset: string; free: string; locked: string }>;
      };
      const balance = account.balances.find((row) => row.asset === baseAsset);
      return String(Number(balance?.free ?? 0) + Number(balance?.locked ?? 0));
    },
    placementActivitySince: async (activitySymbol, since) => {
      const now = Date.now();
      const day = 86_400_000;
      const activity: PlacementActivity[] = [];
      // Binance caps an allOrders time window at 24 hours and returns rows in
      // chronological order when startTime is supplied. Advance within a busy
      // window by the last observed millisecond so terminal orders cannot hide
      // between a snapshot and restore.
      for (let windowStart = since; windowStart <= now;) {
        const windowEnd = Math.min(now, windowStart + day - 1);
        let pageStart = windowStart;
        for (;;) {
          const rows = (await rest.signed("GET", "/api/v3/allOrders", {
            symbol: activitySymbol,
            startTime: pageStart,
            endTime: windowEnd,
            limit: 1000,
          })) as Array<{ clientOrderId: string; time?: number; transactTime?: number }>;
          const normalized = rows.map((row) => ({
            clientOrderId: row.clientOrderId,
            time: row.time ?? row.transactTime ?? 0,
          }));
          activity.push(...normalized.filter((row) => row.time >= since));
          if (rows.length < 1000) break;
          const lastTime = normalized[normalized.length - 1]?.time ?? 0;
          if (lastTime < pageStart || lastTime >= windowEnd) {
            throw new Error("allOrders placement-activity window cannot be paged safely");
          }
          pageStart = lastTime + 1;
        }
        windowStart = windowEnd + 1;
      }
      return activity;
    },
  };
}

export interface LedgerStampOptions {
  dbPath: string;
  environment: ActiveLedgerEnvironment;
  /** Must echo the environment exactly; anything else aborts. */
  confirm: (prompt: string) => Promise<string>;
  out: (line: string) => void;
  acquireLock?: (dbPath: string) => DatabaseLock;
}

/**
 * Declare which environment an existing ledger belongs to.
 *
 * Startup refuses a populated but unstamped database rather than guessing,
 * because a testnet ledger read as live would put testnet lots into the
 * unrealized-loss brake. That refusal needs a deliberate way out, and this is
 * it: the operator states the environment, having been shown the evidence the
 * ledger itself carries. It never infers, and it never overwrites an existing
 * stamp.
 */
export async function runLedgerStamp(opts: LedgerStampOptions): Promise<{ stamped: boolean }> {
  const lock = (opts.acquireLock ?? acquireDatabaseLock)(resolve(opts.dbPath));
  let store: GridStore | null = null;
  try {
    store = new GridStore(lock.databasePath);
    const existing = store.getMeta("ledgerEnvironment");
    if (existing !== undefined) {
      if (existing === opts.environment) {
        opts.out(`already stamped ${existing.toUpperCase()} — nothing to do`);
        return { stamped: false };
      }
      throw new Error(
        `database is already stamped ${existing.toUpperCase()}; refusing to restamp it as ` +
          `${opts.environment.toUpperCase()} — a ledger does not change environment, use a separate database`,
      );
    }

    // Evidence, not inference: cycles carry their own environment, so show the
    // operator what the ledger already claims about itself before they decide.
    const recorded = store.recordedCycleEnvironments();
    // 'unknown' is what the additive migration defaults pre-environment rows to.
    // It is the ABSENCE of evidence, not evidence of a different environment —
    // treating it as a contradiction would make every legacy ledger unstampable
    // while startup refuses to run it, which is a trap with no exit.
    const evidence = recorded.filter((environment) => environment !== "unknown");
    opts.out(`database: ${lock.databasePath}`);
    opts.out(
      evidence.length === 0
        ? "the ledger's completed cycles carry no environment of their own" +
            (recorded.includes("unknown") ? " (they predate the environment column)" : "")
        : `the ledger's completed cycles are recorded as: ${evidence.join(", ")}`,
    );
    if (evidence.length > 1) {
      throw new Error(
        `the ledger's cycles are recorded under ${evidence.join(" and ").toUpperCase()} — ` +
          "this database already mixes environments and must not be stamped at all; " +
          "split it or start a fresh ledger",
      );
    }
    if (evidence.length === 1 && evidence[0] !== opts.environment) {
      throw new Error(
        `the ledger's own cycles say ${evidence[0]!.toUpperCase()} but you are stamping ` +
          `${opts.environment.toUpperCase()} — refusing; this is the mix the stamp exists to prevent`,
      );
    }

    const answer = (
      await opts.confirm(`type ${opts.environment} to stamp this ledger, anything else aborts: `)
    ).trim();
    if (answer !== opts.environment) {
      opts.out("aborted — the database was not changed");
      return { stamped: false };
    }
    store.setMeta("ledgerEnvironment", opts.environment);
    opts.out(`stamped ${opts.environment.toUpperCase()}`);
    return { stamped: true };
  } finally {
    store?.close();
    lock.release();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  const config = loadConfigFile();
  const dbPath = flag(args, "--db") ?? (config.shadowMode ? "gridbot.shadow.db" : "gridbot.db");

  if (command === "stamp") {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await runLedgerStamp({
        dbPath,
        environment: ledgerEnvironment(config),
        confirm: (question) => prompt.question(question),
        out: (line) => console.log(line),
      });
    } finally {
      prompt.close();
    }
    return;
  }

  const snapshotPath = flag(args, "--snapshot");
  if (snapshotPath === undefined) throw new Error("--snapshot PATH is required");

  if (command === "export") {
    const result = await runMigrationExport({
      dbPath,
      snapshotPath,
      symbol: config.symbol,
      configFingerprint: configFingerprint(config),
      geometry: {
        lowerBound: config.lowerBound,
        upperBound: config.upperBound,
        numGrids: config.numGrids,
      },
    });
    console.log(`migration export ready: ${result.snapshotPath}`);
    console.log(`transfer: ${result.transfer.transferId}; source is sealed and must remain stopped`);
    return;
  }
  if (command !== "restore")
    throw new Error(
      "usage: npm run migrate -- export|restore --snapshot PATH [--db PATH]\n" +
        "       npm run migrate -- stamp [--db PATH]   (declare an existing ledger's environment)",
    );

  const creds = loadCredentials({ telegramEnabled: false });
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });
  const info = (await rest.exchangeInfo(config.symbol)) as { symbols?: unknown[] };
  const filters = parseSymbolFilters(info.symbols?.[0]);
  const result = await runMigrationRestore({
    snapshotPath,
    dbPath,
    symbol: config.symbol,
    exchange: exchangeFromRest(rest, config.symbol),
    filters,
    gridLevels: computeGridLevels(config.lowerBound, config.upperBound, config.numGrids, filters),
    configFingerprint: configFingerprint(config),
    geometry: {
      lowerBound: config.lowerBound,
      upperBound: config.upperBound,
      numGrids: config.numGrids,
    },
    environment: ledgerEnvironment(config),
  });
  console.log(formatReconcileReport(result.report));
  console.log(`migration restore ready: ${result.dbPath}; transfer ${result.transfer.transferId}`);
  console.log("engine remains stopped; inspect the report, then start it explicitly");
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((error: unknown) => {
    console.error(`migration FAILED: ${(error as Error).message}`);
    process.exit(1);
  });
}
