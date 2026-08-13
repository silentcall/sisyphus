// SQLite persistence: orders, cycles (PnL), meta, events (BUILD_SPEC.md Section 4).
// WAL mode + synchronous=FULL: every committed write survives a process kill.
//
// Write-ahead ordering contract: an order row is inserted with status
// PENDING_NEW *before* the REST call is made, then updated from the response
// and from executionReports. Every crash window is therefore detectable by
// reconciliation.

import Database from "better-sqlite3";

export type OrderStatus =
  | "PENDING_NEW" // written ahead of the REST call
  | "NEW"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELED"
  | "REJECTED"
  | "EXPIRED";

export type LedgerEnvironment = "live" | "testnet" | "shadow" | "unknown";

export function ledgerEnvironment(config: {
  useTestnet: boolean;
  shadowMode: boolean;
}): Exclude<LedgerEnvironment, "unknown"> {
  return config.shadowMode ? "shadow" : config.useTestnet ? "testnet" : "live";
}

export const OPEN_STATUSES: readonly OrderStatus[] = ["PENDING_NEW", "NEW", "PARTIALLY_FILLED"];

export function isOpenStatus(s: string): boolean {
  return (OPEN_STATUSES as readonly string[]).includes(s);
}

export interface OrderRow {
  clientOrderId: string;
  exchangeOrderId: number | null;
  symbol: string;
  side: "BUY" | "SELL";
  generation: number;
  level: number;
  price: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: OrderStatus;
  /** The other half of the replace-on-fill pair, once known. */
  pairClientOrderId: string | null;
  /** Actual fees for this order so far, converted to quote currency. */
  feeQuote: number;
  /** Fees taken in the BASE asset (reduces what a paired SELL can sell). */
  feeBase: number;
  createdAt: number;
  updatedAt: number;
}

export interface FillRow {
  symbol: string;
  tradeId: number;
  clientOrderId: string;
  feeAsset: string | null;
  feeRaw: number;
  feeQuote: number;
  feeBase: number;
  createdAt: number;
}

export interface DisposalRow {
  clientOrderId: string;
  planId: string;
  symbol: string;
  qty: string;
  price: string;
  status: string;
  executedQty: string;
  createdAt: number;
  updatedAt: number;
}

/** A replace-on-fill pairing that could not be placed yet (spec: PENDING_PAIR). */
export interface PendingPairRow {
  id: number;
  /** Terminal order whose consequence created this obligation. */
  sourceClientOrderId: string;
  originClientOrderId: string;
  /** The symbol this inventory was bought under — a rotation must never let a
   *  leftover pending pair from the OLD symbol be retried against the NEW one
   *  (correctness review, 2026-07-18). */
  symbol: string;
  side: "BUY" | "SELL";
  level: number;
  generation: number;
  qty: string;
  /** Canonical decimal base quantity that cannot be represented as an order. */
  dustQty: string;
  /** Write-ahead replacement order, retained until it is durably linked. */
  replacementClientOrderId: string | null;
  costBasisQuote: number;
  createdAt: number;
  alerted: number;
}

export type PendingPairInput = Omit<
  PendingPairRow,
  "id" | "alerted" | "sourceClientOrderId" | "dustQty" | "replacementClientOrderId"
> & {
  sourceClientOrderId?: string;
  dustQty?: string;
  replacementClientOrderId?: string | null;
};

export interface CycleRow {
  id: number;
  symbol: string;
  environment: LedgerEnvironment;
  generation: number;
  level: number;
  qty: string;
  buyClientOrderId: string;
  sellClientOrderId: string;
  buyQuote: number;
  sellQuote: number;
  feeQuote: number;
  pnlQuote: number;
  closedAt: number;
}

export interface CycleScope {
  symbol?: string;
  environment?: LedgerEnvironment;
  /** Safety-only: ambiguous migrated rows count with the selected environment. */
  includeUnknownEnvironment?: boolean;
}

function cycleScopeSql(scope: CycleScope, appendToWhere = false): { clause: string; params: string[] } {
  const conditions: string[] = [];
  const params: string[] = [];
  if (scope.symbol !== undefined) {
    conditions.push(`symbol = ?`);
    params.push(scope.symbol);
  }
  if (scope.environment !== undefined) {
    if (scope.includeUnknownEnvironment && scope.environment !== "unknown") {
      conditions.push(`environment IN (?, 'unknown')`);
    } else {
      conditions.push(`environment = ?`);
    }
    params.push(scope.environment);
  }
  return {
    clause: conditions.length > 0 ? `${appendToWhere ? " AND " : " WHERE "}${conditions.join(" AND ")}` : "",
    params,
  };
}

export interface EventRow {
  id: number;
  ts: number;
  kind: string;
  message: string;
}

/** 21.3: `id` is sha256(cookie value) — the raw session id is never stored. */
export interface WebSessionRow {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  ip: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  clientOrderId       TEXT PRIMARY KEY,
  exchangeOrderId     INTEGER,
  symbol              TEXT NOT NULL,
  side                TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  generation          INTEGER NOT NULL,
  level               INTEGER NOT NULL,
  price               TEXT NOT NULL,
  origQty             TEXT NOT NULL,
  executedQty         TEXT NOT NULL DEFAULT '0',
  cummulativeQuoteQty TEXT NOT NULL DEFAULT '0',
  status              TEXT NOT NULL,
  pairClientOrderId   TEXT,
  feeQuote            REAL NOT NULL DEFAULT 0,
  feeBase             REAL NOT NULL DEFAULT 0,
  createdAt           INTEGER NOT NULL,
  updatedAt           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);

CREATE TABLE IF NOT EXISTS fills (
  symbol        TEXT NOT NULL,
  tradeId       INTEGER NOT NULL,
  clientOrderId TEXT NOT NULL,
  feeAsset      TEXT,
  feeRaw        REAL NOT NULL,
  feeQuote      REAL NOT NULL,
  feeBase       REAL NOT NULL,
  createdAt     INTEGER NOT NULL,
  PRIMARY KEY (symbol, tradeId)
);
CREATE INDEX IF NOT EXISTS idx_fills_clientOrderId ON fills (clientOrderId);

CREATE TABLE IF NOT EXISTS disposal_orders (
  clientOrderId TEXT PRIMARY KEY,
  planId        TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  qty           TEXT NOT NULL,
  price         TEXT NOT NULL,
  status        TEXT NOT NULL,
  executedQty   TEXT NOT NULL DEFAULT '0',
  createdAt     INTEGER NOT NULL,
  updatedAt     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disposal_orders_planId ON disposal_orders (planId);

CREATE TABLE IF NOT EXISTS cycles (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol            TEXT NOT NULL,
  environment       TEXT NOT NULL,
  generation        INTEGER NOT NULL,
  level             INTEGER NOT NULL,
  qty               TEXT NOT NULL,
  buyClientOrderId  TEXT NOT NULL,
  sellClientOrderId TEXT NOT NULL,
  buyQuote          REAL NOT NULL,
  sellQuote         REAL NOT NULL,
  feeQuote          REAL NOT NULL,
  pnlQuote          REAL NOT NULL,
  closedAt          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cycles_closedAt ON cycles (closedAt);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_pairs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  sourceClientOrderId TEXT NOT NULL DEFAULT '',
  originClientOrderId TEXT NOT NULL,
  symbol              TEXT NOT NULL DEFAULT '',
  side                TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  level               INTEGER NOT NULL,
  generation          INTEGER NOT NULL,
  qty                 TEXT NOT NULL,
  dustQty             TEXT NOT NULL DEFAULT '0',
  replacementClientOrderId TEXT,
  costBasisQuote      REAL NOT NULL,
  createdAt           INTEGER NOT NULL,
  alerted             INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  message TEXT NOT NULL
);
-- These match the two report/digest access paths. Including id after kind
-- lets newest-first history stop at its LIMIT; kind+ts bounds weekly windows
-- without scanning unrelated audit rows.
CREATE INDEX IF NOT EXISTS idx_events_kind_id ON events (kind, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON events (kind, ts);

CREATE TABLE IF NOT EXISTS bank (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  environment      TEXT NOT NULL,
  ts               INTEGER NOT NULL,
  amountQuote      REAL NOT NULL,
  lifetimeNetQuote REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS scans (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  symbol    TEXT NOT NULL,
  role      TEXT NOT NULL CHECK (role IN ('incumbent','candidate')),
  eligible  INTEGER NOT NULL,
  unhealthy INTEGER,
  score     REAL NOT NULL,
  inputs    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scans_ts ON scans (ts);

CREATE TABLE IF NOT EXISTS daily_stats (
  day                    TEXT    NOT NULL,  -- YYYY-MM-DD (UTC)
  generation             INTEGER NOT NULL,
  source                 TEXT    NOT NULL DEFAULT 'live',  -- live|shadow|backtest (12.3)
  symbol                 TEXT    NOT NULL,
  cycles                 INTEGER NOT NULL,
  grossQuote             REAL    NOT NULL,
  feeQuote               REAL    NOT NULL,
  netQuote               REAL    NOT NULL,
  medianCycleMin         REAL,
  medianFillLatencyMin   REAL,
  gateRedPct             REAL    NOT NULL,
  outOfRangePct          REAL    NOT NULL,
  inventoryPctTW         REAL    NOT NULL,
  inventoryDrawdownQuote REAL    NOT NULL,
  zigzagReversals        INTEGER NOT NULL,
  captureRatio           REAL,
  computedAt             INTEGER NOT NULL,
  PRIMARY KEY (day, generation, source)
);

-- 21.3: web control sessions. The id column is the SHA-256 of the cookie
-- value, never the cookie value itself: a leaked DB (or a backup, or a support
-- paste) must not hand anyone a live session. Same reasoning as password
-- hashes.
CREATE TABLE IF NOT EXISTS web_sessions (
  id         TEXT    PRIMARY KEY,  -- sha256(session id), hex
  createdAt  INTEGER NOT NULL,
  lastSeenAt INTEGER NOT NULL,     -- sliding TTL is measured from this
  ip         TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_web_sessions_lastSeen ON web_sessions (lastSeenAt);
`;

/**
 * Default lock wait (19.2). `report`, `scan` and `lab --report` open their own
 * handle on the same file while the engine is writing; without this pragma
 * SQLite fails a contended write instantly with SQLITE_BUSY. Five seconds is
 * far longer than any write this bot makes (all sub-millisecond), so a wait
 * that actually expires means something is wedged, not merely busy.
 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export class GridStore {
  readonly #db: Database.Database;

  constructor(path: string, busyTimeoutMs: number = DEFAULT_BUSY_TIMEOUT_MS) {
    this.#db = new Database(path);
    // Before the schema exec below: creating tables is itself a write that can
    // hit a lock held by an already-running process.
    this.#db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.exec(SCHEMA);
    this.#migrate();
  }

  /** Additive, idempotent column migrations for DBs created before a schema
   *  addition (CREATE TABLE IF NOT EXISTS never alters an existing table). */
  #migrate(): void {
    const pendingPairCols = this.#db.prepare(`PRAGMA table_info(pending_pairs)`).all() as {
      name: string;
    }[];
    if (!pendingPairCols.some((c) => c.name === "symbol")) {
      this.#db.exec(`ALTER TABLE pending_pairs ADD COLUMN symbol TEXT NOT NULL DEFAULT ''`);
    }
    if (!pendingPairCols.some((c) => c.name === "sourceClientOrderId")) {
      this.#db.exec(`ALTER TABLE pending_pairs ADD COLUMN sourceClientOrderId TEXT NOT NULL DEFAULT ''`);
    }
    if (!pendingPairCols.some((c) => c.name === "dustQty")) {
      this.#db.exec(`ALTER TABLE pending_pairs ADD COLUMN dustQty TEXT NOT NULL DEFAULT '0'`);
    }
    if (!pendingPairCols.some((c) => c.name === "replacementClientOrderId")) {
      this.#db.exec(`ALTER TABLE pending_pairs ADD COLUMN replacementClientOrderId TEXT`);
    }
    this.#db.exec(`UPDATE pending_pairs SET sourceClientOrderId = originClientOrderId WHERE sourceClientOrderId = ''`);
    const duplicateCycle = this.#db
      .prepare(`SELECT sellClientOrderId, COUNT(*) AS n FROM cycles GROUP BY sellClientOrderId HAVING n > 1 LIMIT 1`)
      .get() as { sellClientOrderId: string; n: number } | undefined;
    if (duplicateCycle) {
      throw new Error(
        `database migration refused: ${duplicateCycle.n} cycles share sellClientOrderId ${duplicateCycle.sellClientOrderId}`,
      );
    }
    const duplicateObligation = this.#db
      .prepare(
        `SELECT sourceClientOrderId, COUNT(*) AS n FROM pending_pairs GROUP BY sourceClientOrderId HAVING n > 1 LIMIT 1`,
      )
      .get() as { sourceClientOrderId: string; n: number } | undefined;
    if (duplicateObligation) {
      throw new Error(
        `database migration refused: ${duplicateObligation.n} inventory obligations share sourceClientOrderId ${duplicateObligation.sourceClientOrderId}`,
      );
    }
    this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cycles_sell ON cycles (sellClientOrderId)`);
    this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_pairs_source ON pending_pairs (sourceClientOrderId)`);
    this.#db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_pairs_replacement ON pending_pairs (replacementClientOrderId) WHERE replacementClientOrderId IS NOT NULL`,
    );
    const cycleCols = this.#db.prepare(`PRAGMA table_info(cycles)`).all() as { name: string }[];
    if (!cycleCols.some((c) => c.name === "symbol")) {
      this.#db.exec(`ALTER TABLE cycles ADD COLUMN symbol TEXT NOT NULL DEFAULT 'unknown'`);
    }
    if (!cycleCols.some((c) => c.name === "environment")) {
      this.#db.exec(`ALTER TABLE cycles ADD COLUMN environment TEXT NOT NULL DEFAULT 'unknown'`);
    }
    const bankCols = this.#db.prepare(`PRAGMA table_info(bank)`).all() as { name: string }[];
    if (!bankCols.some((c) => c.name === "environment")) {
      this.#db.exec(`ALTER TABLE bank ADD COLUMN environment TEXT NOT NULL DEFAULT 'unknown'`);
    }
  }

  close(): void {
    this.#db.close();
  }

  get journalMode(): string {
    const r = this.#db.pragma("journal_mode") as { journal_mode: string }[];
    return r[0]?.journal_mode ?? "unknown";
  }

  /** Configured lock wait in ms, read back from the connection (19.2). */
  get busyTimeoutMs(): number {
    const r = this.#db.pragma("busy_timeout") as { timeout: number }[];
    return r[0]?.timeout ?? 0;
  }

  /** Run several writes atomically (better-sqlite3 transactions are synchronous). */
  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  // ---- orders ----

  /** WRITE-AHEAD: call BEFORE the REST placement call. */
  recordPendingNew(o: {
    clientOrderId: string;
    symbol: string;
    side: "BUY" | "SELL";
    generation: number;
    level: number;
    price: string;
    origQty: string;
    pairClientOrderId?: string | null;
    now?: number;
  }): void {
    const now = o.now ?? Date.now();
    this.#db
      .prepare(
        `INSERT INTO orders (clientOrderId, symbol, side, generation, level, price, origQty,
                             status, pairClientOrderId, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING_NEW', ?, ?, ?)`,
      )
      .run(
        o.clientOrderId,
        o.symbol,
        o.side,
        o.generation,
        o.level,
        o.price,
        o.origQty,
        o.pairClientOrderId ?? null,
        now,
        now,
      );
  }

  /** Placement response arrived: PENDING_NEW -> NEW (no-op if an executionReport got there first). */
  ackOrder(clientOrderId: string, exchangeOrderId: number, now = Date.now()): boolean {
    const r = this.#db
      .prepare(
        `UPDATE orders SET exchangeOrderId = ?, status = 'NEW', updatedAt = ?
         WHERE clientOrderId = ? AND status = 'PENDING_NEW'`,
      )
      .run(exchangeOrderId, now, clientOrderId);
    return r.changes > 0;
  }

  /** Set cumulative order state from the exchange. This operation never applies fees. */
  applyOrderState(r: {
    clientOrderId: string;
    status: OrderStatus;
    executedQty: string;
    cummulativeQuoteQty: string;
    exchangeOrderId?: number;
    now?: number;
  }): boolean {
    const res = this.#db
      .prepare(
        `UPDATE orders SET
           status = ?, executedQty = ?, cummulativeQuoteQty = ?,
           exchangeOrderId = COALESCE(?, exchangeOrderId),
           updatedAt = ?
         WHERE clientOrderId = ?`,
      )
      .run(
        r.status,
        r.executedQty,
        r.cummulativeQuoteQty,
        r.exchangeOrderId ?? null,
        r.now ?? Date.now(),
        r.clientOrderId,
      );
    return res.changes > 0;
  }

  /** Commit a terminal BUY state and its successor obligation atomically. */
  applyOrderStateWithPendingPair(
    r: {
      clientOrderId: string;
      status: OrderStatus;
      executedQty: string;
      cummulativeQuoteQty: string;
      exchangeOrderId?: number;
      now?: number;
    },
    pending: PendingPairInput,
  ): boolean {
    return this.#db.transaction(() => {
      const known = this.applyOrderState(r);
      if (!known) return false;
      const order = this.getOrder(r.clientOrderId);
      if (order?.pairClientOrderId === null) {
        this.addPendingPair(pending);
      }
      return true;
    })();
  }

  /** Commit all local consequences of one terminal SELL, or none of them. */
  applyTerminalSellConsequence(
    r: {
      clientOrderId: string;
      status: OrderStatus;
      executedQty: string;
      cummulativeQuoteQty: string;
      exchangeOrderId?: number;
      now?: number;
    },
    cycle: Omit<CycleRow, "id">,
    pending?: PendingPairInput,
  ): boolean {
    return this.#db.transaction(() => {
      if (!this.applyOrderState(r)) return false;
      this.recordCycle(cycle);
      if (pending) this.addPendingPair(pending);
      return true;
    })();
  }

  /** Persist an identified trade and increment its order fees in one transaction. */
  applyTrade(t: {
    symbol: string;
    tradeId: number;
    clientOrderId: string;
    feeAsset: string | null;
    feeRaw: number;
    feeQuote: number;
    feeBase: number;
    now?: number;
  }): "applied" | "duplicate" | "unknown-order" {
    return this.#db.transaction(() => {
      const known = this.#db.prepare(`SELECT 1 FROM orders WHERE clientOrderId = ?`).get(t.clientOrderId);
      if (known === undefined) return "unknown-order" as const;
      const inserted = this.#db
        .prepare(
          `INSERT OR IGNORE INTO fills
             (symbol, tradeId, clientOrderId, feeAsset, feeRaw, feeQuote, feeBase, createdAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.symbol,
          t.tradeId,
          t.clientOrderId,
          t.feeAsset,
          t.feeRaw,
          t.feeQuote,
          t.feeBase,
          t.now ?? Date.now(),
        );
      if (inserted.changes === 0) return "duplicate" as const;
      this.#db
        .prepare(
          `UPDATE orders SET feeQuote = feeQuote + ?, feeBase = feeBase + ?, updatedAt = ?
           WHERE clientOrderId = ?`,
        )
        .run(t.feeQuote, t.feeBase, t.now ?? Date.now(), t.clientOrderId);
      return "applied" as const;
    })();
  }

  fillsForOrder(clientOrderId: string): FillRow[] {
    return this.#db
      .prepare(`SELECT * FROM fills WHERE clientOrderId = ? ORDER BY tradeId`)
      .all(clientOrderId) as FillRow[];
  }

  recordPendingDisposal(d: {
    clientOrderId: string;
    planId: string;
    symbol: string;
    qty: string;
    price: string;
    now?: number;
  }): void {
    const now = d.now ?? Date.now();
    this.#db
      .prepare(
        `INSERT INTO disposal_orders
           (clientOrderId, planId, symbol, qty, price, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 'PENDING_NEW', ?, ?)`,
      )
      .run(d.clientOrderId, d.planId, d.symbol, d.qty, d.price, now, now);
  }

  updateDisposal(clientOrderId: string, status: string, executedQty: string, now = Date.now()): void {
    this.#db
      .prepare(
        `UPDATE disposal_orders SET status = ?, executedQty = ?, updatedAt = ? WHERE clientOrderId = ?`,
      )
      .run(status, executedQty, now, clientOrderId);
  }

  disposalsForPlan(planId: string): DisposalRow[] {
    return this.#db
      .prepare(`SELECT * FROM disposal_orders WHERE planId = ? ORDER BY createdAt, rowid`)
      .all(planId) as DisposalRow[];
  }

  /** Terminal close without fill data (e.g. PENDING_NEW that never reached the exchange). */
  closeOrder(clientOrderId: string, status: OrderStatus, now = Date.now()): boolean {
    const r = this.#db
      .prepare(`UPDATE orders SET status = ?, updatedAt = ? WHERE clientOrderId = ?`)
      .run(status, now, clientOrderId);
    return r.changes > 0;
  }

  setPair(clientOrderId: string, pairClientOrderId: string, now = Date.now()): void {
    this.#db
      .prepare(`UPDATE orders SET pairClientOrderId = ?, updatedAt = ? WHERE clientOrderId = ?`)
      .run(pairClientOrderId, now, clientOrderId);
  }

  /** Ack a replacement and durably link it before its obligation may clear. */
  ackOrderAndLinkPair(
    clientOrderId: string,
    exchangeOrderId: number,
    originClientOrderId: string,
    now = Date.now(),
  ): void {
    this.#db.transaction(() => {
      this.ackOrder(clientOrderId, exchangeOrderId, now);
      this.setPair(originClientOrderId, clientOrderId, now);
    })();
  }

  /** Reconciliation: an exchange order matching our ID scheme that we have no row for. */
  adoptOrder(o: Omit<OrderRow, "feeQuote" | "feeBase" | "createdAt" | "updatedAt"> & { now?: number }): void {
    const now = o.now ?? Date.now();
    this.#db
      .prepare(
        `INSERT INTO orders (clientOrderId, exchangeOrderId, symbol, side, generation, level, price,
                             origQty, executedQty, cummulativeQuoteQty, status, pairClientOrderId,
                             createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.clientOrderId,
        o.exchangeOrderId,
        o.symbol,
        o.side,
        o.generation,
        o.level,
        o.price,
        o.origQty,
        o.executedQty,
        o.cummulativeQuoteQty,
        o.status,
        o.pairClientOrderId,
        now,
        now,
      );
  }

  getOrder(clientOrderId: string): OrderRow | undefined {
    return this.#db.prepare(`SELECT * FROM orders WHERE clientOrderId = ?`).get(clientOrderId) as
      OrderRow | undefined;
  }

  openOrders(): OrderRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM orders WHERE status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED') ORDER BY createdAt`,
      )
      .all() as OrderRow[];
  }

  /** Orders with any executed quantity, newest first — the dashboard's trade history. */
  recentFills(limit = 8): OrderRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM orders WHERE CAST(executedQty AS REAL) > 0 ORDER BY updatedAt DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as OrderRow[];
  }

  ordersByStatus(status: OrderStatus): OrderRow[] {
    return this.#db
      .prepare(`SELECT * FROM orders WHERE status = ? ORDER BY createdAt`)
      .all(status) as OrderRow[];
  }

  // ---- pending pairs (unplaceable replace-on-fill orders) ----

  addPendingPair(p: PendingPairInput): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO pending_pairs
           (sourceClientOrderId, originClientOrderId, symbol, side, level, generation, qty, dustQty,
            replacementClientOrderId, costBasisQuote, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.sourceClientOrderId ?? p.originClientOrderId,
        p.originClientOrderId,
        p.symbol,
        p.side,
        p.level,
        p.generation,
        p.qty,
        p.dustQty ?? "0",
        p.replacementClientOrderId ?? null,
        p.costBasisQuote,
        p.createdAt,
      );
  }

  /** All pending pairs, or only the given symbol's — a running engine (or
   *  RiskMonitor) must always pass its own symbol; an unfiltered call is for
   *  cross-symbol diagnostics only (e.g. the R6 "no PENDING_PAIR outstanding"
   *  rotation gate, which must catch stale pairs from ANY prior symbol). */
  pendingPairs(symbol?: string): PendingPairRow[] {
    if (symbol === undefined) {
      return this.#db.prepare(`SELECT * FROM pending_pairs ORDER BY id`).all() as PendingPairRow[];
    }
    return this.#db
      .prepare(`SELECT * FROM pending_pairs WHERE symbol = ? ORDER BY id`)
      .all(symbol) as PendingPairRow[];
  }

  removePendingPair(id: number): void {
    this.#db.prepare(`DELETE FROM pending_pairs WHERE id = ?`).run(id);
  }


  /** Link a write-ahead order to the obligation before the REST call. */
  setPendingPairReplacement(id: number, clientOrderId: string): void {
    this.#db
      .prepare(`UPDATE pending_pairs SET replacementClientOrderId = ? WHERE id = ?`)
      .run(clientOrderId, id);
  }

  clearPendingPairReplacement(id: number): void {
    this.#db
      .prepare(`UPDATE pending_pairs SET replacementClientOrderId = NULL WHERE id = ?`)
      .run(id);
  }

  /** Once linked, the resting SELL owns qty; only irreducible dust remains here. */
  settlePendingPair(id: number): void {
    this.#db
      .prepare(
        `UPDATE pending_pairs
         SET costBasisQuote = CASE
               WHEN CAST(qty AS REAL) + CAST(dustQty AS REAL) > 0
               THEN costBasisQuote * CAST(dustQty AS REAL) /
                    (CAST(qty AS REAL) + CAST(dustQty AS REAL))
               ELSE 0
             END,
             qty = '0', replacementClientOrderId = NULL
         WHERE id = ?`,
      )
      .run(id);
    this.#db
      .prepare(`DELETE FROM pending_pairs WHERE id = ? AND CAST(dustQty AS REAL) = 0`)
      .run(id);
  }

  markPendingPairAlerted(id: number): void {
    this.#db.prepare(`UPDATE pending_pairs SET alerted = 1 WHERE id = ?`).run(id);
  }

  /** Guard against double-recording a cycle on duplicate fill reports. */
  cycleExistsForSell(sellClientOrderId: string): boolean {
    return (
      this.#db.prepare(`SELECT 1 FROM cycles WHERE sellClientOrderId = ?`).get(sellClientOrderId) !==
      undefined
    );
  }

  cycleExistsForBuy(buyClientOrderId: string): boolean {
    return (
      this.#db.prepare(`SELECT 1 FROM cycles WHERE buyClientOrderId = ?`).get(buyClientOrderId) !== undefined
    );
  }

  // ---- cycles / PnL ----

  recordCycle(c: Omit<CycleRow, "id">): boolean {
    const inserted = this.#db
      .prepare(
        `INSERT OR IGNORE INTO cycles (symbol, environment, generation, level, qty, buyClientOrderId, sellClientOrderId,
                             buyQuote, sellQuote, feeQuote, pnlQuote, closedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.symbol,
        c.environment,
        c.generation,
        c.level,
        c.qty,
        c.buyClientOrderId,
        c.sellClientOrderId,
        c.buyQuote,
        c.sellQuote,
        c.feeQuote,
        c.pnlQuote,
        c.closedAt,
      );
    return inserted.changes > 0;
  }

  /** Every recorded cycle, oldest first (offline reporting). */
  allCycles(scope: CycleScope = {}): CycleRow[] {
    const { clause, params } = cycleScopeSql(scope);
    return this.#db.prepare(`SELECT * FROM cycles${clause} ORDER BY closedAt`).all(...params) as CycleRow[];
  }

  /** Order counts by symbol/side/status (offline reporting). */
  /**
   * Timestamp of the earliest recorded event, or null when there are none.
   *
   * The report needs "when did this deployment start" and used to get it with
   * recentEvents(1_000_000).at(-1) — loading a million rows to read one field.
   * Harmless in a CLI run, but the web report serves from the process running
   * the engine, so it has to be cheap. Events are append-only in time order and
   * id is the autoincrement rowid, so ORDER BY id LIMIT 1 is an index seek.
   */
  firstEventTs(): number | null {
    const row = this.#db.prepare(`SELECT ts FROM events ORDER BY id LIMIT 1`).get() as
      { ts: number } | undefined;
    return row?.ts ?? null;
  }

  orderCounts(): { symbol: string; side: "BUY" | "SELL"; status: OrderStatus; n: number }[] {
    return this.#db
      .prepare(`SELECT symbol, side, status, COUNT(*) AS n FROM orders GROUP BY symbol, side, status`)
      .all() as { symbol: string; side: "BUY" | "SELL"; status: OrderStatus; n: number }[];
  }

  /** Realized PnL and cycle count since a timestamp (risk.ts derives "today" from this). */
  realizedSince(sinceMs: number, scope: CycleScope = {}): { pnlQuote: number; cycles: number } {
    const { clause, params } = cycleScopeSql(scope, true);
    const r = this.#db
      .prepare(
        `SELECT COALESCE(SUM(pnlQuote), 0) AS pnlQuote, COUNT(*) AS cycles FROM cycles WHERE closedAt >= ?${clause}`,
      )
      .get(sinceMs, ...params) as { pnlQuote: number; cycles: number };
    return r;
  }

  // ---- meta / events ----

  setMeta(key: string, value: string): void {
    this.#db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getMeta(key: string): string | undefined {
    const r = this.#db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
      { value: string } | undefined;
    return r?.value;
  }

  // ---- profit banking ledger (BUILD_SPEC.md Section 11.8) ----

  addBankEntry(e: {
    ts: number;
    amountQuote: number;
    lifetimeNetQuote: number;
    environment: LedgerEnvironment;
  }): void {
    this.#db
      .prepare(`INSERT INTO bank (environment, ts, amountQuote, lifetimeNetQuote) VALUES (?, ?, ?, ?)`)
      .run(e.environment, e.ts, e.amountQuote, e.lifetimeNetQuote);
  }

  /** Everything banked so far. The bot never trades this — it is a ledger, not a balance. */
  bankedTotal(environment: LedgerEnvironment): number {
    const r = this.#db
      .prepare(`SELECT COALESCE(SUM(amountQuote), 0) AS total FROM bank WHERE environment = ?`)
      .get(environment) as {
      total: number;
    };
    return r.total;
  }

  // ---- autopilot scans (BUILD_SPEC.md Section 11.2 snapshots) ----

  addScanRow(r: {
    ts: number;
    symbol: string;
    role: "incumbent" | "candidate";
    eligible: boolean;
    unhealthy: boolean | null;
    score: number;
    /** JSON snapshot of every input — decisions must replay from this alone. */
    inputs: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO scans (ts, symbol, role, eligible, unhealthy, score, inputs) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.ts,
        r.symbol,
        r.role,
        r.eligible ? 1 : 0,
        r.unhealthy === null ? null : r.unhealthy ? 1 : 0,
        r.score,
        r.inputs,
      );
  }

  /** Incumbent health history, oldest first — R1 persistence is derived from this. */
  incumbentScans(sinceMs: number): { ts: number; symbol: string; unhealthy: boolean }[] {
    return (
      this.#db
        .prepare(`SELECT ts, symbol, unhealthy FROM scans WHERE role = 'incumbent' AND ts >= ? ORDER BY ts`)
        .all(sinceMs) as { ts: number; symbol: string; unhealthy: number | null }[]
    ).map((r) => ({ ts: r.ts, symbol: r.symbol, unhealthy: r.unhealthy === 1 }));
  }

  // ---- daily performance ledger (BUILD_SPEC.md 12.1) ----

  /** Every order that executed anything, in fill-time order (12.1 timeline). */
  filledOrders(): OrderRow[] {
    return this.#db
      .prepare(`SELECT * FROM orders WHERE CAST(executedQty AS REAL) > 0 ORDER BY updatedAt`)
      .all() as OrderRow[];
  }

  upsertDailyStats(r: {
    day: string;
    generation: number;
    source?: string;
    symbol: string;
    stats: {
      cycles: number;
      grossQuote: number;
      feeQuote: number;
      netQuote: number;
      medianCycleMin: number | null;
      medianFillLatencyMin: number | null;
      gateRedPct: number;
      outOfRangePct: number;
      inventoryPctTW: number;
      inventoryDrawdownQuote: number;
      zigzagReversals: number;
      captureRatio: number | null;
    };
    now?: number;
  }): void {
    const s = r.stats;
    this.#db
      .prepare(
        `INSERT INTO daily_stats (day, generation, source, symbol, cycles, grossQuote, feeQuote, netQuote,
           medianCycleMin, medianFillLatencyMin, gateRedPct, outOfRangePct, inventoryPctTW,
           inventoryDrawdownQuote, zigzagReversals, captureRatio, computedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, generation, source) DO UPDATE SET
           symbol = excluded.symbol, cycles = excluded.cycles, grossQuote = excluded.grossQuote,
           feeQuote = excluded.feeQuote, netQuote = excluded.netQuote,
           medianCycleMin = excluded.medianCycleMin, medianFillLatencyMin = excluded.medianFillLatencyMin,
           gateRedPct = excluded.gateRedPct, outOfRangePct = excluded.outOfRangePct,
           inventoryPctTW = excluded.inventoryPctTW, inventoryDrawdownQuote = excluded.inventoryDrawdownQuote,
           zigzagReversals = excluded.zigzagReversals, captureRatio = excluded.captureRatio,
           computedAt = excluded.computedAt`,
      )
      .run(
        r.day,
        r.generation,
        r.source ?? "live",
        r.symbol,
        s.cycles,
        s.grossQuote,
        s.feeQuote,
        s.netQuote,
        s.medianCycleMin,
        s.medianFillLatencyMin,
        s.gateRedPct,
        s.outOfRangePct,
        s.inventoryPctTW,
        s.inventoryDrawdownQuote,
        s.zigzagReversals,
        s.captureRatio,
        r.now ?? Date.now(),
      );
  }

  listDailyStats(source = "live"): Record<string, unknown>[] {
    return this.#db
      .prepare(`SELECT * FROM daily_stats WHERE source = ? ORDER BY day, generation`)
      .all(source) as Record<string, unknown>[];
  }

  /** All rows of the most recent scan (rotate plans from this snapshot). */
  latestScanRows(): {
    ts: number;
    symbol: string;
    role: string;
    eligible: boolean;
    score: number;
    inputs: string;
  }[] {
    return (
      this.#db
        .prepare(
          `SELECT ts, symbol, role, eligible, score, inputs FROM scans WHERE ts = (SELECT MAX(ts) FROM scans)`,
        )
        .all() as {
        ts: number;
        symbol: string;
        role: string;
        eligible: number;
        score: number;
        inputs: string;
      }[]
    ).map((r) => ({ ...r, eligible: r.eligible === 1 }));
  }

  /** Events of one kind, newest first (health H3 reads 'gate' transitions). */
  eventsByKind(kind: string, limit = 500): EventRow[] {
    return this.#db
      .prepare(`SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?`)
      .all(kind, limit) as EventRow[];
  }

  /** Events of one kind within a time window, oldest first (19.4's digest
   *  counts halts and reconcile faults over a fixed week — a LIMIT-based
   *  query would silently drop the oldest ones in a noisy week). */
  eventsBetween(kind: string, fromMs: number, toMs: number): EventRow[] {
    return this.#db
      .prepare(`SELECT * FROM events WHERE kind = ? AND ts >= ? AND ts < ? ORDER BY ts`)
      .all(kind, fromMs, toMs) as EventRow[];
  }

  /** When the current grid generation placed its first order (pair tenure). */
  firstOrderTsForGeneration(generation: number): number | null {
    const r = this.#db
      .prepare(`SELECT MIN(createdAt) AS t FROM orders WHERE generation = ?`)
      .get(generation) as { t: number | null };
    return r.t;
  }

  addEvent(kind: string, message: string, ts = Date.now()): void {
    this.#db.prepare(`INSERT INTO events (ts, kind, message) VALUES (?, ?, ?)`).run(ts, kind, message);
  }

  recentEvents(limit = 10): EventRow[] {
    return this.#db.prepare(`SELECT * FROM events ORDER BY id DESC LIMIT ?`).all(limit) as EventRow[];
  }

  // ---- web control sessions (21.3) ----------------------------------------
  // `hashedId` throughout: callers hash the cookie value before it reaches the
  // store, so a raw session id is never written to disk.

  addWebSession(hashedId: string, ip: string, nowMs: number): void {
    this.#db
      .prepare(`INSERT OR REPLACE INTO web_sessions (id, createdAt, lastSeenAt, ip) VALUES (?, ?, ?, ?)`)
      .run(hashedId, nowMs, nowMs, ip);
  }

  getWebSession(hashedId: string): WebSessionRow | undefined {
    return this.#db.prepare(`SELECT * FROM web_sessions WHERE id = ?`).get(hashedId) as
      WebSessionRow | undefined;
  }

  /** Sliding TTL: activity extends the session (21.3). */
  touchWebSession(hashedId: string, nowMs: number): void {
    this.#db.prepare(`UPDATE web_sessions SET lastSeenAt = ? WHERE id = ?`).run(nowMs, hashedId);
  }

  /** Settle a roaming session on its newly observed address. This accepts
   *  only the cookie hash so the raw bearer credential never reaches disk. */
  updateWebSessionIp(hashedId: string, ip: string): void {
    this.#db.prepare(`UPDATE web_sessions SET ip = ? WHERE id = ?`).run(ip, hashedId);
  }

  deleteWebSession(hashedId: string): void {
    this.#db.prepare(`DELETE FROM web_sessions WHERE id = ?`).run(hashedId);
  }

  /** Drop everything idle past the TTL; returns how many went. */
  pruneWebSessions(cutoffMs: number): number {
    return this.#db.prepare(`DELETE FROM web_sessions WHERE lastSeenAt < ?`).run(cutoffMs).changes;
  }

  webSessions(): WebSessionRow[] {
    return this.#db.prepare(`SELECT * FROM web_sessions ORDER BY lastSeenAt DESC`).all() as WebSessionRow[];
  }
}
