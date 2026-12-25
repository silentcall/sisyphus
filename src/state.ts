// SQLite persistence: orders, cycles (PnL), meta, events (BUILD_SPEC.md Section 4).
// WAL mode + synchronous=FULL: every committed write survives a process kill.
//
// Write-ahead ordering contract: an order row is inserted with status
// PENDING_NEW *before* the REST call is made, then updated from the response
// and from executionReports. Every crash window is therefore detectable by
// reconciliation.

import Database from "better-sqlite3";
import { decimalsEqual } from "./exchangeFilters.js";

export type OrderStatus =
  | "PENDING_NEW" // written ahead of the REST call
  | "NEW"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELED"
  | "REJECTED"
  | "EXPIRED";

/**
 * `shadow` is shadow mode against TESTNET market data; `shadow-live` is shadow
 * mode against LIVE market data (17.4(c)'s pre-live week). They are separate
 * environments because their prices, and so their cycles and PnL, come from
 * different markets — one ledger holding both would report a capture ratio
 * measured across two instruments. `shadow` keeps its legacy meaning so
 * existing stamped shadow ledgers stay readable without a migration.
 */
export type LedgerEnvironment = "live" | "testnet" | "shadow" | "shadow-live" | "unknown";
export type ActiveLedgerEnvironment = Exclude<LedgerEnvironment, "unknown">;

export const ACTIVE_LEDGER_ENVIRONMENTS: readonly ActiveLedgerEnvironment[] = [
  "live",
  "testnet",
  "shadow",
  "shadow-live",
];

export interface LedgerModeConfig {
  useTestnet: boolean;
  shadowMode: boolean;
}

export function ledgerEnvironment(config: LedgerModeConfig): ActiveLedgerEnvironment {
  if (config.shadowMode) return config.useTestnet ? "shadow" : "shadow-live";
  return config.useTestnet ? "testnet" : "live";
}

/** One environment, one ledger file — every CLI resolves the path here. */
export function ledgerDatabasePath(config: LedgerModeConfig): string {
  switch (ledgerEnvironment(config)) {
    case "shadow":
      return "gridbot.shadow.db";
    case "shadow-live":
      return "gridbot.shadow.live.db";
    default:
      return "gridbot.db";
  }
}

/** The operator-facing name of the running mode. */
export type ModeLabel = Uppercase<ActiveLedgerEnvironment>;

const MODE_LABELS: Record<ActiveLedgerEnvironment, ModeLabel> = {
  live: "LIVE",
  testnet: "TESTNET",
  shadow: "SHADOW",
  "shadow-live": "SHADOW-LIVE",
};

export function modeLabel(config: LedgerModeConfig): ModeLabel {
  return MODE_LABELS[ledgerEnvironment(config)];
}

/**
 * The statuses the EXCHANGE may report. `PENDING_NEW` is local-only — it is
 * written ahead of the REST call and never comes back from Binance.
 *
 * Anything outside this set (`EXPIRED_IN_MATCH` from self-trade prevention,
 * `PENDING_CANCEL`, whatever Binance adds next) is a status this build has no
 * settlement rule for, and must be refused rather than stored: a row holding
 * an unrecognized status is neither open nor terminal, so it is invisible to
 * `openOrders()` AND produces no cycle or protective obligation.
 */
export const EXCHANGE_ORDER_STATUSES: readonly OrderStatus[] = [
  "NEW",
  "PARTIALLY_FILLED",
  "FILLED",
  "CANCELED",
  "REJECTED",
  "EXPIRED",
];

export function isExchangeOrderStatus(s: string): s is OrderStatus {
  return (EXCHANGE_ORDER_STATUSES as readonly string[]).includes(s);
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
  /** One or more third-asset fees are persisted but lack quote valuation. */
  feeUnvalued?: number;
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
  feeUnvalued?: number;
  createdAt: number;
}

export interface DisposalRow {
  clientOrderId: string;
  exchangeOrderId: number | null;
  planId: string;
  symbol: string;
  qty: string;
  price: string;
  status: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  createdAt: number;
  updatedAt: number;
}

export type AuthorizedOrder = { kind: "grid"; row: OrderRow } | { kind: "disposal"; row: DisposalRow };

export interface QuarantineRow {
  id: number;
  symbol: string;
  reason: string;
  evidenceKey: string | null;
  active: number;
  createdAt: number;
  clearedAt: number | null;
}

export interface UnknownExecutionReportRow {
  id: number;
  dedupeKey: string;
  symbol: string;
  clientOrderId: string;
  exchangeOrderId: number;
  status: string;
  rawPayload: string;
  createdAt: number;
}

export interface InventoryAdjustmentRow {
  id: number;
  symbol: string;
  kind: "MANUAL_INVENTORY" | "DUST";
  qty: string;
  costBasisQuote: number;
  note: string;
  createdAt: number;
}

/** Ledger ownership and its current protective representation are deliberately
 * separate. An exchange order can disappear; fills and adjustments cannot. */
export interface LedgerInventorySnapshot {
  /** Sellable base owned by the strategy after filled sells and tracked dust. */
  inventoryBase: number;
  /** Cost basis of inventoryBase. */
  costQuote: number;
  /** Base currently covered by a resting SELL, pending SELL, or disposal. */
  representedBase: number;
  /** Owned sellable base with no protective representation. */
  unrepresentedBase: number;
  /** Base explicitly carved out as non-sellable dust. */
  trackedDustBase: number;
  /** Expected account balance: sellable inventory plus tracked dust. */
  accountBase: number;
  /** Cost basis estimated without a source lot. */
  approximated: number;
}

export interface ImportedSellOriginRow {
  clientOrderId: string;
  origin: string;
  originalQty: string;
  costBasisQuote: number;
  createdAt: number;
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

/** A persisted daily_stats row (12.1, 22.1, 23.3). Nullable fields are
 *  genuinely unknown for that day and must never be read as zero. */
export interface DailyStatsRow {
  day: string;
  generation: number;
  source: string;
  symbol: string;
  cycles: number;
  grossQuote: number;
  feeQuote: number;
  netQuote: number;
  gateRedPct: number;
  outOfRangePct: number;
  inventoryPctTW: number;
  inventoryDrawdownQuote: number;
  zigzagReversals: number;
  captureRatio: number | null;
  inventoryMtmQuote: number | null;
  lastClose: number | null;
  klineCoverage: number | null;
  klineCount: number | null;
  computedAt: number;
}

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
  /** Excluded from realized totals until every fee has a quote valuation. */
  unvalued?: number;
  closedAt: number;
}

export type FeeGapSeverity = "fatal" | "unvalued";
export type FeeGapStatus = "OPEN" | "RESOLVED";

export interface FeeGapRow {
  id: number;
  dedupeKey: string;
  symbol: string;
  clientOrderId: string;
  exchangeOrderId: number | null;
  tradeId: number | null;
  evidenceIdentity: string;
  kind: string;
  severity: FeeGapSeverity;
  status: FeeGapStatus;
  message: string;
  rawPayload: string;
  resolutionPayload: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export type FeeGapInput = Omit<
  FeeGapRow,
  "id" | "status" | "resolutionPayload" | "createdAt" | "updatedAt" | "resolvedAt"
> & { now?: number };

export interface FeeGapResolution {
  feeQuote?: number;
  feeBase?: number;
  unvalued?: boolean;
  alreadyApplied?: boolean;
}

export type DeferredConsequenceKind = "BUY_PAIR" | "SELL_CYCLE";
export interface DeferredConsequenceRow {
  id: number;
  dedupeKey: string;
  clientOrderId: string;
  consequenceKind: DeferredConsequenceKind;
  terminalState: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  buyClientOrderId: string | null;
  buyCostSnapshot: string;
  gapKeys: string;
  consequencePayload: string;
  status: "PENDING" | "APPLIED";
  createdAt: number;
  appliedAt: number | null;
}

export type DeferredConsequenceInput = Omit<
  DeferredConsequenceRow,
  "id" | "status" | "createdAt" | "appliedAt" | "gapKeys"
> & { gapKeys: readonly string[]; now?: number };

export interface CycleScope {
  symbol?: string;
  environment?: LedgerEnvironment;
  /** Safety-only: ambiguous migrated rows count with the selected environment. */
  includeUnknownEnvironment?: boolean;
  /**
   * Safety-only: count cycles whose fee could not be valued.
   *
   * Reporting excludes them, because a PnL figure containing an unpriced fee is
   * not an honest figure. A LOSS BRAKE must include them: an unvalued cycle's
   * recorded pnlQuote understates the loss (the missing fee would only make it
   * worse), so counting it is the conservative direction, and excluding it lets
   * a run of unvalued losing cycles read as zero and never trip the halt.
   */
  includeUnvalued?: boolean;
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

export type CredentialRestrictionStoredState = "verified" | "failed" | "unsupported";
export type CredentialRestrictionMode = "testnet" | "live";

/** One derived credential-restriction snapshot. Raw exchange payloads and key
 * material must never cross this persistence boundary. Because no key
 * identifier is persisted, a same-mode key rotation is indistinguishable:
 * this row describes the key this process last checked. */
export interface CredentialRestrictionRow {
  mode: CredentialRestrictionMode;
  checkedAt: number;
  withdrawalsState: CredentialRestrictionStoredState;
  withdrawalsCompliant: boolean | null;
  spotOnlyState: CredentialRestrictionStoredState;
  spotOnlyCompliant: boolean | null;
  ipRestrictedState: CredentialRestrictionStoredState;
  ipRestrictedCompliant: boolean | null;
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
  feeUnvalued         INTEGER NOT NULL DEFAULT 0 CHECK (feeUnvalued IN (0,1)),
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
  feeUnvalued   INTEGER NOT NULL DEFAULT 0 CHECK (feeUnvalued IN (0,1)),
  createdAt     INTEGER NOT NULL,
  PRIMARY KEY (symbol, tradeId)
);
CREATE INDEX IF NOT EXISTS idx_fills_clientOrderId ON fills (clientOrderId);

CREATE TABLE IF NOT EXISTS disposal_orders (
  clientOrderId TEXT PRIMARY KEY,
  exchangeOrderId INTEGER,
  planId        TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  qty           TEXT NOT NULL,
  price         TEXT NOT NULL,
  status        TEXT NOT NULL,
  executedQty   TEXT NOT NULL DEFAULT '0',
  cummulativeQuoteQty TEXT NOT NULL DEFAULT '0',
  createdAt     INTEGER NOT NULL,
  updatedAt     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disposal_orders_planId ON disposal_orders (planId);

CREATE TABLE IF NOT EXISTS quarantines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  evidenceKey TEXT,
  active      INTEGER NOT NULL CHECK (active IN (0,1)),
  createdAt   INTEGER NOT NULL,
  clearedAt   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_quarantine_symbol
  ON quarantines(symbol) WHERE active = 1;

CREATE TABLE IF NOT EXISTS unknown_execution_reports (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupeKey       TEXT NOT NULL UNIQUE,
  symbol          TEXT NOT NULL,
  clientOrderId   TEXT NOT NULL,
  exchangeOrderId INTEGER NOT NULL,
  status          TEXT NOT NULL,
  rawPayload      TEXT NOT NULL,
  createdAt       INTEGER NOT NULL
);

-- A positive adjustment is base inventory whose provenance is explicitly
-- manual rather than a bot BUY. It is a first-class representation, including
-- sub-step dust; it is never inferred or auto-cleared by reconciliation.
CREATE TABLE IF NOT EXISTS inventory_adjustments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol         TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('MANUAL_INVENTORY','DUST')),
  qty            TEXT NOT NULL,
  costBasisQuote REAL NOT NULL,
  note           TEXT NOT NULL,
  createdAt      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS imported_sell_origins (
  clientOrderId  TEXT PRIMARY KEY,
  origin         TEXT NOT NULL,
  originalQty    TEXT NOT NULL,
  costBasisQuote REAL NOT NULL,
  createdAt      INTEGER NOT NULL
);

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
  unvalued         INTEGER NOT NULL DEFAULT 0 CHECK (unvalued IN (0,1)),
  closedAt          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cycles_closedAt ON cycles (closedAt);

CREATE TABLE IF NOT EXISTS fee_gaps (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupeKey         TEXT NOT NULL UNIQUE,
  symbol            TEXT NOT NULL,
  clientOrderId     TEXT NOT NULL,
  exchangeOrderId   INTEGER,
  tradeId           INTEGER,
  evidenceIdentity  TEXT NOT NULL,
  kind              TEXT NOT NULL,
  severity          TEXT NOT NULL CHECK (severity IN ('fatal','unvalued')),
  status            TEXT NOT NULL CHECK (status IN ('OPEN','RESOLVED')),
  message           TEXT NOT NULL,
  rawPayload        TEXT NOT NULL,
  resolutionPayload TEXT,
  createdAt         INTEGER NOT NULL,
  updatedAt         INTEGER NOT NULL,
  resolvedAt        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_fee_gaps_order_status ON fee_gaps (clientOrderId, status);

CREATE TABLE IF NOT EXISTS deferred_consequences (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupeKey              TEXT NOT NULL UNIQUE,
  clientOrderId          TEXT NOT NULL,
  consequenceKind        TEXT NOT NULL CHECK (consequenceKind IN ('BUY_PAIR','SELL_CYCLE')),
  terminalState          TEXT NOT NULL,
  executedQty            TEXT NOT NULL,
  cummulativeQuoteQty    TEXT NOT NULL,
  buyClientOrderId       TEXT,
  buyCostSnapshot        TEXT NOT NULL,
  gapKeys                TEXT NOT NULL,
  consequencePayload     TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('PENDING','APPLIED')),
  createdAt              INTEGER NOT NULL,
  appliedAt              INTEGER
);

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

-- A monotonic, per-symbol invalidation token for the exact inventory cache.
-- Triggers keep it correct even when a recovery tool writes through another
-- GridStore connection; the status path only reads this one-row index entry.
CREATE TABLE IF NOT EXISTS inventory_revisions (
  symbol   TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS trg_inventory_orders_insert AFTER INSERT ON orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (NEW.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_orders_update AFTER UPDATE ON orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
  INSERT INTO inventory_revisions (symbol, revision)
  SELECT NEW.symbol, 1 WHERE NEW.symbol <> OLD.symbol
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_orders_delete AFTER DELETE ON orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_inventory_disposals_insert AFTER INSERT ON disposal_orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (NEW.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_disposals_update AFTER UPDATE ON disposal_orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
  INSERT INTO inventory_revisions (symbol, revision)
  SELECT NEW.symbol, 1 WHERE NEW.symbol <> OLD.symbol
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_disposals_delete AFTER DELETE ON disposal_orders BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_inventory_adjustments_insert AFTER INSERT ON inventory_adjustments BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (NEW.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_adjustments_update AFTER UPDATE ON inventory_adjustments BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
  INSERT INTO inventory_revisions (symbol, revision)
  SELECT NEW.symbol, 1 WHERE NEW.symbol <> OLD.symbol
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_adjustments_delete AFTER DELETE ON inventory_adjustments BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_inventory_pending_insert AFTER INSERT ON pending_pairs BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (NEW.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_pending_update AFTER UPDATE ON pending_pairs BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
  INSERT INTO inventory_revisions (symbol, revision)
  SELECT NEW.symbol, 1 WHERE NEW.symbol <> OLD.symbol
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_pending_delete AFTER DELETE ON pending_pairs BEGIN
  INSERT INTO inventory_revisions (symbol, revision) VALUES (OLD.symbol, 1)
  ON CONFLICT(symbol) DO UPDATE SET revision = revision + 1;
END;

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
  -- 22.1: end-of-day unrealized mark, signed. NULLABLE on purpose — rows
  -- written before this column existed have no mark, and NULL must reach the
  -- validation harness as "cannot compute", never as zero (which would claim
  -- the bot was flat on precisely the days we have no data for).
  inventoryMtmQuote      REAL,
  -- 23.3: the day's closing price, so charts read the ledger, not klines.
  lastClose              REAL,
  -- 23.3: observed klines / elapsed minutes when the row was computed. The
  -- in-process ledger never lets a lower-coverage pass overwrite a higher one,
  -- so a restart's hour of candles cannot rewrite a whole day's capture ratio.
  klineCoverage          REAL,
  klineCount             INTEGER,
  computedAt             INTEGER NOT NULL,
  PRIMARY KEY (day, generation, source)
);

-- 22.3: the market price when a generation first armed its grid, so the
-- buy-and-hold benchmark can be computed for a real ledger and not only for a
-- backtest that still has its klines. Written once, best-effort, never
-- updated; a missing row means the benchmark is not computable for that
-- generation and is never back-filled by guessing.
CREATE TABLE IF NOT EXISTS generation_starts (
  generation  INTEGER NOT NULL,
  symbol      TEXT    NOT NULL,
  environment TEXT    NOT NULL,
  startedAt   INTEGER NOT NULL,
  entryPrice  TEXT    NOT NULL,
  PRIMARY KEY (generation, symbol, environment)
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

CREATE TABLE IF NOT EXISTS web_session_ips (
  sessionId   TEXT NOT NULL,
  ip          TEXT NOT NULL,
  firstSeenAt INTEGER NOT NULL,
  PRIMARY KEY (sessionId, ip)
);
CREATE INDEX IF NOT EXISTS idx_web_session_ips_session ON web_session_ips (sessionId);

-- Amendment 2026-08-14: exactly one derived credential-restriction snapshot.
-- Never persist the API response, a key identifier, or credential material.
CREATE TABLE IF NOT EXISTS credential_restrictions (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  mode                     TEXT NOT NULL CHECK (mode IN ('testnet','live')),
  checkedAt                INTEGER NOT NULL,
  withdrawalsState         TEXT NOT NULL CHECK (withdrawalsState IN ('verified','failed','unsupported')),
  withdrawalsCompliant     INTEGER CHECK (withdrawalsCompliant IN (0,1)),
  spotOnlyState            TEXT NOT NULL CHECK (spotOnlyState IN ('verified','failed','unsupported')),
  spotOnlyCompliant        INTEGER CHECK (spotOnlyCompliant IN (0,1)),
  ipRestrictedState        TEXT NOT NULL CHECK (ipRestrictedState IN ('verified','failed','unsupported')),
  ipRestrictedCompliant    INTEGER CHECK (ipRestrictedCompliant IN (0,1))
);
`;

/**
 * Default lock wait (19.2). `report`, `scan` and `lab --report` open their own
 * handle on the same file while the engine is writing; without this pragma
 * SQLite fails a contended write instantly with SQLITE_BUSY. Five seconds is
 * far longer than any write this bot makes (all sub-millisecond), so a wait
 * that actually expires means something is wedged, not merely busy.
 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const REQUIRED_SCHEMA_VERSION = 14;

export class GridStore {
  readonly #db: Database.Database;
  readonly #inventoryCache = new Map<string, { revision: number; snapshot: LedgerInventorySnapshot }>();
  #ledgerInventoryRecomputations = 0;

  constructor(path: string, busyTimeoutMs: number = DEFAULT_BUSY_TIMEOUT_MS) {
    this.#db = new Database(path);
    // Before the schema exec below: creating tables is itself a write that can
    // hit a lock held by an already-running process.
    this.#db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.exec(SCHEMA);
    this.#assertSchemaNotNewer();
    this.#migrate();
  }

  /**
   * Refuse a database written by a NEWER build.
   *
   * Migrations here are additive and forward-only, so an older binary opening a
   * newer ledger cannot understand columns it has never heard of — and would
   * silently re-stamp the version downward, hiding the fact. Older-to-newer is
   * the supported direction and proceeds through #migrate.
   */
  #assertSchemaNotNewer(): void {
    const raw = this.#db.prepare(`SELECT value FROM meta WHERE key = 'schemaVersion'`).get() as
      { value: string } | undefined;
    const found = raw === undefined ? null : Number(raw.value);
    if (found !== null && Number.isFinite(found) && found > REQUIRED_SCHEMA_VERSION) {
      throw new Error(
        `database schema version ${found} is newer than this build understands ` +
          `(${REQUIRED_SCHEMA_VERSION}) — run the newer build, or restore a matching backup; ` +
          "refusing to open a ledger written by a future version",
      );
    }
  }

  /** Additive, idempotent column migrations for DBs created before a schema
   *  addition (CREATE TABLE IF NOT EXISTS never alters an existing table). */
  #migrate(): void {
    const credentialCols = this.#db.prepare(`PRAGMA table_info(credential_restrictions)`).all() as {
      name: string;
    }[];
    if (!credentialCols.some((c) => c.name === "mode")) {
      // An existing row cannot be assigned a mode safely. Discard it so the
      // verifier reports unknown until it checks the running configuration.
      this.#db.transaction(() => {
        this.#db.exec(`DROP TABLE credential_restrictions`);
        this.#db.exec(`
          CREATE TABLE credential_restrictions (
            id                       INTEGER PRIMARY KEY CHECK (id = 1),
            mode                     TEXT NOT NULL CHECK (mode IN ('testnet','live')),
            checkedAt                INTEGER NOT NULL,
            withdrawalsState         TEXT NOT NULL CHECK (withdrawalsState IN ('verified','failed','unsupported')),
            withdrawalsCompliant     INTEGER CHECK (withdrawalsCompliant IN (0,1)),
            spotOnlyState            TEXT NOT NULL CHECK (spotOnlyState IN ('verified','failed','unsupported')),
            spotOnlyCompliant        INTEGER CHECK (spotOnlyCompliant IN (0,1)),
            ipRestrictedState        TEXT NOT NULL CHECK (ipRestrictedState IN ('verified','failed','unsupported')),
            ipRestrictedCompliant    INTEGER CHECK (ipRestrictedCompliant IN (0,1))
          )
        `);
      })();
    }
    const orderCols = this.#db.prepare(`PRAGMA table_info(orders)`).all() as { name: string }[];
    if (!orderCols.some((c) => c.name === "feeUnvalued")) {
      this.#db.exec(
        `ALTER TABLE orders ADD COLUMN feeUnvalued INTEGER NOT NULL DEFAULT 0 CHECK (feeUnvalued IN (0,1))`,
      );
    }
    const fillCols = this.#db.prepare(`PRAGMA table_info(fills)`).all() as { name: string }[];
    if (!fillCols.some((c) => c.name === "feeUnvalued")) {
      this.#db.exec(
        `ALTER TABLE fills ADD COLUMN feeUnvalued INTEGER NOT NULL DEFAULT 0 CHECK (feeUnvalued IN (0,1))`,
      );
    }
    const disposalCols = this.#db.prepare(`PRAGMA table_info(disposal_orders)`).all() as { name: string }[];
    if (!disposalCols.some((c) => c.name === "exchangeOrderId")) {
      this.#db.exec(`ALTER TABLE disposal_orders ADD COLUMN exchangeOrderId INTEGER`);
    }
    if (!disposalCols.some((c) => c.name === "cummulativeQuoteQty")) {
      this.#db.exec(`ALTER TABLE disposal_orders ADD COLUMN cummulativeQuoteQty TEXT NOT NULL DEFAULT '0'`);
    }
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
    this.#db.exec(
      `UPDATE pending_pairs SET sourceClientOrderId = originClientOrderId WHERE sourceClientOrderId = ''`,
    );
    const duplicateCycle = this.#db
      .prepare(
        `SELECT sellClientOrderId, COUNT(*) AS n FROM cycles GROUP BY sellClientOrderId HAVING n > 1 LIMIT 1`,
      )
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
    this.#db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_pairs_source ON pending_pairs (sourceClientOrderId)`,
    );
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
    if (!cycleCols.some((c) => c.name === "unvalued")) {
      this.#db.exec(
        `ALTER TABLE cycles ADD COLUMN unvalued INTEGER NOT NULL DEFAULT 0 CHECK (unvalued IN (0,1))`,
      );
    }
    const badGap = this.#db
      .prepare(
        `SELECT dedupeKey FROM fee_gaps WHERE status NOT IN ('OPEN','RESOLVED') OR severity NOT IN ('fatal','unvalued') LIMIT 1`,
      )
      .get() as { dedupeKey: string } | undefined;
    if (badGap) throw new Error(`database migration refused: invalid fee gap ${badGap.dedupeKey}`);
    const badDeferral = this.#db
      .prepare(
        `SELECT dedupeKey FROM deferred_consequences WHERE status NOT IN ('PENDING','APPLIED') LIMIT 1`,
      )
      .get() as { dedupeKey: string } | undefined;
    if (badDeferral)
      throw new Error(`database migration refused: invalid deferred consequence ${badDeferral.dedupeKey}`);
    const duplicateDeferral = this.#db
      .prepare(
        `SELECT clientOrderId, COUNT(*) AS n FROM deferred_consequences WHERE status = 'PENDING' GROUP BY clientOrderId HAVING n > 1 LIMIT 1`,
      )
      .get() as { clientOrderId: string; n: number } | undefined;
    if (duplicateDeferral) {
      throw new Error(
        `database migration refused: ${duplicateDeferral.n} pending deferred consequences share order ${duplicateDeferral.clientOrderId}`,
      );
    }
    this.#db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_deferred_pending_order ON deferred_consequences (clientOrderId) WHERE status = 'PENDING'`,
    );
    const collision = this.#db
      .prepare(`SELECT o.clientOrderId FROM orders o JOIN disposal_orders d USING (clientOrderId) LIMIT 1`)
      .get() as { clientOrderId: string } | undefined;
    if (collision) {
      throw new Error(
        `database migration refused: clientOrderId ${collision.clientOrderId} exists in both authorized ledgers`,
      );
    }
    const dailyStatsCols = this.#db.prepare(`PRAGMA table_info(daily_stats)`).all() as {
      name: string;
    }[];
    if (!dailyStatsCols.some((c) => c.name === "inventoryMtmQuote")) {
      // No DEFAULT: existing rows must stay NULL. A default of 0 here would
      // silently fabricate a flat inventory for every pre-migration day (22.1).
      this.#db.exec(`ALTER TABLE daily_stats ADD COLUMN inventoryMtmQuote REAL`);
    }
    if (!dailyStatsCols.some((c) => c.name === "lastClose")) {
      this.#db.exec(`ALTER TABLE daily_stats ADD COLUMN lastClose REAL`);
    }
    if (!dailyStatsCols.some((c) => c.name === "klineCoverage")) {
      this.#db.exec(`ALTER TABLE daily_stats ADD COLUMN klineCoverage REAL`);
    }
    if (!dailyStatsCols.some((c) => c.name === "klineCount")) {
      this.#db.exec(`ALTER TABLE daily_stats ADD COLUMN klineCount INTEGER`);
    }
    const bankCols = this.#db.prepare(`PRAGMA table_info(bank)`).all() as { name: string }[];
    if (!bankCols.some((c) => c.name === "environment")) {
      this.#db.exec(`ALTER TABLE bank ADD COLUMN environment TEXT NOT NULL DEFAULT 'unknown'`);
    }
    this.#db.exec(
      `INSERT OR IGNORE INTO web_session_ips (sessionId, ip, firstSeenAt)
       SELECT id, ip, createdAt FROM web_sessions`,
    );
    this.setMeta("schemaVersion", String(REQUIRED_SCHEMA_VERSION));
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
    if (this.getDisposal(o.clientOrderId)) {
      throw new Error(`authorized-ledger collision for ${o.clientOrderId}: already in disposal ledger`);
    }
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
        return this.addPendingPair(pending);
      }
      this.#assertEquivalentOrSettledPendingPair(pending);
      return false;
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
      this.removePendingPairForReplacement(r.clientOrderId);
      const inserted = this.recordCycle(cycle);
      if (!inserted) {
        this.#assertEquivalentCycle(cycle);
        if (pending) this.replacePendingPairForSource(pending);
        else this.removePendingPairForSource(r.clientOrderId);
        return false;
      }
      if (pending) this.replacePendingPairForSource(pending);
      else this.removePendingPairForSource(r.clientOrderId);
      return inserted;
    })();
  }

  /** Commit a canceled, never-filled SELL and the still-owed remainder. */
  applyCanceledSellConsequence(
    r: {
      clientOrderId: string;
      status: OrderStatus;
      executedQty: string;
      cummulativeQuoteQty: string;
      exchangeOrderId?: number;
      now?: number;
    },
    pending?: PendingPairInput,
  ): boolean {
    return this.#db.transaction(() => {
      const known = this.applyOrderState(r);
      if (!known) return false;
      this.removePendingPairForReplacement(r.clientOrderId);
      if (pending) this.replacePendingPairForSource(pending);
      else this.removePendingPairForSource(r.clientOrderId);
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
    feeUnvalued?: boolean;
    now?: number;
  }): "applied" | "duplicate" | "unknown-order" {
    return this.#db.transaction(() => {
      const known = this.#db.prepare(`SELECT 1 FROM orders WHERE clientOrderId = ?`).get(t.clientOrderId);
      if (known === undefined) return "unknown-order" as const;
      const inserted = this.#db
        .prepare(
          `INSERT OR IGNORE INTO fills
             (symbol, tradeId, clientOrderId, feeAsset, feeRaw, feeQuote, feeBase, feeUnvalued, createdAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.symbol,
          t.tradeId,
          t.clientOrderId,
          t.feeAsset,
          t.feeRaw,
          t.feeQuote,
          t.feeBase,
          t.feeUnvalued ? 1 : 0,
          t.now ?? Date.now(),
        );
      if (inserted.changes === 0) return "duplicate" as const;
      this.#db
        .prepare(
          `UPDATE orders SET feeQuote = feeQuote + ?, feeBase = feeBase + ?,
             feeUnvalued = MAX(feeUnvalued, ?), updatedAt = ?
           WHERE clientOrderId = ?`,
        )
        .run(t.feeQuote, t.feeBase, t.feeUnvalued ? 1 : 0, t.now ?? Date.now(), t.clientOrderId);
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
    if (this.getOrder(d.clientOrderId)) {
      throw new Error(`authorized-ledger collision for ${d.clientOrderId}: already in grid ledger`);
    }
    const now = d.now ?? Date.now();
    this.#db
      .prepare(
        `INSERT INTO disposal_orders
           (clientOrderId, planId, symbol, qty, price, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 'PENDING_NEW', ?, ?)`,
      )
      .run(d.clientOrderId, d.planId, d.symbol, d.qty, d.price, now, now);
  }

  updateDisposal(
    clientOrderId: string,
    status: string,
    executedQty: string,
    now = Date.now(),
    exchangeOrderId?: number,
    cummulativeQuoteQty?: string,
  ): void {
    this.#db
      .prepare(
        `UPDATE disposal_orders SET status = ?, executedQty = ?, updatedAt = ?,
           exchangeOrderId = COALESCE(?, exchangeOrderId),
           cummulativeQuoteQty = COALESCE(?, cummulativeQuoteQty)
         WHERE clientOrderId = ?`,
      )
      .run(status, executedQty, now, exchangeOrderId ?? null, cummulativeQuoteQty ?? null, clientOrderId);
  }

  getDisposal(clientOrderId: string): DisposalRow | undefined {
    return this.#db.prepare(`SELECT * FROM disposal_orders WHERE clientOrderId = ?`).get(clientOrderId) as
      DisposalRow | undefined;
  }

  openDisposals(symbol?: string): DisposalRow[] {
    if (symbol !== undefined) {
      return this.#db
        .prepare(
          `SELECT * FROM disposal_orders
           WHERE symbol = ? AND status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED')
           ORDER BY createdAt`,
        )
        .all(symbol) as DisposalRow[];
    }
    return this.#db
      .prepare(
        `SELECT * FROM disposal_orders WHERE status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED') ORDER BY createdAt`,
      )
      .all() as DisposalRow[];
  }

  /** Authorized ownership lookup. A collision is corruption, never precedence. */
  getAuthorizedOrder(clientOrderId: string): AuthorizedOrder | undefined {
    const grid = this.getOrder(clientOrderId);
    const disposal = this.getDisposal(clientOrderId);
    if (grid && disposal) {
      throw new Error(`authorized-ledger collision for ${clientOrderId}`);
    }
    if (grid) return { kind: "grid", row: grid };
    if (disposal) return { kind: "disposal", row: disposal };
    return undefined;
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
    if (this.getDisposal(o.clientOrderId)) {
      throw new Error(`authorized-ledger collision for ${o.clientOrderId}: already in disposal ledger`);
    }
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

  openProtectiveSells(symbol: string): OrderRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM orders
         WHERE symbol = ? AND side = 'SELL' AND status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED')
         ORDER BY createdAt`,
      )
      .all(symbol) as OrderRow[];
  }

  /** Open SELLs (imported ones) with no filled source BUY. Cancelled, they cannot
   *  become a PENDING_PAIR, so their coin would be left with no SELL. */
  sellsWithoutSourceBuy(symbol: string): string[] {
    return this.openProtectiveSells(symbol)
      .filter((sell) => {
        const buy = sell.pairClientOrderId ? this.getOrder(sell.pairClientOrderId) : undefined;
        return !(buy?.side === "BUY" && Number(buy.executedQty) > 0);
      })
      .map((sell) => sell.clientOrderId);
  }

  /** First unused trade id. A simulated exchange must not reuse one: applyTrade
   *  takes a known id for a duplicate and drops the fill's fee. */
  nextTradeId(symbol: string): number {
    const row = this.#db.prepare(`SELECT MAX(tradeId) AS last FROM fills WHERE symbol = ?`).get(symbol) as {
      last: number | null;
    };
    return (row.last ?? 0) + 1;
  }

  /** Latest durable write-ahead placement for a symbol, across both authorized
   * ledgers. Migration seals record this so an internally inconsistent or
   * hand-edited cutoff is refused before it can be promoted. */
  latestPlacementAt(symbol: string): number | null {
    const row = this.#db
      .prepare(
        `SELECT MAX(createdAt) AS createdAt FROM (
           SELECT createdAt FROM orders WHERE symbol = ?
           UNION ALL
           SELECT createdAt FROM disposal_orders WHERE symbol = ?
         )`,
      )
      .get(symbol, symbol) as { createdAt: number | null };
    return row.createdAt;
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

  addPendingPair(p: PendingPairInput): boolean {
    const inserted = this.#db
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
    if (inserted.changes > 0) return true;
    this.#assertEquivalentPendingPair(p);
    return false;
  }

  /** Exchange terminal truth supersedes a cancel-time estimate. The source
   * identity stays unique, while qty/cost can shrink after a cancel/fill race. */
  replacePendingPairForSource(p: PendingPairInput): void {
    const source = p.sourceClientOrderId ?? p.originClientOrderId;
    this.#db.prepare(`DELETE FROM pending_pairs WHERE sourceClientOrderId = ?`).run(source);
    this.addPendingPair({ ...p, sourceClientOrderId: source });
  }

  removePendingPairForSource(sourceClientOrderId: string): void {
    this.#db.prepare(`DELETE FROM pending_pairs WHERE sourceClientOrderId = ?`).run(sourceClientOrderId);
  }

  removePendingPairForReplacement(replacementClientOrderId: string): void {
    this.#db
      .prepare(`DELETE FROM pending_pairs WHERE replacementClientOrderId = ?`)
      .run(replacementClientOrderId);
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
    this.#db.prepare(`UPDATE pending_pairs SET replacementClientOrderId = NULL WHERE id = ?`).run(id);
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
    this.#db.prepare(`DELETE FROM pending_pairs WHERE id = ? AND CAST(dustQty AS REAL) = 0`).run(id);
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

  #assertEquivalentCycle(expected: Omit<CycleRow, "id">): void {
    const actual = this.#db
      .prepare(`SELECT * FROM cycles WHERE sellClientOrderId = ?`)
      .get(expected.sellClientOrderId) as CycleRow | undefined;
    const fields: (keyof Omit<CycleRow, "id">)[] = [
      "symbol",
      "environment",
      "generation",
      "level",
      "buyClientOrderId",
      "sellClientOrderId",
      "buyQuote",
      "sellQuote",
      "feeQuote",
      "pnlQuote",
    ];
    const equivalent =
      actual !== undefined &&
      decimalsEqual(actual.qty, expected.qty) &&
      fields.every((key) => actual[key] === expected[key]) &&
      actual.unvalued === (expected.unvalued ?? 0);
    if (!equivalent) {
      throw new Error(`non-equivalent cycle already exists for SELL ${expected.sellClientOrderId}`);
    }
  }

  #assertEquivalentPendingPair(expected: PendingPairInput): void {
    const source = expected.sourceClientOrderId ?? expected.originClientOrderId;
    const actual = this.#db
      .prepare(`SELECT * FROM pending_pairs WHERE sourceClientOrderId = ?`)
      .get(source) as PendingPairRow | undefined;
    const equivalent =
      actual !== undefined &&
      actual.sourceClientOrderId === source &&
      actual.originClientOrderId === expected.originClientOrderId &&
      actual.symbol === expected.symbol &&
      actual.side === expected.side &&
      decimalsEqual(actual.qty, expected.qty) &&
      decimalsEqual(actual.dustQty, expected.dustQty ?? "0") &&
      actual.costBasisQuote === expected.costBasisQuote;
    if (!equivalent) {
      throw new Error(`non-equivalent inventory obligation already exists for ${source}`);
    }
  }

  #assertEquivalentOrSettledPendingPair(expected: PendingPairInput): void {
    const source = expected.sourceClientOrderId ?? expected.originClientOrderId;
    const actual = this.#db
      .prepare(`SELECT * FROM pending_pairs WHERE sourceClientOrderId = ?`)
      .get(source) as PendingPairRow | undefined;
    if (actual) {
      const sameIdentity =
        actual.sourceClientOrderId === source &&
        actual.originClientOrderId === expected.originClientOrderId &&
        actual.symbol === expected.symbol &&
        actual.side === expected.side;
      const exact =
        sameIdentity &&
        decimalsEqual(actual.qty, expected.qty) &&
        decimalsEqual(actual.dustQty, expected.dustQty ?? "0") &&
        actual.costBasisQuote === expected.costBasisQuote;
      if (exact) return;

      const total = Number(expected.qty) + Number(expected.dustQty ?? "0");
      const settledCost = total > 0 ? (expected.costBasisQuote * Number(expected.dustQty ?? "0")) / total : 0;
      const settledDust =
        sameIdentity &&
        decimalsEqual(actual.qty, "0") &&
        decimalsEqual(actual.dustQty, expected.dustQty ?? "0") &&
        actual.replacementClientOrderId === null &&
        Math.abs(actual.costBasisQuote - settledCost) <= Number.EPSILON * Math.max(1, settledCost);
      if (settledDust && this.#equivalentReplacementFor(expected)) return;
      throw new Error(`non-equivalent inventory obligation already exists for ${source}`);
    }
    if (this.#equivalentReplacementFor(expected)) return;
    throw new Error(`non-equivalent inventory obligation already exists for ${source}`);
  }

  #equivalentReplacementFor(expected: PendingPairInput): boolean {
    const replacements = this.#db
      .prepare(
        `SELECT * FROM orders
       WHERE pairClientOrderId = ?
       ORDER BY createdAt`,
      )
      .all(expected.originClientOrderId) as OrderRow[];
    return replacements.some(
      (replacement) =>
        replacement.pairClientOrderId === expected.originClientOrderId &&
        decimalsEqual(replacement.origQty, expected.qty),
    );
  }

  // ---- fee-integrity evidence and deferred consequences ------------------

  recordFeeGap(g: FeeGapInput): FeeGapRow {
    const now = g.now ?? Date.now();
    const inserted = this.#db
      .prepare(
        `INSERT OR IGNORE INTO fee_gaps
       (dedupeKey, symbol, clientOrderId, exchangeOrderId, tradeId, evidenceIdentity, kind,
        severity, status, message, rawPayload, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)`,
      )
      .run(
        g.dedupeKey,
        g.symbol,
        g.clientOrderId,
        g.exchangeOrderId,
        g.tradeId,
        g.evidenceIdentity,
        g.kind,
        g.severity,
        g.message,
        g.rawPayload,
        now,
        now,
      );
    const row = this.#db.prepare(`SELECT * FROM fee_gaps WHERE dedupeKey = ?`).get(g.dedupeKey) as FeeGapRow;
    if (
      inserted.changes === 0 &&
      (row.symbol !== g.symbol ||
        row.clientOrderId !== g.clientOrderId ||
        row.exchangeOrderId !== g.exchangeOrderId ||
        row.tradeId !== g.tradeId ||
        row.evidenceIdentity !== g.evidenceIdentity ||
        row.kind !== g.kind ||
        row.severity !== g.severity)
    ) {
      throw new Error(`non-equivalent fee gap already exists for ${g.dedupeKey}`);
    }
    return row;
  }

  feeGaps(status?: FeeGapStatus): FeeGapRow[] {
    return status === undefined
      ? (this.#db.prepare(`SELECT * FROM fee_gaps ORDER BY id`).all() as FeeGapRow[])
      : (this.#db.prepare(`SELECT * FROM fee_gaps WHERE status = ? ORDER BY id`).all(status) as FeeGapRow[]);
  }

  openFeeGapsForOrder(clientOrderId: string): FeeGapRow[] {
    return this.#db
      .prepare(`SELECT * FROM fee_gaps WHERE clientOrderId = ? AND status = 'OPEN' ORDER BY id`)
      .all(clientOrderId) as FeeGapRow[];
  }

  hasOpenFeeGaps(severity?: FeeGapSeverity): boolean {
    const row =
      severity === undefined
        ? this.#db.prepare(`SELECT 1 FROM fee_gaps WHERE status = 'OPEN' LIMIT 1`).get()
        : this.#db
            .prepare(`SELECT 1 FROM fee_gaps WHERE status = 'OPEN' AND severity = ? LIMIT 1`)
            .get(severity);
    return row !== undefined;
  }

  /** Open evidence and unapplied consequences both make fee-derived money and
   * inventory totals unsafe. */
  hasFeeIntegrityIssues(): boolean {
    return (
      this.hasOpenFeeGaps() ||
      this.#db.prepare(`SELECT 1 FROM deferred_consequences WHERE status = 'PENDING' LIMIT 1`).get() !==
        undefined
    );
  }

  #resolveFeeGapInTransaction(dedupeKey: string, payload: string, now: number): boolean {
    const gap = this.#db.prepare(`SELECT * FROM fee_gaps WHERE dedupeKey = ?`).get(dedupeKey) as
      FeeGapRow | undefined;
    if (!gap) throw new Error(`fee gap ${dedupeKey} does not exist`);
    if (gap.status === "RESOLVED") return false;
    const values = JSON.parse(payload) as FeeGapResolution;
    const feeQuote = values.feeQuote ?? 0;
    const feeBase = values.feeBase ?? 0;
    if (!Number.isFinite(feeQuote) || feeQuote < 0 || !Number.isFinite(feeBase) || feeBase < 0) {
      throw new Error(`invalid fee resolution for ${dedupeKey}`);
    }

    if (!values.alreadyApplied) {
      let quoteDelta = feeQuote;
      let baseDelta = feeBase;
      if (gap.tradeId !== null) {
        const fill = this.#db
          .prepare(`SELECT * FROM fills WHERE symbol = ? AND tradeId = ?`)
          .get(gap.symbol, gap.tradeId) as FillRow | undefined;
        if (!fill) throw new Error(`fee gap ${dedupeKey} names missing trade ${gap.tradeId}`);
        quoteDelta -= fill.feeQuote;
        baseDelta -= fill.feeBase;
        this.#db
          .prepare(
            `UPDATE fills SET feeQuote = ?, feeBase = ?, feeUnvalued = ?
           WHERE symbol = ? AND tradeId = ?`,
          )
          .run(feeQuote, feeBase, values.unvalued ? 1 : 0, gap.symbol, gap.tradeId);
      }
      this.#db
        .prepare(
          `UPDATE orders SET feeQuote = feeQuote + ?, feeBase = feeBase + ?, updatedAt = ?
         WHERE clientOrderId = ?`,
        )
        .run(quoteDelta, baseDelta, now, gap.clientOrderId);
      const anyUnvaluedFill =
        this.#db
          .prepare(`SELECT 1 FROM fills WHERE clientOrderId = ? AND feeUnvalued = 1 LIMIT 1`)
          .get(gap.clientOrderId) !== undefined;
      this.#db
        .prepare(`UPDATE orders SET feeUnvalued = ? WHERE clientOrderId = ?`)
        .run(anyUnvaluedFill || values.unvalued ? 1 : 0, gap.clientOrderId);

      this.#db
        .prepare(
          `UPDATE cycles SET feeQuote = feeQuote + ?, pnlQuote = pnlQuote - ?
         WHERE sellClientOrderId = ?`,
        )
        .run(quoteDelta, quoteDelta, gap.clientOrderId);
      const order = this.getOrder(gap.clientOrderId);
      if (order?.side === "BUY" && Number(order.executedQty) > 0 && quoteDelta !== 0) {
        this.#db
          .prepare(
            `UPDATE cycles
           SET feeQuote = feeQuote + (? * CAST(qty AS REAL) / ?),
               pnlQuote = pnlQuote - (? * CAST(qty AS REAL) / ?)
           WHERE buyClientOrderId = ?`,
          )
          .run(
            quoteDelta,
            Number(order.executedQty),
            quoteDelta,
            Number(order.executedQty),
            gap.clientOrderId,
          );
        this.#db
          .prepare(
            `UPDATE pending_pairs
           SET costBasisQuote = costBasisQuote +
             (? * (CAST(qty AS REAL) + CAST(dustQty AS REAL)) / ?)
           WHERE sourceClientOrderId = ?`,
          )
          .run(quoteDelta, Number(order.executedQty), gap.clientOrderId);
      }
      this.#db
        .prepare(
          `UPDATE cycles
         SET unvalued = CASE WHEN
           COALESCE((SELECT feeUnvalued FROM orders WHERE clientOrderId = cycles.buyClientOrderId), 0) = 1 OR
           COALESCE((SELECT feeUnvalued FROM orders WHERE clientOrderId = cycles.sellClientOrderId), 0) = 1
         THEN 1 ELSE 0 END
         WHERE buyClientOrderId = ? OR sellClientOrderId = ?`,
        )
        .run(gap.clientOrderId, gap.clientOrderId);
    }

    this.#db
      .prepare(
        `UPDATE fee_gaps SET status = 'RESOLVED', resolutionPayload = ?, updatedAt = ?, resolvedAt = ?
       WHERE dedupeKey = ? AND status = 'OPEN'`,
      )
      .run(payload, now, now, dedupeKey);
    return true;
  }

  /** Resolve a named gap which has no deferred consequence to apply. */
  resolveFeeGap(dedupeKey: string, payload: string, now = Date.now()): boolean {
    return this.#db.transaction(() => this.#resolveFeeGapInTransaction(dedupeKey, payload, now))();
  }

  deferConsequence(d: DeferredConsequenceInput): DeferredConsequenceRow {
    if (d.gapKeys.length === 0) throw new Error(`deferred consequence ${d.dedupeKey} has no fee gaps`);
    const now = d.now ?? Date.now();
    const gapKeys = JSON.stringify([...d.gapKeys].sort());
    const inserted = this.#db
      .prepare(
        `INSERT OR IGNORE INTO deferred_consequences
       (dedupeKey, clientOrderId, consequenceKind, terminalState, executedQty,
        cummulativeQuoteQty, buyClientOrderId, buyCostSnapshot, gapKeys,
        consequencePayload, status, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      )
      .run(
        d.dedupeKey,
        d.clientOrderId,
        d.consequenceKind,
        d.terminalState,
        d.executedQty,
        d.cummulativeQuoteQty,
        d.buyClientOrderId,
        d.buyCostSnapshot,
        gapKeys,
        d.consequencePayload,
        now,
      );
    const row = this.#db
      .prepare(`SELECT * FROM deferred_consequences WHERE dedupeKey = ?`)
      .get(d.dedupeKey) as DeferredConsequenceRow;
    if (
      inserted.changes === 0 &&
      (row.clientOrderId !== d.clientOrderId ||
        row.consequenceKind !== d.consequenceKind ||
        row.terminalState !== d.terminalState ||
        !decimalsEqual(row.executedQty, d.executedQty) ||
        !decimalsEqual(row.cummulativeQuoteQty, d.cummulativeQuoteQty) ||
        row.buyClientOrderId !== d.buyClientOrderId ||
        row.buyCostSnapshot !== d.buyCostSnapshot ||
        row.gapKeys !== gapKeys ||
        row.consequencePayload !== d.consequencePayload)
    ) {
      throw new Error(`non-equivalent deferred consequence already exists for ${d.dedupeKey}`);
    }
    return row;
  }

  deferredConsequences(status?: "PENDING" | "APPLIED"): DeferredConsequenceRow[] {
    return status === undefined
      ? (this.#db
          .prepare(`SELECT * FROM deferred_consequences ORDER BY id`)
          .all() as DeferredConsequenceRow[])
      : (this.#db
          .prepare(`SELECT * FROM deferred_consequences WHERE status = ? ORDER BY id`)
          .all(status) as DeferredConsequenceRow[]);
  }

  /**
   * Manual/REST-backfill resolution boundary. The caller derives the resolved
   * consequence from the immutable snapshot in the deferral; this transaction
   * resolves every named gap, verifies none remain, applies the terminal state
   * and consequence, then marks the deferral applied.
   */
  resolveDeferredConsequence(input: {
    id: number;
    resolutions: readonly { dedupeKey: string; payload: string }[];
    state: Parameters<GridStore["applyOrderState"]>[0];
    pending?: PendingPairInput;
    cycle?: Omit<CycleRow, "id">;
    now?: number;
  }): boolean {
    return this.#db.transaction(() => {
      const d = this.#db.prepare(`SELECT * FROM deferred_consequences WHERE id = ?`).get(input.id) as
        DeferredConsequenceRow | undefined;
      if (!d) throw new Error(`deferred consequence ${input.id} does not exist`);
      if (d.status === "APPLIED") return false;
      const required = JSON.parse(d.gapKeys) as string[];
      const allowed = new Set(required);
      const now = input.now ?? Date.now();
      for (const resolution of input.resolutions) {
        if (!allowed.has(resolution.dedupeKey)) {
          throw new Error(`fee gap ${resolution.dedupeKey} is not required by deferral ${d.id}`);
        }
        this.#resolveFeeGapInTransaction(resolution.dedupeKey, resolution.payload, now);
      }
      const stillOpen = this.#db
        .prepare(
          `SELECT dedupeKey FROM fee_gaps WHERE dedupeKey IN (${required.map(() => "?").join(",")}) AND status != 'RESOLVED' LIMIT 1`,
        )
        .get(...required) as { dedupeKey: string } | undefined;
      if (stillOpen) throw new Error(`fee gap ${stillOpen.dedupeKey} remains unresolved`);
      if (input.state.clientOrderId !== d.clientOrderId)
        throw new Error(`resolved consequence order mismatch`);
      const terminal = JSON.parse(d.terminalState) as Parameters<GridStore["applyOrderState"]>[0];
      if (
        input.state.status !== terminal.status ||
        !decimalsEqual(input.state.executedQty, terminal.executedQty) ||
        !decimalsEqual(input.state.cummulativeQuoteQty, terminal.cummulativeQuoteQty) ||
        (input.state.exchangeOrderId ?? null) !== (terminal.exchangeOrderId ?? null)
      ) {
        throw new Error(`resolved consequence terminal state mismatch for ${d.clientOrderId}`);
      }
      if (d.consequenceKind === "BUY_PAIR") {
        if (!input.pending || input.cycle)
          throw new Error(`BUY_PAIR resolution requires exactly one pending pair`);
        this.applyOrderStateWithPendingPair(input.state, input.pending);
      } else {
        if (!input.cycle) throw new Error(`SELL_CYCLE resolution requires a cycle`);
        this.applyTerminalSellConsequence(input.state, input.cycle, input.pending);
      }
      this.#db
        .prepare(
          `UPDATE deferred_consequences SET status = 'APPLIED', appliedAt = ? WHERE id = ? AND status = 'PENDING'`,
        )
        .run(now, d.id);
      return true;
    })();
  }

  // ---- cycles / PnL ----

  recordCycle(c: Omit<CycleRow, "id">): boolean {
    const inserted = this.#db
      .prepare(
        `INSERT OR IGNORE INTO cycles (symbol, environment, generation, level, qty, buyClientOrderId, sellClientOrderId,
                             buyQuote, sellQuote, feeQuote, pnlQuote, unvalued, closedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        c.unvalued ?? 0,
        c.closedAt,
      );
    return inserted.changes > 0;
  }

  /** Every recorded cycle, oldest first (offline reporting). */
  allCycles(scope: CycleScope = {}): CycleRow[] {
    const { clause, params } = cycleScopeSql(scope);
    return this.#db.prepare(`SELECT * FROM cycles${clause} ORDER BY closedAt`).all(...params) as CycleRow[];
  }

  /** Newest cycles capped for in-process snapshots. Unlike allCycles(), this
   * has a fixed upper bound suitable for periodic work beside the engine. */
  recentCycles(limit: number, scope: CycleScope = {}): CycleRow[] {
    const bounded = Math.max(1, Math.min(10_000, Math.trunc(limit)));
    const { clause, params } = cycleScopeSql(scope);
    const newest = this.#db
      .prepare(`SELECT * FROM cycles${clause} ORDER BY closedAt DESC LIMIT ?`)
      .all(...params, bounded) as CycleRow[];
    return newest.reverse();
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
        `SELECT COALESCE(SUM(pnlQuote), 0) AS pnlQuote, COUNT(*) AS cycles
         FROM cycles WHERE closedAt >= ?${scope.includeUnvalued ? "" : " AND unvalued = 0"}${clause}`,
      )
      .get(sinceMs, ...params) as { pnlQuote: number; cycles: number };
    return r;
  }

  unvaluedCycles(scope: CycleScope = {}): CycleRow[] {
    const { clause, params } = cycleScopeSql(scope, true);
    return this.#db
      .prepare(`SELECT * FROM cycles WHERE unvalued = 1${clause} ORDER BY closedAt`)
      .all(...params) as CycleRow[];
  }

  // ---- ownership-integrity evidence / quarantine -------------------------

  recordUnknownExecutionReport(input: {
    dedupeKey: string;
    symbol: string;
    clientOrderId: string;
    exchangeOrderId: number;
    status: string;
    rawPayload: string;
    now?: number;
  }): UnknownExecutionReportRow {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO unknown_execution_reports
           (dedupeKey, symbol, clientOrderId, exchangeOrderId, status, rawPayload, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.dedupeKey,
        input.symbol,
        input.clientOrderId,
        input.exchangeOrderId,
        input.status,
        input.rawPayload,
        input.now ?? Date.now(),
      );
    return this.#db
      .prepare(`SELECT * FROM unknown_execution_reports WHERE dedupeKey = ?`)
      .get(input.dedupeKey) as UnknownExecutionReportRow;
  }

  unknownExecutionReports(): UnknownExecutionReportRow[] {
    return this.#db
      .prepare(`SELECT * FROM unknown_execution_reports ORDER BY id`)
      .all() as UnknownExecutionReportRow[];
  }

  activateQuarantine(symbol: string, reason: string, evidenceKey?: string, now = Date.now()): QuarantineRow {
    return this.#db.transaction(() => {
      const current = this.activeQuarantine(symbol);
      if (current) return current;
      this.#db
        .prepare(
          `INSERT INTO quarantines (symbol, reason, evidenceKey, active, createdAt)
           VALUES (?, ?, ?, 1, ?)`,
        )
        .run(symbol, reason, evidenceKey ?? null, now);
      return this.activeQuarantine(symbol)!;
    })();
  }

  activeQuarantine(symbol?: string): QuarantineRow | undefined {
    return (
      symbol === undefined
        ? this.#db.prepare(`SELECT * FROM quarantines WHERE active = 1 ORDER BY id DESC LIMIT 1`).get()
        : this.#db
            .prepare(`SELECT * FROM quarantines WHERE active = 1 AND symbol = ? ORDER BY id DESC LIMIT 1`)
            .get(symbol)
    ) as QuarantineRow | undefined;
  }

  /** Operator recovery only: callers perform import/resolution in this transaction. */
  clearQuarantineWith<T>(symbol: string, recovery: () => T, now = Date.now()): T {
    return this.#db.transaction(() => {
      const active = this.activeQuarantine(symbol);
      if (!active) throw new Error(`${symbol}: no active quarantine to clear`);
      const result = recovery();
      this.#db
        .prepare(`UPDATE quarantines SET active = 0, clearedAt = ? WHERE id = ? AND active = 1`)
        .run(now, active.id);
      return result;
    })();
  }

  recordInventoryAdjustment(input: {
    symbol: string;
    kind: "MANUAL_INVENTORY" | "DUST";
    qty: string;
    costBasisQuote: number;
    note: string;
    now?: number;
  }): InventoryAdjustmentRow {
    if (!(Number(input.qty) >= 0) || !Number.isFinite(input.costBasisQuote) || input.costBasisQuote < 0) {
      throw new Error("inventory adjustment requires non-negative quantity and cost basis");
    }
    const result = this.#db
      .prepare(
        `INSERT INTO inventory_adjustments (symbol, kind, qty, costBasisQuote, note, createdAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.symbol, input.kind, input.qty, input.costBasisQuote, input.note, input.now ?? Date.now());
    return this.#db
      .prepare(`SELECT * FROM inventory_adjustments WHERE id = ?`)
      .get(result.lastInsertRowid) as InventoryAdjustmentRow;
  }

  inventoryAdjustments(symbol: string): InventoryAdjustmentRow[] {
    return this.#db
      .prepare(`SELECT * FROM inventory_adjustments WHERE symbol = ? ORDER BY id`)
      .all(symbol) as InventoryAdjustmentRow[];
  }

  /**
   * Bind this whole ledger file to one trading environment. A populated legacy
   * ledger cannot be labelled from the running config: doing so could bless
   * testnet orders as live inventory (or vice versa).
   */
  assertLedgerEnvironment(environment: ActiveLedgerEnvironment): void {
    const stamped = this.getMeta("ledgerEnvironment");
    if (stamped !== undefined) {
      if (!ACTIVE_LEDGER_ENVIRONMENTS.includes(stamped as ActiveLedgerEnvironment)) {
        throw new Error(
          `database ledger environment is ${JSON.stringify(stamped)} but running config is ${environment.toUpperCase()} — ` +
            "repair or restore the database metadata before starting",
        );
      }
      if (stamped !== environment) {
        throw new Error(
          `database ledger environment is ${stamped.toUpperCase()} but running config is ${environment.toUpperCase()} — ` +
            `use a separate ${environment.toUpperCase()} database or restore the config to ${stamped.toUpperCase()}; refusing to mix ledgers`,
        );
      }
      return;
    }

    const populated = this.#db
      .prepare(
        `SELECT 1 AS present
         WHERE EXISTS (SELECT 1 FROM orders)
            OR EXISTS (SELECT 1 FROM fills)
            OR EXISTS (SELECT 1 FROM disposal_orders)
            OR EXISTS (SELECT 1 FROM inventory_adjustments)
            OR EXISTS (SELECT 1 FROM imported_sell_origins)
            OR EXISTS (SELECT 1 FROM pending_pairs)
            OR EXISTS (SELECT 1 FROM cycles)
            OR EXISTS (SELECT 1 FROM bank)`,
      )
      .get() as { present: number } | undefined;
    if (populated) {
      throw new Error(
        `database ledger environment is UNSTAMPED but running config is ${environment.toUpperCase()} — ` +
          "determine the ledger's original environment and use or restore the matching database; refusing to stamp a populated ledger automatically",
      );
    }
    this.setMeta("ledgerEnvironment", environment);
  }

  /** Diagnostic used to prove unchanged status reads stay on the bounded cache path. */
  get ledgerInventoryRecomputations(): number {
    return this.#ledgerInventoryRecomputations;
  }

  /**
   * Source-of-truth inventory view. Ownership comes only from executed ledger
   * quantities (plus explicit imported inventory); orders and obligations are
   * measured separately as protection of that ownership.
   */
  ledgerInventory(symbol: string, environment: ActiveLedgerEnvironment): LedgerInventorySnapshot {
    this.assertLedgerEnvironment(environment);
    const revisionRow = this.#db
      .prepare(`SELECT revision FROM inventory_revisions WHERE symbol = ?`)
      .get(symbol) as { revision: number } | undefined;
    const revision = revisionRow?.revision ?? 0;
    const cached = this.#inventoryCache.get(symbol);
    if (cached?.revision === revision) return { ...cached.snapshot };

    type Lot = { id: string; qty: number; cost: number };
    const orders = this.#db
      .prepare(`SELECT * FROM orders WHERE symbol = ? AND CAST(executedQty AS REAL) > 0 ORDER BY createdAt`)
      .all(symbol) as OrderRow[];
    const lots: Lot[] = orders
      .filter((row) => row.side === "BUY")
      .map((row) => ({
        id: row.clientOrderId,
        qty: Math.max(0, Number(row.executedQty) - row.feeBase),
        cost: Math.max(0, Number(row.cummulativeQuoteQty) + row.feeQuote),
      }));
    const adjustments = this.inventoryAdjustments(symbol);
    for (const adjustment of adjustments) {
      if (adjustment.kind === "MANUAL_INVENTORY") {
        lots.push({
          id: `adjustment:${adjustment.id}`,
          qty: Number(adjustment.qty),
          cost: adjustment.costBasisQuote,
        });
      }
    }

    let approximated = 0;
    const consume = (lot: Lot, qty: number): number => {
      if (!(qty > 0) || !(lot.qty > 0)) return qty;
      const used = Math.min(qty, lot.qty);
      const unitCost = lot.qty > 0 ? lot.cost / lot.qty : 0;
      lot.qty -= used;
      lot.cost = Math.max(0, lot.cost - unitCost * used);
      return qty - used;
    };
    let unallocatedSold = 0;
    for (const sell of orders.filter((row) => row.side === "SELL")) {
      let sold = Math.max(0, Number(sell.executedQty) + sell.feeBase);
      const paired = sell.pairClientOrderId
        ? lots.find((lot) => lot.id === sell.pairClientOrderId)
        : undefined;
      if (paired) sold = consume(paired, sold);
      if (sold > 1e-12) unallocatedSold += sold;
    }
    const disposalSold = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(executedQty AS REAL)), 0) AS qty
         FROM disposal_orders WHERE symbol = ?`,
      )
      .get(symbol) as { qty: number };
    unallocatedSold += disposalSold.qty;
    if (unallocatedSold > 1e-12) approximated++;
    for (const lot of lots) unallocatedSold = consume(lot, unallocatedSold);

    let inventoryBase = lots.reduce((sum, lot) => sum + lot.qty, 0);
    let costQuote = lots.reduce((sum, lot) => sum + lot.cost, 0);
    const dustRows = adjustments.filter((row) => row.kind === "DUST");
    const pendingDust = this.pendingPairs(symbol).filter((row) => row.side === "SELL");
    const trackedDustBase =
      dustRows.reduce((sum, row) => sum + Number(row.qty), 0) +
      pendingDust.reduce((sum, row) => sum + Number(row.dustQty), 0);
    const trackedDustCost =
      dustRows.reduce((sum, row) => sum + row.costBasisQuote, 0) +
      pendingDust.reduce((sum, row) => {
        const totalQty = Number(row.qty) + Number(row.dustQty);
        return sum + (totalQty > 0 ? (row.costBasisQuote * Number(row.dustQty)) / totalQty : 0);
      }, 0);
    inventoryBase = Math.max(0, inventoryBase - trackedDustBase);
    costQuote = Math.max(0, costQuote - trackedDustCost);

    const resting = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(origQty AS REAL) - CAST(executedQty AS REAL)), 0) AS qty
         FROM orders
         WHERE symbol = ? AND side = 'SELL' AND status IN ('NEW','PARTIALLY_FILLED')`,
      )
      .get(symbol) as { qty: number };
    const pending = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM orders replacement
           WHERE replacement.clientOrderId = pending_pairs.replacementClientOrderId
             AND replacement.status IN ('NEW','PARTIALLY_FILLED')
         ) THEN 0 ELSE CAST(qty AS REAL) END), 0) AS qty
         FROM pending_pairs WHERE symbol = ? AND side = 'SELL'`,
      )
      .get(symbol) as { qty: number };
    const disposal = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(qty AS REAL) - CAST(executedQty AS REAL)), 0) AS qty
         FROM disposal_orders
         WHERE symbol = ? AND status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED')`,
      )
      .get(symbol) as { qty: number };
    const representedBase = Math.max(0, resting.qty + pending.qty + disposal.qty);
    const snapshot: LedgerInventorySnapshot = {
      inventoryBase,
      costQuote,
      representedBase,
      unrepresentedBase: Math.max(0, inventoryBase - representedBase),
      trackedDustBase,
      accountBase: inventoryBase + trackedDustBase,
      approximated,
    };
    this.#ledgerInventoryRecomputations++;
    this.#inventoryCache.set(symbol, { revision, snapshot });
    return { ...snapshot };
  }

  /** Current base represented exactly once as a resting SELL, pending SELL
   * obligation/dust, live disposal, or explicit manual adjustment. */
  representedBaseQty(symbol: string, environment: ActiveLedgerEnvironment): number {
    this.assertLedgerEnvironment(environment);
    const grid = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(origQty AS REAL) - CAST(executedQty AS REAL)), 0) AS qty
         FROM orders
         WHERE symbol = ? AND side = 'SELL' AND status IN ('NEW','PARTIALLY_FILLED')`,
      )
      .get(symbol) as { qty: number };
    const openBuy = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(executedQty AS REAL) - feeBase), 0) AS qty
         FROM orders
         WHERE symbol = ? AND side = 'BUY' AND status = 'PARTIALLY_FILLED'
           AND NOT EXISTS (
             SELECT 1 FROM pending_pairs
             WHERE pending_pairs.sourceClientOrderId = orders.clientOrderId
           )`,
      )
      .get(symbol) as { qty: number };
    const pending = this.#db
      .prepare(
        `SELECT COALESCE(SUM(
           CASE WHEN EXISTS (
             SELECT 1 FROM orders replacement
             WHERE replacement.clientOrderId = pending_pairs.replacementClientOrderId
               AND replacement.status IN ('NEW','PARTIALLY_FILLED')
           ) THEN 0 ELSE CAST(qty AS REAL) END
           + CAST(dustQty AS REAL)
         ), 0) AS qty
         FROM pending_pairs WHERE symbol = ? AND side = 'SELL'`,
      )
      .get(symbol) as { qty: number };
    const disposal = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(qty AS REAL) - CAST(executedQty AS REAL)), 0) AS qty
         FROM disposal_orders
         WHERE symbol = ? AND status IN ('PENDING_NEW','NEW','PARTIALLY_FILLED')`,
      )
      .get(symbol) as { qty: number };
    const manual = this.#db
      .prepare(
        `SELECT COALESCE(SUM(CAST(qty AS REAL)), 0) AS qty
         FROM inventory_adjustments WHERE symbol = ?`,
      )
      .get(symbol) as { qty: number };
    return grid.qty + openBuy.qty + pending.qty + disposal.qty + manual.qty;
  }

  recordImportedSellOrigin(input: {
    clientOrderId: string;
    origin: string;
    originalQty: string;
    costBasisQuote: number;
    now?: number;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO imported_sell_origins
           (clientOrderId, origin, originalQty, costBasisQuote, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.clientOrderId,
        input.origin,
        input.originalQty,
        input.costBasisQuote,
        input.now ?? Date.now(),
      );
  }

  getImportedSellOrigin(clientOrderId: string): ImportedSellOriginRow | undefined {
    return this.#db
      .prepare(`SELECT * FROM imported_sell_origins WHERE clientOrderId = ?`)
      .get(clientOrderId) as ImportedSellOriginRow | undefined;
  }

  /** Hold a SQLite write lock across the operator import workflow. */
  beginExclusive(): () => void {
    this.#db.exec("BEGIN EXCLUSIVE");
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#db.exec("COMMIT");
    };
  }

  rollbackExclusive(): void {
    if (this.#db.inTransaction) this.#db.exec("ROLLBACK");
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

  deleteMeta(key: string): void {
    this.#db.prepare(`DELETE FROM meta WHERE key = ?`).run(key);
  }

  // ---- credential restriction verification (2026-08-14 amendment) -------

  setCredentialRestriction(row: CredentialRestrictionRow): void {
    const flag = (value: boolean | null): number | null => (value === null ? null : value ? 1 : 0);
    this.#db
      .prepare(
        `INSERT INTO credential_restrictions (
           id, mode, checkedAt,
           withdrawalsState, withdrawalsCompliant,
           spotOnlyState, spotOnlyCompliant,
           ipRestrictedState, ipRestrictedCompliant
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           mode = excluded.mode,
           checkedAt = excluded.checkedAt,
           withdrawalsState = excluded.withdrawalsState,
           withdrawalsCompliant = excluded.withdrawalsCompliant,
           spotOnlyState = excluded.spotOnlyState,
           spotOnlyCompliant = excluded.spotOnlyCompliant,
           ipRestrictedState = excluded.ipRestrictedState,
           ipRestrictedCompliant = excluded.ipRestrictedCompliant`,
      )
      .run(
        row.mode,
        row.checkedAt,
        row.withdrawalsState,
        flag(row.withdrawalsCompliant),
        row.spotOnlyState,
        flag(row.spotOnlyCompliant),
        row.ipRestrictedState,
        flag(row.ipRestrictedCompliant),
      );
  }

  getCredentialRestriction(): CredentialRestrictionRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT mode, checkedAt,
                withdrawalsState, withdrawalsCompliant,
                spotOnlyState, spotOnlyCompliant,
                ipRestrictedState, ipRestrictedCompliant
         FROM credential_restrictions WHERE id = 1`,
      )
      .get() as
      | {
          mode: CredentialRestrictionMode;
          checkedAt: number;
          withdrawalsState: CredentialRestrictionStoredState;
          withdrawalsCompliant: number | null;
          spotOnlyState: CredentialRestrictionStoredState;
          spotOnlyCompliant: number | null;
          ipRestrictedState: CredentialRestrictionStoredState;
          ipRestrictedCompliant: number | null;
        }
      | undefined;
    if (row === undefined) return undefined;
    const flag = (value: number | null): boolean | null => (value === null ? null : value === 1);
    return {
      mode: row.mode,
      checkedAt: row.checkedAt,
      withdrawalsState: row.withdrawalsState,
      withdrawalsCompliant: flag(row.withdrawalsCompliant),
      spotOnlyState: row.spotOnlyState,
      spotOnlyCompliant: flag(row.spotOnlyCompliant),
      ipRestrictedState: row.ipRestrictedState,
      ipRestrictedCompliant: flag(row.ipRestrictedCompliant),
    };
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
      inventoryMtmQuote?: number | null;
      lastClose?: number | null;
    };
    klineCoverage?: number | null;
    klineCount?: number | null;
    now?: number;
  }): void {
    const s = r.stats;
    this.#db
      .prepare(
        `INSERT INTO daily_stats (day, generation, source, symbol, cycles, grossQuote, feeQuote, netQuote,
           medianCycleMin, medianFillLatencyMin, gateRedPct, outOfRangePct, inventoryPctTW,
           inventoryDrawdownQuote, zigzagReversals, captureRatio, inventoryMtmQuote, lastClose,
           klineCoverage, klineCount, computedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, generation, source) DO UPDATE SET
           symbol = excluded.symbol, cycles = excluded.cycles, grossQuote = excluded.grossQuote,
           feeQuote = excluded.feeQuote, netQuote = excluded.netQuote,
           medianCycleMin = excluded.medianCycleMin, medianFillLatencyMin = excluded.medianFillLatencyMin,
           gateRedPct = excluded.gateRedPct, outOfRangePct = excluded.outOfRangePct,
           inventoryPctTW = excluded.inventoryPctTW, inventoryDrawdownQuote = excluded.inventoryDrawdownQuote,
           zigzagReversals = excluded.zigzagReversals, captureRatio = excluded.captureRatio,
           inventoryMtmQuote = excluded.inventoryMtmQuote, lastClose = excluded.lastClose,
           klineCoverage = excluded.klineCoverage, klineCount = excluded.klineCount,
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
        s.inventoryMtmQuote ?? null,
        s.lastClose ?? null,
        r.klineCoverage ?? null,
        r.klineCount ?? null,
        r.now ?? Date.now(),
      );
  }

  /** Most klines any row for this day was built from, across generations;
   *  null when the day has no row or its rows predate the column. */
  dailyStatsKlineCount(day: string, source: string, symbol: string): number | null {
    const r = this.#db
      .prepare(`SELECT MAX(klineCount) AS n FROM daily_stats WHERE day = ? AND source = ? AND symbol = ?`)
      .get(day, source, symbol) as { n: number | null };
    return r.n;
  }

  /** Realized net PnL of valued cycles closed BEFORE `untilMs` (23.6: the
   *  equity a window carries in from days older than the rows it holds). */
  realizedBefore(untilMs: number, scope: CycleScope = {}): number {
    const { clause, params } = cycleScopeSql(scope, true);
    const r = this.#db
      .prepare(
        `SELECT COALESCE(SUM(pnlQuote), 0) AS pnlQuote FROM cycles WHERE closedAt < ? AND unvalued = 0${clause}`,
      )
      .get(untilMs, ...params) as { pnlQuote: number };
    return r.pnlQuote;
  }

  /**
   * Every event that changes bot-held inventory for `symbol`, in time order,
   * shaped for the daily-stats inventory timeline (22.1). This is the SAME
   * population `ledgerInventory()` reconciles from — grid fills net of base
   * fees, disposals (re-range / rotation flatten) as sells, and manual
   * inventory imports as buys — so the end-of-day mark cannot carry a
   * position the ledger says was disposed of, or omit one it imported.
   */
  inventoryFlow(
    symbol: string,
  ): { ts: number; side: "BUY" | "SELL"; qtyBase: number; quote: number; createdAt?: number }[] {
    const grid = (
      this.#db
        .prepare(`SELECT * FROM orders WHERE symbol = ? AND CAST(executedQty AS REAL) > 0 ORDER BY updatedAt`)
        .all(symbol) as OrderRow[]
    ).map((o) => ({
      ts: o.updatedAt,
      side: o.side,
      qtyBase:
        o.side === "BUY" ? Math.max(0, Number(o.executedQty) - o.feeBase) : Number(o.executedQty) + o.feeBase,
      quote: o.side === "BUY" ? Number(o.cummulativeQuoteQty) + o.feeQuote : Number(o.cummulativeQuoteQty),
      createdAt: o.createdAt,
    }));
    const disposals = (
      this.#db
        .prepare(
          `SELECT executedQty, cummulativeQuoteQty, updatedAt FROM disposal_orders
           WHERE symbol = ? AND CAST(executedQty AS REAL) > 0`,
        )
        .all(symbol) as { executedQty: string; cummulativeQuoteQty: string; updatedAt: number }[]
    ).map((d) => ({
      ts: d.updatedAt,
      side: "SELL" as const,
      qtyBase: Number(d.executedQty),
      quote: Number(d.cummulativeQuoteQty),
    }));
    const imports = this.inventoryAdjustments(symbol)
      .filter((a) => a.kind === "MANUAL_INVENTORY")
      .map((a) => ({
        ts: a.createdAt,
        side: "BUY" as const,
        qtyBase: Number(a.qty),
        quote: a.costBasisQuote,
      }));
    return [...grid, ...disposals, ...imports].sort((a, b) => a.ts - b.ts);
  }

  /** First order time per generation (23.3 day attribution): a day with no
   *  closed cycle belongs to the latest generation that had ARMED by then,
   *  not to whichever generation is current when the row is computed. */
  generationFirstOrderTimes(): { generation: number; firstOrderTs: number }[] {
    return this.#db
      .prepare(
        `SELECT generation, MIN(createdAt) AS firstOrderTs FROM orders GROUP BY generation ORDER BY generation`,
      )
      .all() as { generation: number; firstOrderTs: number }[];
  }

  /** Typed daily_stats rows for one symbol and source, newest LAST, capped.
   *  The web performance snapshot (23.7) reads these; it never computes. */
  dailyStatsRows(scope: { symbol: string; source: string; limit: number }): DailyStatsRow[] {
    const rows = this.#db
      .prepare(
        `SELECT day, generation, source, symbol, cycles, grossQuote, feeQuote, netQuote, gateRedPct,
                outOfRangePct, inventoryPctTW, inventoryDrawdownQuote, zigzagReversals, captureRatio,
                inventoryMtmQuote, lastClose, klineCoverage, klineCount, computedAt
         FROM daily_stats WHERE symbol = ? AND source = ? ORDER BY day DESC, generation DESC LIMIT ?`,
      )
      .all(scope.symbol, scope.source, scope.limit) as DailyStatsRow[];
    return rows.reverse();
  }

  /** One SQL aggregate of recorded fees (23.7): never a scan of every cycle
   *  row on a 30-second heartbeat. Unvalued cycles carry no valued fee. */
  feeTotals(sinceMs: number, scope: CycleScope = {}): { feeQuote: number; cycles: number } {
    const { clause, params } = cycleScopeSql(scope, true);
    return this.#db
      .prepare(
        `SELECT COALESCE(SUM(feeQuote), 0) AS feeQuote, COUNT(*) AS cycles
         FROM cycles WHERE closedAt >= ? AND unvalued = 0${clause}`,
      )
      .get(sinceMs, ...params) as { feeQuote: number; cycles: number };
  }

  /** 22.3: record the market price a generation armed at. Written once and
   *  never updated — a re-range is a new generation and therefore a new row.
   *  Returns whether this call created the row. */
  recordGenerationStart(r: {
    generation: number;
    symbol: string;
    environment: string;
    startedAt: number;
    entryPrice: string;
  }): boolean {
    const info = this.#db
      .prepare(
        `INSERT OR IGNORE INTO generation_starts (generation, symbol, environment, startedAt, entryPrice)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(r.generation, r.symbol, r.environment, r.startedAt, r.entryPrice);
    return info.changes > 0;
  }

  generationStart(
    generation: number,
    symbol: string,
    environment: string,
  ): {
    generation: number;
    symbol: string;
    environment: string;
    startedAt: number;
    entryPrice: string;
  } | null {
    const row = this.#db
      .prepare(`SELECT * FROM generation_starts WHERE generation = ? AND symbol = ? AND environment = ?`)
      .get(generation, symbol, environment) as
      | { generation: number; symbol: string; environment: string; startedAt: number; entryPrice: string }
      | undefined;
    return row ?? null;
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

  /** Distinct environments this ledger's completed cycles were recorded under.
   *  Evidence for `npm run migrate -- stamp`; more than one means the database
   *  already mixes environments and must not be stamped at all. */
  recordedCycleEnvironments(): string[] {
    return (
      this.#db.prepare(`SELECT DISTINCT environment FROM cycles ORDER BY environment`).all() as {
        environment: string;
      }[]
    ).map((row) => row.environment);
  }

  recentEvents(limit = 10): EventRow[] {
    return this.#db.prepare(`SELECT * FROM events ORDER BY id DESC LIMIT ?`).all(limit) as EventRow[];
  }

  /**
   * Bounded web history. Older/initial pages are newest first; `afterId`
   * pages are oldest first so a busy follower consumes every event in cursor
   * order instead of jumping to the newest page and leaving a silent hole.
   * The INTEGER PRIMARY KEY covers all kinds and idx_events_kind_id covers a
   * kind-filtered cursor in either direction.
   */
  eventsPage(input: { limit: number; beforeId?: number; afterId?: number; kind?: string }): EventRow[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (input.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(input.kind);
    }
    if (input.beforeId !== undefined) {
      conditions.push("id < ?");
      params.push(input.beforeId);
    }
    if (input.afterId !== undefined) {
      conditions.push("id > ?");
      params.push(input.afterId);
    }
    const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
    const direction = input.afterId === undefined ? "DESC" : "ASC";
    return this.#db
      .prepare(`SELECT id, ts, kind, message FROM events${where} ORDER BY id ${direction} LIMIT ?`)
      .all(...params, input.limit) as EventRow[];
  }

  // ---- web control sessions (21.3) ----------------------------------------
  // `hashedId` throughout: callers hash the cookie value before it reaches the
  // store, so a raw session id is never written to disk.

  addWebSession(hashedId: string, ip: string, nowMs: number): void {
    this.#db.transaction(() => {
      this.#db
        .prepare(`INSERT OR REPLACE INTO web_sessions (id, createdAt, lastSeenAt, ip) VALUES (?, ?, ?, ?)`)
        .run(hashedId, nowMs, nowMs, ip);
      this.#db
        .prepare(`INSERT OR IGNORE INTO web_session_ips (sessionId, ip, firstSeenAt) VALUES (?, ?, ?)`)
        .run(hashedId, ip, nowMs);
    })();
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

  hasWebSessionIp(hashedId: string, ip: string): boolean {
    return (
      this.#db.prepare(`SELECT 1 FROM web_session_ips WHERE sessionId = ? AND ip = ?`).get(hashedId, ip) !==
      undefined
    );
  }

  countWebSessionIps(hashedId: string): number {
    return (
      this.#db.prepare(`SELECT COUNT(*) AS n FROM web_session_ips WHERE sessionId = ?`).get(hashedId) as {
        n: number;
      }
    ).n;
  }

  addWebSessionIp(hashedId: string, ip: string, nowMs: number): void {
    this.#db
      .prepare(`INSERT OR IGNORE INTO web_session_ips (sessionId, ip, firstSeenAt) VALUES (?, ?, ?)`)
      .run(hashedId, ip, nowMs);
  }

  deleteWebSession(hashedId: string): void {
    this.#db.transaction(() => {
      this.#db.prepare(`DELETE FROM web_session_ips WHERE sessionId = ?`).run(hashedId);
      this.#db.prepare(`DELETE FROM web_sessions WHERE id = ?`).run(hashedId);
    })();
  }

  /** Revoke every bearer session and its IP history atomically. */
  revokeAllWebSessions(): number {
    return this.#db.transaction(() => {
      this.#db.prepare(`DELETE FROM web_session_ips`).run();
      return this.#db.prepare(`DELETE FROM web_sessions`).run().changes;
    })();
  }

  /** Drop everything idle past the TTL; returns how many went. */
  pruneWebSessions(cutoffMs: number): number {
    return this.#db.transaction(() => {
      this.#db
        .prepare(
          `DELETE FROM web_session_ips WHERE sessionId IN
           (SELECT id FROM web_sessions WHERE lastSeenAt < ?)`,
        )
        .run(cutoffMs);
      return this.#db.prepare(`DELETE FROM web_sessions WHERE lastSeenAt < ?`).run(cutoffMs).changes;
    })();
  }

  webSessions(): WebSessionRow[] {
    return this.#db.prepare(`SELECT * FROM web_sessions ORDER BY lastSeenAt DESC`).all() as WebSessionRow[];
  }
}
