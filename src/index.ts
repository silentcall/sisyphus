// GridBot entry point: the startup sequence from BUILD_SPEC.md Section 4, in
// exactly that order, plus the two OrderGateway implementations (real REST and
// shadow). Refuses to start on any validation error; halts rather than guesses.

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildConfig,
  loadConfigFile,
  loadCredentials,
  configFingerprint,
  ConfigError,
  type GridBotConfig,
} from "./config.js";
import {
  BinanceRest,
  BinanceApiError,
  isWouldMatchError,
  placementRefusal,
  signQuery,
  accountBaseQty,
} from "./binanceRest.js";
import { parseSymbolFilters, quoteFloorViolation, type SymbolFilters } from "./exchangeFilters.js";
import { RegimeGate, type Candle } from "./regime.js";
import { GridStore, ledgerDatabasePath, ledgerEnvironment, modeLabel } from "./state.js";
import {
  reconcile,
  formatReconcileReport,
  type ExchangeOrder,
  type ExchangeView,
  type ReconcileReport,
} from "./reconcile.js";
import { FeeConverter } from "./feeConverter.js";
import { GapReconciler } from "./gapReconcile.js";
import { MarketStream, UserDataStream, type ExecutionReport } from "./binanceWs.js";
import {
  Engine,
  OrderRefused,
  preserveProtectiveSells,
  WouldMatchRejection,
  type OrderGateway,
} from "./engine.js";
import { RiskMonitor, utcMidnight } from "./risk.js";
import { TelegramAlerts } from "./alerts.js";
import {
  startDashboard,
  levelRows,
  fillRows,
  KillSwitchArmer,
  type DashboardModel,
  type DashboardHandle,
} from "./ui.js";
import { FileLogger } from "./logger.js";
import { performScan } from "./scan.js";
import { AutopilotScheduler } from "./autopilot.js";
import {
  executeRotation,
  makeRotateDeps,
  planFromScan,
  importedSellRefusal,
  rerangeFromScan,
  RotationStop,
  type RotationPlan,
} from "./rotate.js";
import { clearKill, killHold, recordKill } from "./resume.js";
import { synchronizeControlToken, validateControlToken, WebAuth } from "./webAuth.js";
import {
  ActionLimiter,
  ConfirmStore,
  pendingSavedChanges,
  type StagedConfigSnapshot,
  type RotationRefusalReason,
  type RotationRequestResult,
} from "./webControl.js";
import { createControlServer, MARKET_CANDLES, parseDefaultGateway } from "./webServer.js";
import { CredentialRestrictionVerifier } from "./credentials.js";
import { buildWebReportText } from "./report.js";
import { DailyLedgerJob } from "./dailyLedger.js";
import { buildPerformanceSnapshot, type PerformanceSnapshot } from "./performance.js";
import { adviseSizing } from "./advisor.js";
import { SessionTransitions } from "./sessionTransition.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { assertMigrationStartupReady } from "./migration.js";
import { alertStartupRefusalFromEnv, clearStartupRefusalRecord } from "./startupAlert.js";
import { Worker } from "node:worker_threads";
import type { BacktestState, BacktestSummary } from "./backtestPreview.js";

// ---------------------------------------------------------------------------
// Helpers (exported for tests)
// ---------------------------------------------------------------------------

/** GET /api/v3/klines rows -> Candles (openTime, open, high, low, close). */
export function parseKlines(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) throw new Error("unexpected klines response shape");
  return raw.map((row) => {
    const r = row as unknown[];
    return {
      openTime: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
    };
  });
}

/** Startup step 4: price must sit inside the range with at least one grid step of margin. */
export function rangeMarginViolation(config: GridBotConfig, price: number): string | null {
  const step = (config.upperBound - config.lowerBound) / config.numGrids;
  if (price < config.lowerBound + step || price > config.upperBound - step) {
    return (
      `current price ${price} is not inside [${config.lowerBound}, ${config.upperBound}] ` +
      `with at least one grid step (${step.toFixed(2)}) of margin — recenter the grid in gridbot.config.json`
    );
  }
  return null;
}

/**
 * Amendment 2026-09-24 B: what startup step 4 does with the price. A fresh
 * grid (empty ledger) keeps the margin rule and refuses. An existing grid
 * starts where a bot that never stopped would be, and that bot acts on a
 * CLOSED candle (risk.ts), never on a quote: inside the range it starts
 * normally (margin band included); outside, buys are paused before arming, or
 * it halts in hard-halt mode. With no usable price or candle it refuses, as
 * before, which touches no order.
 */
export type StartupRangeDecision =
  | { kind: "start" }
  | { kind: "refuse"; message: string }
  | { kind: "outside"; mode: "pause-buys" | "halt"; reason: string };

export function startupRangeDecision(
  config: GridBotConfig,
  price: number,
  lastClosedClose: number | null,
  existingGrid: boolean,
  gridUnchanged: boolean,
): StartupRangeDecision {
  if (!(Number.isFinite(price) && price > 0)) {
    return {
      kind: "refuse",
      message: `no usable price at startup (mid ${price}) — the order book may be empty`,
    };
  }
  const margin = rangeMarginViolation(config, price);
  if (margin === null) return { kind: "start" };
  if (!existingGrid) return { kind: "refuse", message: margin };
  // Review 2026-09-24: the grid was built on the LAST run's geometry. A range
  // edited since (by hand: every page path that moves the grid checks the
  // margin first) is no grid a running bot ever had, so a typo must refuse,
  // never cancel. Review 2026-09-29: geometry only. A risk limit or order size
  // saved with Save and restart while out of range must not strand the grid.
  if (!gridUnchanged) {
    return {
      kind: "refuse",
      message: `${margin} (the grid's range changed since it was built, so it is judged as a new grid)`,
    };
  }
  if (lastClosedClose === null || !(Number.isFinite(lastClosedClose) && lastClosedClose > 0)) {
    return { kind: "refuse", message: `${margin} (and no closed candle to judge the existing grid by)` };
  }
  const close = lastClosedClose;
  if (close >= config.lowerBound && close <= config.upperBound) return { kind: "start" };
  return {
    kind: "outside",
    mode: config.pauseBuysOnRangeExit ? "pause-buys" : "halt",
    // The candle-close check's own wording (risk.ts), so digest and the page
    // read it the same way.
    reason: `price closed at ${close}, outside grid range [${config.lowerBound}, ${config.upperBound}], at startup`,
  };
}

/** The last 1m candle that has closed; REST klines end with the open one. */
export function lastClosedCandleClose(candles: readonly Candle[], nowMs: number): number | null {
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i]!;
    if (c.openTime + 60_000 <= nowMs) return c.close;
  }
  return null;
}

/**
 * Amendment 2026-10-17: the Layer-2 halts, evaluated at startup. The engine
 * only evaluates them when a candle closes, but the numbers they read are in
 * the ledger and survive a restart while the halt latch does not, so a restart
 * after a loss-limit halt armed a fresh grid and bought for up to a minute
 * before the next candle noticed. The stale-data halt exits into a supervised
 * restart on purpose, so this is reachable with nobody touching anything.
 * The range rule is not evaluated here (no candle is passed): startup step 4
 * owns the range, and judges an existing grid on a closed candle.
 */
export function startupRiskHalt(
  risk: Pick<RiskMonitor, "evaluate">,
  nowMs: number,
  price: number,
): string | null {
  const { halts } = risk.evaluate({ nowMs, currentPrice: price });
  return halts.length > 0 ? halts.join("; ") : null;
}

/**
 * Amendment 2026-10-17: prove the alert channel's CREDENTIALS work before
 * trading on it. A wrong-but-present Telegram token passes `loadCredentials`
 * and then fails silently forever (a 4xx is "permanent", logged once), while
 * every halt and quarantine alert is the operator's only alarm. Only a
 * permanent rejection proves that; with real money (`requireDelivery`) it
 * refuses to start. A transient failure (network, 429, 5xx) proves nothing
 * about the credentials, and refusing then would leave a supervised restart
 * looping while live orders rest with nothing managing them: it warns and the
 * run continues. A channel the operator turned off (`telegramEnabled: false`)
 * is theirs to have turned off.
 */
export async function verifyAlertChannel(
  alerts: Pick<TelegramAlerts, "enabled" | "sendChecked">,
  text: string,
  opts: { requireDelivery: boolean },
): Promise<"delivered" | "disabled" | "rejected" | "unreachable"> {
  if (!alerts.enabled) return "disabled";
  const outcome = await alerts.sendChecked(text);
  if (outcome === "delivered") return "delivered";
  if (outcome === "permanent") {
    if (opts.requireDelivery) {
      throw new ConfigError([
        "Telegram rejected the startup alert — check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. " +
          "With real money every halt alert depends on this channel, so the bot will not start without it.",
      ]);
    }
    return "rejected";
  }
  return outcome === "transient" ? "unreachable" : "disabled";
}

/** Review 2026-09-29: the fields that define the grid itself. */
export const GRID_GEOMETRY_META = "gridGeometry";
export function gridGeometryKey(
  config: Pick<GridBotConfig, "symbol" | "lowerBound" | "upperBound" | "numGrids">,
): string {
  return JSON.stringify([config.symbol, config.lowerBound, config.upperBound, config.numGrids]);
}

/** Whether the grid on the ledger is the one this config describes. A ledger
 *  from before the geometry was recorded falls back to the whole-config
 *  fingerprint, which can only be stricter. */
export function gridGeometryUnchanged(
  store: Pick<GridStore, "getMeta">,
  config: GridBotConfig,
  fingerprint: string,
): boolean {
  const recorded = store.getMeta(GRID_GEOMETRY_META);
  if (recorded !== undefined) return recorded === gridGeometryKey(config);
  return store.getMeta("configFingerprint") === fingerprint;
}

/** Amendment 2026-09-24 B: the ledger holds a grid for this symbol — any
 *  open order, any pending pair, or any held inventory. */
export function ledgerHoldsGrid(store: GridStore, config: GridBotConfig): boolean {
  // Shadow orders do not survive a restart (step 6 expires them), so they
  // are no grid; shadow inventory still is.
  if (!config.shadowMode && store.openOrders().some((o) => o.symbol === config.symbol)) return true;
  if (store.pendingPairs(config.symbol).length > 0) return true;
  const inventory = store.ledgerInventory(config.symbol, ledgerEnvironment(config));
  return inventory.inventoryBase > 0 || inventory.unrepresentedBase > 0;
}

/** Capture the staged file without collapsing a broken file into "unknown". */
export function captureStagedConfigSnapshot(
  readRawConfig: () => Record<string, unknown>,
  now: () => number = Date.now,
): StagedConfigSnapshot {
  const capturedAtMs = now();
  try {
    return { state: "known", capturedAtMs, config: buildConfig(readRawConfig()) };
  } catch (e) {
    const reason =
      e instanceof ConfigError
        ? e.errors.join("; ")
        : e instanceof SyntaxError
          ? "gridbot.config.json is not valid JSON"
          : "gridbot.config.json could not be read";
    return { state: "invalid", capturedAtMs, reason };
  }
}

/** Disabled means absent, even if an old shell happens to export a token. */
export function resolveWebControlToken(
  config: Pick<GridBotConfig, "webControlEnabled">,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return config.webControlEnabled ? validateControlToken(env["WEB_CONTROL_TOKEN"]) : null;
}

/**
 * Apply token/session binding before any exchange call. main() already holds
 * the database's exclusive process lock when it calls this, so startup races
 * cannot both observe the old digest. A removed token revokes sessions even
 * when web control remains enabled; startup then retains the existing hard
 * failure for the missing credential.
 */
export function synchronizeControlTokenAtStartup(
  databasePath: string,
  config: Pick<GridBotConfig, "webControlEnabled">,
  env: Record<string, string | undefined> = process.env,
): void {
  const raw = config.webControlEnabled ? env["WEB_CONTROL_TOKEN"] : undefined;
  const removed = raw === undefined || raw === "";
  const token = config.webControlEnabled && !removed ? validateControlToken(raw) : null;
  const store = new GridStore(databasePath);
  try {
    synchronizeControlToken(store, token);
  } finally {
    store.close();
  }
  if (config.webControlEnabled && removed) validateControlToken(raw);
}

/**
 * Amendment 2026-12-23: halt on stale data, then say whether this process may
 * exit for a supervised restart. Staleness needs no human, but a restart drops
 * the halt latch, so it must never undo a kill or any other halt.
 */
export async function haltOnStaleData(
  engine: Pick<Engine, "halted" | "haltNow">,
  reason: string,
  killed: () => boolean,
): Promise<boolean> {
  const alreadyHalted = engine.halted;
  await engine.haltNow(reason);
  return !alreadyHalted && !killed();
}

/**
 * The exclusive lock names one ledger file for the life of the process. If a
 * config edit between sessions would move the ledger, restart instead: taking
 * a second lock here would leave the first one held for a file nobody is
 * using, and continuing without one abandons single-writer safety entirely.
 */
export function assertLockedLedgerUnchanged(
  lockedDatabasePath: string,
  config: Pick<GridBotConfig, "useTestnet" | "shadowMode">,
): void {
  const wanted = ledgerDatabasePath(config);
  if (wanted !== lockedDatabasePath) {
    throw new Error(
      `config now selects ${wanted} but this process holds the exclusive lock on ${lockedDatabasePath} — ` +
        "stop the bot and start it again to move ledgers",
    );
  }
}

/** Refuse an environment mismatch before startup makes any exchange request. */
export function assertLedgerEnvironmentAtStartup(
  databasePath: string,
  config: Pick<GridBotConfig, "useTestnet" | "shadowMode">,
): void {
  const store = new GridStore(databasePath);
  try {
    store.assertLedgerEnvironment(ledgerEnvironment(config));
  } finally {
    store.close();
  }
}

/** Loopback remains the secure default. Containers opt into all-interface
 * binding explicitly; Docker still publishes the host port on loopback only. */
/**
 * Links between sibling instances (Amendment 2026-09-15): the live page links
 * to the paper instance and vice versa. Only an https URL is accepted — the
 * value becomes an href on a page that can move money, so anything else
 * (javascript:, data:, a bare host) is dropped, never rendered.
 */
export function resolvePeerLinks(env: Record<string, string | undefined> = process.env): {
  paper: string | null;
  live: string | null;
} {
  const accept = (raw: string | undefined): string | null => {
    const value = (raw ?? "").trim();
    if (value === "") return null;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    return url.href;
  };
  return { paper: accept(env["WEB_LINK_PAPER"]), live: accept(env["WEB_LINK_LIVE"]) };
}

export function resolveWebControlBindAddress(env: Record<string, string | undefined> = process.env): string {
  const configured = env["WEB_CONTROL_BIND_ADDRESS"];
  if (configured === undefined) return "127.0.0.1";
  const address = configured.trim();
  if (address === "") throw new ConfigError(["WEB_CONTROL_BIND_ADDRESS must not be empty"]);
  return address;
}

/**
 * Startup step 4b: the socket peer whose X-Forwarded-For may be trusted on top
 * of loopback.
 *
 * Opt-in via WEB_TRUST_PROXY_GATEWAY, because it is only correct behind
 * Docker's published-port NAT, where the peer is the bridge gateway and the
 * proxy's XFF would otherwise be discarded — collapsing the per-IP lockout
 * into a global one. Safe there only because the host publishes to 127.0.0.1,
 * so nothing but a host-local process can reach the port to forge a header.
 * Returns undefined when off or when there is no default route to read.
 */
export function resolveTrustedProxyPeer(
  env: Record<string, string | undefined> = process.env,
  readRoute: () => string = () => readFileSync("/proc/net/route", "utf8"),
): string | undefined {
  if ((env["WEB_TRUST_PROXY_GATEWAY"] ?? "").trim().toLowerCase() !== "true") return undefined;
  try {
    return parseDefaultGateway(readRoute()) ?? undefined;
  } catch {
    return undefined;
  }
}

export { applyTestnetOverride, applyShadowOverride } from "./config.js";

export const LIVE_WEB_CONTROL_WARNING =
  "WARNING: WEB CONTROL IS ENABLED FOR LIVE CAPITAL — verify Tailscale Serve, Funnel disabled, " +
  "tailnet identity policy, and source-IP forwarding before leaving this process unattended";

/**
 * The exit code a web-requested restart uses.
 *
 * There is no "start" button and there cannot be one: the control server runs
 * inside this process, so a stopped bot has nothing left listening. Restart
 * instead reuses the supervisor that is already watching — Docker's
 * `restart: on-failure` and run-forever.sh both respawn on a non-zero exit and
 * both treat 0 as "the operator meant it". So restart is a normal clean stop
 * that exits non-zero on purpose. 75 is EX_TEMPFAIL, and being distinct from 1
 * keeps a requested restart legible against a genuine crash in the logs.
 */
export const RESTART_EXIT_CODE = 75;

export function stopQueuedMessage(reason: string): string {
  return `${reason}: stop queued — finishing halt cleanup first (cancelling orders); the bot will exit when it completes`;
}

/** Last-resort log boundary: even an unexpected exception cannot print the control token. */
export function redactControlToken(message: string, token: string): string {
  return token === "" ? message : message.split(token).join("[REDACTED]");
}

/** Map scan helpers' operator detail to the web API's deliberately closed error vocabulary. */
export function rotationRefusalReason(error: unknown): RotationRefusalReason {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("no scan snapshot")) return "no scan snapshot is available";
  if (message.includes("latest scan is")) return "the latest scan is stale";
  if (message.includes("not an eligible candidate") || message.includes("no eligible candidates")) {
    return "the requested symbol is not eligible in the latest scan";
  }
  if (message.includes("has no incumbent row")) return "the latest scan has no current-symbol range";
  if (message.includes("could not derive a valid range")) {
    return "the latest scan could not derive a current-symbol range";
  }
  return "the latest scan data is invalid";
}

export function rotationInventoryRefusal(
  costQuote: number,
  maxRotateInventoryQuote: number,
): RotationRefusalReason | null {
  return costQuote > maxRotateInventoryQuote
    ? "held inventory exceeds the rotation cap; use npm run rotate -- --dispose"
    : null;
}

/**
 * 24.3b: why an operator-chosen range cannot be applied, or [] when it can.
 * Startup's own rules over the raw config file (which is what the restart
 * after the re-range will actually load), then the live-price margin: a range
 * the price is not a step inside would flatten the grid and refuse to restart.
 */
export function chosenRangeErrors(
  raw: Record<string, unknown>,
  bounds: { lowerBound: number; upperBound: number },
  price: number,
): string[] {
  let next: GridBotConfig;
  try {
    next = buildConfig({ ...raw, lowerBound: bounds.lowerBound, upperBound: bounds.upperBound });
  } catch (e) {
    if (e instanceof ConfigError) return [...e.errors];
    throw e;
  }
  if (!(price > 0)) return ["there is no live price yet to check the range against"];
  const violation = rangeMarginViolation(next, price);
  return violation === null ? [] : [violation];
}

export function manualRotationPlan(
  req: { kind: "rotate" | "rerange"; toSymbol: string; lowerBound?: number; upperBound?: number },
  store: Pick<GridStore, "latestScanRows">,
  config: Pick<GridBotConfig, "symbol" | "scanIntervalHours">,
  nowMs: number,
): RotationPlan {
  if (req.kind === "rerange" && req.lowerBound !== undefined && req.upperBound !== undefined) {
    // 24.3b: the operator's range. No scan is involved; scanTs is only logged.
    return {
      kind: "rerange",
      origin: "manual",
      fromSymbol: config.symbol,
      toSymbol: config.symbol,
      lowerBound: req.lowerBound,
      upperBound: req.upperBound,
      disposeQty: "0",
      disposeAuthorized: false,
      scanTs: nowMs,
      createdAt: nowMs,
    };
  }
  const rows = store.latestScanRows();
  if (req.kind === "rerange") {
    const range = rerangeFromScan(rows, config, nowMs);
    return {
      kind: "rerange",
      origin: "manual",
      fromSymbol: config.symbol,
      toSymbol: config.symbol,
      lowerBound: range.lowerBound,
      upperBound: range.upperBound,
      disposeQty: "0",
      disposeAuthorized: false,
      scanTs: rows[0]!.ts,
      createdAt: nowMs,
    };
  }
  const target = planFromScan(rows, config, nowMs, req.toSymbol);
  return {
    kind: "rotate",
    origin: "manual",
    fromSymbol: config.symbol,
    toSymbol: target.symbol,
    lowerBound: target.range.lowerBound,
    upperBound: target.range.upperBound,
    disposeQty: "0",
    disposeAuthorized: false,
    scanTs: rows[0]!.ts,
    createdAt: nowMs,
  };
}

export type ManualRotationPreparation =
  { ok: true; plan: RotationPlan } | { ok: false; reason: RotationRefusalReason; detail: string };

export function prepareManualRotation(
  req: { kind: "rotate" | "rerange"; toSymbol: string; lowerBound?: number; upperBound?: number },
  store: Pick<GridStore, "latestScanRows" | "sellsWithoutSourceBuy">,
  config: Pick<GridBotConfig, "shadowMode" | "symbol" | "scanIntervalHours">,
  nowMs: number,
): ManualRotationPreparation {
  if (config.shadowMode) {
    return { ok: false, reason: "shadow mode cannot rotate", detail: "shadow mode has no real orders" };
  }
  const imported = store.sellsWithoutSourceBuy(config.symbol);
  if (imported.length > 0) {
    return {
      ok: false,
      reason: "an imported sell order is still open; wait for it to fill",
      detail: importedSellRefusal(imported),
    };
  }
  try {
    return { ok: true, plan: manualRotationPlan(req, store, config, nowMs) };
  } catch (e) {
    return {
      ok: false,
      reason: rotationRefusalReason(e),
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// Real REST gateway
// ---------------------------------------------------------------------------

export class RestGateway implements OrderGateway {
  readonly #rest: Pick<BinanceRest, "signed">;

  constructor(rest: Pick<BinanceRest, "signed">) {
    this.#rest = rest;
  }

  async placeLimitMaker(p: {
    symbol: string;
    side: "BUY" | "SELL";
    price: string;
    qty: string;
    clientOrderId: string;
  }): Promise<{ orderId: number }> {
    try {
      const res = (await this.#rest.signed("POST", "/api/v3/order", {
        symbol: p.symbol,
        side: p.side,
        type: "LIMIT_MAKER",
        quantity: p.qty,
        price: p.price,
        newClientOrderId: p.clientOrderId,
        newOrderRespType: "ACK",
      })) as { orderId: number };
      return { orderId: res.orderId };
    } catch (e) {
      // -2010: "Order would immediately match and take." — the LIMIT_MAKER
      // self-trade/taker protection. The engine reprices deterministically.
      if (isWouldMatchError(e)) {
        throw new WouldMatchRejection(e.message);
      }
      // Errors that PROVE nothing was placed (no balance, rate limited, a filter
      // failure). Everything else, duplicate-order -2010 included, stays a plain
      // error: the outcome is unknown and the engine halts on it.
      const refusal = placementRefusal(e);
      if (refusal !== null) throw new OrderRefused(refusal, (e as Error).message);
      throw e;
    }
  }

  async cancelAllOpen(symbol: string): Promise<number> {
    try {
      const res = (await this.#rest.signed("DELETE", "/api/v3/openOrders", { symbol })) as unknown[];
      return Array.isArray(res) ? res.length : 0;
    } catch (e) {
      // -2011 "Unknown order sent." = nothing open to cancel.
      if (e instanceof BinanceApiError && e.binanceCode === -2011) return 0;
      throw e;
    }
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<"canceled" | "gone"> {
    try {
      await this.#rest.signed("DELETE", "/api/v3/order", { symbol, origClientOrderId: clientOrderId });
      return "canceled";
    } catch (e) {
      // -2011 = the order filled or was already canceled — not an error here.
      if (e instanceof BinanceApiError && e.binanceCode === -2011) return "gone";
      throw e;
    }
  }

  async queryOrder(symbol: string, clientOrderId: string): Promise<ExchangeOrder | null> {
    try {
      return (await this.#rest.signed("GET", "/api/v3/order", {
        symbol,
        origClientOrderId: clientOrderId,
      })) as ExchangeOrder;
    } catch (e) {
      if (e instanceof BinanceApiError && e.binanceCode === -2013) return null;
      throw e;
    }
  }

  async tradesForOrder(symbol: string, orderId: number) {
    const rows = (await this.#rest.signed("GET", "/api/v3/myTrades", { symbol, orderId })) as {
      id: number;
      orderId: number;
      price: string;
      qty: string;
      quoteQty: string;
      commission: string;
      commissionAsset: string | null;
      time: number;
    }[];
    return rows.map((t) => ({
      symbol,
      orderId: t.orderId,
      tradeId: t.id,
      price: t.price,
      qty: t.qty,
      quoteQty: t.quoteQty,
      commission: Number(t.commission),
      commissionAsset: t.commissionAsset,
      time: t.time,
    }));
  }

  accountBaseQty(baseAsset: string): Promise<string> {
    return accountBaseQty(this.#rest, baseAsset);
  }
}

// ---------------------------------------------------------------------------
// Shadow gateway (spec Section 4): live data, no-op placement, simulated fills
// ---------------------------------------------------------------------------

interface ShadowOrder {
  clientOrderId: string;
  orderId: number;
  side: "BUY" | "SELL";
  price: number;
  qty: string;
}

/** Shadow orders do not survive a restart. A SELL guards coin already bought, so
 *  its obligation becomes a PENDING_PAIR before its row is expired; expiring it
 *  alone stranded that coin for good. */
export function discardShadowOrders(
  store: GridStore,
  symbol: string,
  filters: SymbolFilters,
  onEvent: (message: string) => void,
  nowMs = Date.now(),
): number {
  const leftovers = store.openOrders();
  store.transaction(() => {
    preserveProtectiveSells(store, symbol, filters, onEvent, nowMs);
    for (const row of leftovers) store.closeOrder(row.clientOrderId, "EXPIRED", nowMs);
  });
  return leftovers.length;
}

export class ShadowGateway implements OrderGateway {
  readonly #orders = new Map<string, ShadowOrder>();
  readonly #symbol: string;
  readonly #feePctPerSide: number;
  readonly #onReport: (r: ExecutionReport) => void;
  readonly #onEvent: (message: string) => void;
  #nextId = 1;
  #nextTradeId: number;
  #lastBid = 0;
  #lastAsk = 0;

  constructor(opts: {
    symbol: string;
    feePctPerSide: number;
    /** From GridStore.nextTradeId: ids must stay unique across restarts. */
    firstTradeId: number;
    onReport: (r: ExecutionReport) => void;
    onEvent?: (message: string) => void;
  }) {
    this.#symbol = opts.symbol;
    this.#feePctPerSide = opts.feePctPerSide;
    this.#nextTradeId = opts.firstTradeId;
    this.#onReport = opts.onReport;
    this.#onEvent = opts.onEvent ?? (() => {});
  }

  get openCount(): number {
    return this.#orders.size;
  }

  async placeLimitMaker(p: {
    symbol: string;
    side: "BUY" | "SELL";
    price: string;
    qty: string;
    clientOrderId: string;
  }): Promise<{ orderId: number }> {
    const price = Number(p.price);
    // Simulate the exchange's LIMIT_MAKER rejection against the live book.
    if (this.#lastBid > 0 && this.#lastAsk > 0) {
      if (p.side === "BUY" && price >= this.#lastAsk)
        throw new WouldMatchRejection("shadow: would match ask");
      if (p.side === "SELL" && price <= this.#lastBid)
        throw new WouldMatchRejection("shadow: would match bid");
    }
    const order: ShadowOrder = {
      clientOrderId: p.clientOrderId,
      orderId: this.#nextId++,
      side: p.side,
      price,
      qty: p.qty,
    };
    this.#orders.set(p.clientOrderId, order);
    this.#onEvent(`SHADOW would place ${p.side} ${p.qty} @ ${p.price} (${p.clientOrderId})`);
    return { orderId: order.orderId };
  }

  async cancelAllOpen(): Promise<number> {
    const n = this.#orders.size;
    for (const o of this.#orders.values()) {
      this.#onReport(this.#report(o, "CANCELED", 0));
    }
    this.#orders.clear();
    return n;
  }

  async cancelOrder(_symbol: string, clientOrderId: string): Promise<"canceled" | "gone"> {
    const o = this.#orders.get(clientOrderId);
    if (!o) return "gone";
    this.#orders.delete(clientOrderId);
    this.#onEvent(`SHADOW would cancel ${clientOrderId}`);
    this.#onReport(this.#report(o, "CANCELED", 0));
    return "canceled";
  }

  async queryOrder(symbol: string, clientOrderId: string): Promise<ExchangeOrder | null> {
    const o = this.#orders.get(clientOrderId);
    if (!o) return null;
    return {
      clientOrderId,
      orderId: o.orderId,
      symbol,
      side: o.side,
      price: String(o.price),
      origQty: o.qty,
      executedQty: "0",
      cummulativeQuoteQty: "0",
      status: "NEW",
    };
  }

  async tradesForOrder(): Promise<[]> {
    return [];
  }

  /** Feed live ticks; fills any shadow order the market crossed. */
  onBookTicker(bid: number, ask: number): void {
    this.#lastBid = bid;
    this.#lastAsk = ask;
    for (const o of [...this.#orders.values()]) {
      const filled = (o.side === "BUY" && ask <= o.price) || (o.side === "SELL" && bid >= o.price);
      if (filled) {
        this.#orders.delete(o.clientOrderId);
        this.#onEvent(`SHADOW fill: ${o.side} ${o.qty} @ ${o.price} (${o.clientOrderId})`);
        this.#onReport(this.#report(o, "FILLED", Number(o.qty)));
      }
    }
  }

  #report(o: ShadowOrder, status: "FILLED" | "CANCELED", filledQty: number): ExecutionReport {
    const quote = filledQty * o.price;
    const executedQty = filledQty > 0 ? o.qty : "0";
    return {
      symbol: this.#symbol,
      clientOrderId: o.clientOrderId,
      orderId: o.orderId,
      side: o.side,
      executionType: status === "FILLED" ? "TRADE" : "CANCELED",
      status,
      tradeId: status === "FILLED" ? this.#nextTradeId++ : -1,
      executedQty,
      cummulativeQuoteQty: quote.toFixed(8),
      lastExecutedQty: executedQty,
      lastExecutedPrice: String(o.price),
      commission: quote * this.#feePctPerSide, // simulated maker fee in quote
      commissionAsset: quote > 0 ? "USDT" : null,
      eventTime: Date.now(),
    };
  }
}

// ---------------------------------------------------------------------------
// Startup sequence (spec Section 4, exact order)
// ---------------------------------------------------------------------------

// Signal/rejection handlers are registered ONCE in main and dispatch to the
// live session through these — sessions come and go across Stage B rotations.
let currentShutdown: (reason: string) => void = () => process.exit(0);

/** 24.2: the backtest job is PROCESS state, not session state. A Stage B
 *  rotation starts a new session in this same process while an old worker may
 *  still be replaying; per-session state would let a second worker start on
 *  the same artifact database and each would delete the other's file. */
const backtestJob: { current: import("./backtestPreview.js").BacktestState } = { current: { state: "idle" } };
let currentUnhandled: (e: unknown) => void = (e) => {
  throw e instanceof Error ? e : new Error(String(e));
};

export function assertStartupLedgerReady(
  store: GridStore,
  symbol: string,
  environment: ReturnType<typeof ledgerEnvironment>,
): void {
  store.assertLedgerEnvironment(environment);
  assertMigrationStartupReady(store, symbol);
  const quarantine = store.activeQuarantine(symbol);
  if (quarantine) {
    throw new Error(
      `active quarantine from ${new Date(quarantine.createdAt).toISOString()}: ${quarantine.reason} — resolve/import-and-clear before starting`,
    );
  }
}

/** One engine lifetime. Resolves ONLY when the Stage B autopilot asks for a
 *  rotation (quit paths exit the process, as before); the caller then runs
 *  the 11.7 machine on the returned store and starts a fresh session. */
async function runSession(): Promise<{ plan: RotationPlan; store: GridStore }> {
  const logger = new FileLogger();
  const log = (msg: string) => {
    console.log(`[gridbot] ${msg}`);
    logger.line("startup", msg);
  };

  // 1. Credentials from env only. 2. Validate config; log fingerprint.
  const config = loadConfigFile();
  // Refuse the optional inbound surface before exchange calls or order setup.
  const controlToken = resolveWebControlToken(config);
  const creds = loadCredentials(config);
  const fingerprint = configFingerprint(config);
  const mode = modeLabel(config);
  log(`starting ${mode} ${config.symbol} — config fingerprint ${fingerprint}`);
  if (process.env["SISYPHUS_FORCE_TESTNET"] === "true") {
    log("deployment testnet override asserted — effective useTestnet=true");
  }
  if (process.env["SISYPHUS_FORCE_SHADOW"] === "true") {
    log("deployment shadow override asserted — effective shadowMode=true, this process places no orders");
  }
  // 13.1: fees are the biggest lever we control 100% — nag until it's pulled.
  if (!config.shadowMode && config.feePctPerSide > 0.00075) {
    log(
      `FEE NOTE: feePctPerSide ${config.feePctPerSide} — the BNB discount (0.00075) is not configured. ` +
        `At 4x spacing, fees are ~25% of gross per cycle (Section 13.1).`,
    );
  }

  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });

  // 3. exchangeInfo -> filters; quotePerOrder floor.
  const info = (await rest.exchangeInfo(config.symbol)) as { symbols?: unknown[] };
  const filters: SymbolFilters = parseSymbolFilters(info.symbols?.[0]);
  const floorViolation = quoteFloorViolation(config.quotePerOrder, filters);
  if (floorViolation) throw new ConfigError([floorViolation]);
  log(`filters ok: tick ${filters.tickSize}, step ${filters.stepSize}, minNotional ${filters.minNotional}`);

  // The ledger, before step 4 (Amendment 2026-09-24 B): whether a grid
  // already exists decides what an out-of-range price means.
  const dbPath = ledgerDatabasePath(config);
  const store = new GridStore(dbPath);
  assertStartupLedgerReady(store, config.symbol, ledgerEnvironment(config));
  // A half-finished rotation means the config and the exchange may disagree —
  // starting the engine there would trade on a broken map (Section 11.7).
  const rotationState = store.getMeta("rotationState");
  if (rotationState) {
    throw new Error(
      `a rotation is in progress (state ${rotationState}) — finish or resume it with npm run rotate before starting the bot`,
    );
  }

  // 4. Current price inside the range with margin — for a fresh grid. An
  // existing grid starts out of range as a running bot would be.
  const book = (await rest.publicGet("/api/v3/ticker/bookTicker", { symbol: config.symbol })) as {
    bidPrice: string;
    askPrice: string;
  };
  let lastBid = Number(book.bidPrice);
  let lastAsk = Number(book.askPrice);
  const startMid = (lastBid + lastAsk) / 2;
  // Fetched here, not at step 5: an existing grid is judged on a closed candle.
  const startupCandles = parseKlines(await rest.klines(config.symbol, "1m", 500));
  const startupRange = startupRangeDecision(
    config,
    startMid,
    lastClosedCandleClose(startupCandles, Date.now()),
    ledgerHoldsGrid(store, config),
    gridGeometryUnchanged(store, config, fingerprint),
  );
  if (startupRange.kind === "refuse") throw new ConfigError([startupRange.message]);
  if (startupRange.kind === "outside") {
    log(
      `${startupRange.reason} — the ledger holds a grid, so starting ` +
        (startupRange.mode === "pause-buys" ? "with buys paused" : "to halt after reconcile"),
    );
  } else {
    log(`price ${startMid.toFixed(2)} inside [${config.lowerBound}, ${config.upperBound}]`);
  }

  // 5. Seed the regime gate with historical klines (one REST call).
  const gate = new RegimeGate(config);
  gate.seed(startupCandles);
  // Amendment 2026-09-27c: the Market card's chart reads this ring, never
  // the exchange. Closed candles only; the stream appends as they close.
  const recentCandles: Candle[] = startupCandles
    .filter((c) => c.openTime + 60_000 <= Date.now())
    .slice(-MARKET_CANDLES);
  log(`gate seeded with ${gate.candleCount} candles (${gate.requiredCandles} required)`);

  // Alerts, risk.
  store.setMeta("enginePid", String(process.pid));
  const alerts = new TelegramAlerts({
    enabled: config.telegramEnabled,
    botToken: creds.telegramBotToken,
    chatId: creds.telegramChatId,
    onEvent: (m) => store.addEvent("alert", m),
    // Alerts usually fail during the outage they report — retry past it.
    retryDelaysMs: [5_000, 30_000, 120_000],
  });
  const risk = new RiskMonitor(config, store);
  let alertRecheckTimer: NodeJS.Timeout | null = null;
  let alertBlind = false;
  let engineForAlertRecheck: Engine | null = null;
  // Before anything can trade: a dead alarm channel is a refusal on live.
  const alertStatus = await verifyAlertChannel(
    alerts,
    `[${mode} ${config.symbol}] starting — alert channel check`,
    {
      requireDelivery: !config.useTestnet && !config.shadowMode,
    },
  );
  if (alertStatus === "rejected") {
    log(
      "WARNING: Telegram rejected the startup alert (bad token or chat) — halts will not reach you until that is fixed",
    );
  } else if (alertStatus === "unreachable") {
    const live = !config.useTestnet && !config.shadowMode;
    log(
      "WARNING: Telegram could not be reached for the startup alert — retrying every 5 minutes until it is" +
        (live ? "; NEW buys are held until then (protective sells keep working)" : ""),
    );
    // A broken DNS, egress or proxy looks exactly like an outage, and on live the
    // operator's only alarm would be dead. The bot may keep what it has working,
    // but it must not add risk while nobody can be told: buys are held (engine
    // wiring below) until a send succeeds.
    alertBlind = live;
    const note = (m: string): void => {
      try {
        store.addEvent("alert", m);
      } catch {
        // the session may have ended and closed the store
      }
      log(m);
    };
    let inFlight = false;
    const recheck = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      alerts
        .sendChecked(`[${mode} ${config.symbol}] alert channel recheck`)
        .then((outcome) => {
          if (outcome === "delivered") {
            clearInterval(recheck);
            alertBlind = false;
            engineForAlertRecheck?.releaseBuys("alert-channel");
            note("Telegram reachable again: alert channel recovered");
          } else {
            note(`WARNING: still no working alert channel (${outcome}): halts will not reach you`);
          }
        })
        .catch((e: unknown) => note(`alert recheck failed: ${(e as Error).message}`))
        .finally(() => {
          inFlight = false;
        });
    }, 5 * 60_000);
    recheck.unref();
    alertRecheckTimer = recheck;
  }

  // Generation: bump when the effective config changed since the last run.
  let generation = Number(store.getMeta("generation") ?? "1");
  const previousFp = store.getMeta("configFingerprint");
  if (previousFp !== undefined && previousFp !== fingerprint) {
    generation += 1;
    log(`config changed since last run — new grid generation ${generation}`);
  }
  store.setMeta("generation", String(generation));
  store.setMeta("configFingerprint", fingerprint);
  // Review 2026-09-29: what "the grid a running bot had" means at the next
  // startup. Written only once startup has passed the range decision.
  store.setMeta(GRID_GEOMETRY_META, gridGeometryKey(config));

  const onEvent = (kind: string, message: string): void => {
    store.addEvent(kind, message);
    logger.line(kind, message);
    if (!process.stdout.isTTY) console.log(`[gridbot] ${kind}: ${message}`);
  };

  const feeConverter = config.shadowMode ? null : new FeeConverter({ rest, quoteAsset: filters.quoteAsset });
  if (feeConverter) await feeConverter.start(["BNB"]);

  // Gateway: the ONLY difference between shadow and real mode.
  let shadowGateway: ShadowGateway | null = null;
  let gateway: OrderGateway;
  if (config.shadowMode) {
    shadowGateway = new ShadowGateway({
      symbol: config.symbol,
      firstTradeId: store.nextTradeId(config.symbol),
      feePctPerSide: config.feePctPerSide,
      onReport: (r) => void engine.onExecutionReport(r),
      onEvent: (m) => onEvent("shadow", m),
    });
    gateway = shadowGateway;
  } else {
    gateway = new RestGateway(rest);
  }

  const engine: Engine = new Engine({
    config,
    filters,
    store,
    gate,
    risk,
    gateway,
    generation,
    feeRates: feeConverter ?? undefined,
    alert: (text) => void alerts.send(`[${mode} ${config.symbol}] ${text}`),
    onEvent,
    // Keep trying to get flat after a halt — the first attempt usually shares
    // the outage that caused the halt (~9 min of coverage).
    haltCancelRetryDelaysMs: [10_000, 30_000, 60_000, 120_000, 300_000],
  });
  engineForAlertRecheck = engine;
  // No working alarm on live: nothing new may be bought until one send succeeds.
  if (alertBlind) engine.holdBuys("alert-channel", "Telegram unreachable: no alarm channel, so no new risk");
  // Before reconcile's missed fills can re-arm anything, and before start().
  // Hard-halt mode pauses too, so start() arms nothing before the halt below.
  if (startupRange.kind === "outside") engine.pauseBuysOutOfRangeAtStartup(startupRange.reason);
  // Amendment 2026-12-23d: a kill holds until a person resumes, across any restart.
  const killedBefore = killHold(store);
  if (killedBefore !== null) engine.latchHaltAtStartup(killedBefore);

  // 6. Reconcile — halt on unrepairable mismatch.
  // Hoisted: the reconnect-reconciliation barrier (step 7, finding #3) reuses
  // this same view after the initial startup reconcile below.
  let view: ExchangeView | undefined;
  const runReconcile = (): Promise<ReconcileReport> =>
    reconcile(store, view!, {
      quoteAsset: filters.quoteAsset,
      feeRates: feeConverter ?? undefined,
      filters,
      gridLevels: engine.levels,
      environment: ledgerEnvironment(config),
    });
  const acceptStartupReport = async (report: ReconcileReport): Promise<void> => {
    console.log(formatReconcileReport(report));
    logger.line("reconcile", formatReconcileReport(report));
    if (!report.ok) {
      await alerts.send(
        `[${mode} ${config.symbol}] STARTUP HALT — reconciliation failed:\n${formatReconcileReport(report)}`,
      );
      throw new Error("reconciliation found unrepairable mismatches — refusing to trade (see report above)");
    }
    if (report.missedFills.length > 0) await engine.processMissedFills(report.missedFills);
  };
  if (config.shadowMode) {
    const discarded = discardShadowOrders(store, config.symbol, filters, (m) => onEvent("shadow", m));
    if (discarded > 0) onEvent("shadow", `discarded ${discarded} stale shadow order(s) from a previous run`);
  } else {
    view = {
      openOrders: async () =>
        (await rest.signed("GET", "/api/v3/openOrders", { symbol: config.symbol })) as ExchangeOrder[],
      queryOrder: async (clientOrderId) => {
        try {
          return (await rest.signed("GET", "/api/v3/order", {
            symbol: config.symbol,
            origClientOrderId: clientOrderId,
          })) as ExchangeOrder;
        } catch (e) {
          if (e instanceof BinanceApiError && e.binanceCode === -2013) return null; // order does not exist
          throw e;
        }
      },
      tradesForOrder: async (symbol, orderId) => {
        const rows = (await rest.signed("GET", "/api/v3/myTrades", { symbol, orderId })) as {
          id: number;
          orderId: number;
          price: string;
          qty: string;
          quoteQty: string;
          commission: string;
          commissionAsset: string | null;
          time: number;
        }[];
        return rows.map((t) => ({
          symbol,
          orderId: t.orderId,
          tradeId: t.id,
          price: t.price,
          qty: t.qty,
          quoteQty: t.quoteQty,
          commission: Number(t.commission),
          commissionAsset: t.commissionAsset,
          time: t.time,
        }));
      },
      accountBaseQty: (baseAsset) => gateway.accountBaseQty!(baseAsset),
    };
    await acceptStartupReport(await runReconcile());
  }

  const gapReconciler = new GapReconciler({
    engine,
    reconcile: runReconcile,
    alert: (text) => void alerts.send(`[${mode} ${config.symbol}] ${text}`),
    onEvent,
    log: (m) => logger.line("reconcile", m),
  });

  // 23.3: the bot keeps its own daily ledger from the candles it already
  // receives. No REST; a day it did not observe gets no row from here.
  const dailyLedger = new DailyLedgerJob({
    store,
    config,
    onEvent: (m) => onEvent("ledger", m),
  });

  // 7. WebSockets + staleness watchdog.
  let killPressed = false;
  let stopRequested = false;
  const kill = (reason: string): Promise<void> => {
    killPressed = true;
    recordKill(store, Date.now(), (m) => logger.line("halt", m));
    return engine.haltNow(reason);
  };
  const market = new MarketStream({
    symbol: config.symbol,
    useTestnet: config.useTestnet,
    staleDataHaltSec: config.staleDataHaltSec,
    onCandleClose: (c) => {
      recentCandles.push(c);
      if (recentCandles.length > MARKET_CANDLES)
        recentCandles.splice(0, recentCandles.length - MARKET_CANDLES);
      dailyLedger.onCandle(c); // 23.3: observed candles feed the bot's own daily ledger
      void engine.onCandleClose(c);
    },
    onBookTicker: (bid, ask) => {
      lastBid = bid;
      lastAsk = ask;
      shadowGateway?.onBookTicker(bid, ask);
      void engine.onBookTicker(bid, ask);
    },
    // Staleness is a network condition, not a decision that needs a human's
    // eyes — unlike other halt causes (reconcile mismatch, risk limit, unknown
    // order status), there is nothing here to review. Exit once the halt's own
    // cancel-all finishes so an external supervisor (npm run bot:supervised)
    // restarts the process; the full startup sequence re-validates everything
    // from scratch and refuses again if the underlying problem hasn't cleared.
    // Never when something else halted the bot: see haltOnStaleData.
    onStale: (ms) => {
      const reason = `market data stale for ${(ms / 1000).toFixed(1)}s (> ${config.staleDataHaltSec}s) — never trade blind`;
      void haltOnStaleData(engine, reason, () => killPressed).then((mayExit) => {
        if (stopRequested) return; // the queued stop owns the exit, and its exit code
        if (!mayExit) {
          log("stale data while halted for another reason — staying halted, not restarting");
          return;
        }
        log("exiting after stale-data halt cleanup for a supervised restart");
        process.exit(1);
      });
    },
    onFatal: (reason) => void engine.haltNow(reason),
    onEvent: (m) => onEvent("ws", m),
  });
  market.start();

  let userStream: UserDataStream | null = null;
  if (!config.shadowMode) {
    // Binance removed the listenKey endpoints (HTTP 410); fills arrive via the
    // WebSocket API signature subscription instead (works with HMAC keys).
    let firstSubscribeResolve: (() => void) | null = null;
    const firstSubscribed = new Promise<void>((resolve) => {
      firstSubscribeResolve = resolve;
    });
    let engineStarted = false; // distinguishes the initial connection from a later reconnect
    userStream = new UserDataStream({
      useTestnet: config.useTestnet,
      apiKey: creds.apiKey,
      sign: (payload) => signQuery(payload, creds.apiSecret),
      onExecutionReport: (r) => void engine.onExecutionReport(r),
      onFatal: (reason) => void engine.haltNow(reason),
      onEvent: (m) => onEvent("ws", m),
      onSubscribed: () => {
        if (firstSubscribeResolve) {
          firstSubscribeResolve();
          firstSubscribeResolve = null;
          return; // the second startup reconcile below covers this window
        }
        if (engineStarted) {
          const epoch = engine.userStreamGapEpoch;
          if (epoch !== null) void gapReconciler.run(epoch);
        }
      },
      onDisconnected: () => {
        if (engineStarted) void engine.pauseForStreamGap("user data stream disconnected");
      },
    });
    userStream.start();
    // Never place an order blind to fills (finding #3): wait for the FIRST
    // confirmed subscription before arming the grid. A generous timeout —
    // startup already validated connectivity, so this should be seconds.
    const timeoutMs = 15_000;
    await Promise.race([
      firstSubscribed,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("user-data stream did not subscribe within 15s")), timeoutMs),
      ),
    ]);
    engineStarted = true;
    // Amendment 2026-12-23: a fill between step 6 and the subscription reached
    // neither. In the queue, because reports are already arriving.
    const second = await engine.runExclusive(runReconcile);
    if (second) await acceptStartupReport(second);
  }

  // 8. Enter the engine loop (initial buys only when the gate is green).
  // Amendment 2026-10-17: Layer 2 first. A breach already in the ledger means
  // nothing may be armed; the halt itself is issued below, after lastStartAt,
  // so `scan` reads the bot as halted (lastHalt after lastStartAt).
  const startupHalt =
    killedBefore ??
    startupRiskHalt(risk, Date.now(), lastBid > 0 && lastAsk > 0 ? (lastBid + lastAsk) / 2 : startMid);
  // Nothing below may `await` before the halt is issued (a test pins it): the
  // engine is neither started nor halted until then, and the user stream is
  // already subscribed.
  if (startupHalt === null) {
    await engine.start(lastBid, lastAsk);
  } else {
    onEvent("risk", `not arming the grid at startup: ${startupHalt}`);
  }
  // Liveness markers for the Stage A tools (Section 11): `rotate` refuses to
  // run while the heartbeat is fresh; `scan` treats lastHalt > lastStartAt as
  // "currently halted".
  store.setMeta("lastStartAt", String(Date.now()));
  store.setMeta("heartbeatTs", String(Date.now()));
  // Amendment A: started, so the next refusal is news, whatever its reason.
  clearStartupRefusalRecord();

  if (startupHalt !== null) void engine.haltNow(`at startup: ${startupHalt}`);

  // Amendment 2026-09-24 B: said once, after reconcile, so the operator hears
  // the bot is up and can recenter it from the page. The halt comes after
  // lastStartAt so scan reads it as halted.
  // (Skipped when the startup halt above fired: "sells keep working" would
  // contradict a hard halt that cancels them.)
  if (startupRange.kind === "outside" && startupHalt === null) {
    if (startupRange.mode === "halt") {
      // Hard-halt mode: what the candle-close check does to a running bot.
      void engine.haltNow(`${startupRange.reason} (pauseBuysOnRangeExit is false)`);
    } else {
      void alerts.send(
        `[${mode} ${config.symbol}] Started OUT OF RANGE: ${startupRange.reason}. Buys are paused; ` +
          "sells keep working. Recenter with Re-range now, or wait for the price to come back.",
      );
    }
  }

  // ---- UI / headless ----
  const armer = new KillSwitchArmer();
  let ui: DashboardHandle | null = null;
  let statusTimer: NodeJS.Timeout | null = null;
  let refreshStagedConfigSnapshot: (() => void) | null = null;
  let screeningInFlight = false;
  let refreshReportSnapshot: (() => void) | null = null;
  let refreshPerformanceSnapshot: (() => void) | null = null;
  let dailyLedgerTimer: NodeJS.Timeout | null = null;
  let autopilot: AutopilotScheduler | null = null;
  let credentialVerifier: CredentialRestrictionVerifier | null = null;
  let controlServer: Server | null = null;

  /** Stop everything that drives the engine; leaves the store open. */
  const stopAll = (): void => {
    if (alertRecheckTimer) clearInterval(alertRecheckTimer);
    autopilot?.stop();
    credentialVerifier?.stop();
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
    refreshStagedConfigSnapshot = null;
    refreshReportSnapshot = null;
    refreshPerformanceSnapshot = null;
    if (dailyLedgerTimer) clearInterval(dailyLedgerTimer);
    dailyLedgerTimer = null;
    market.stop();
    userStream?.stop();
    gapReconciler.stop();
    feeConverter?.stop();
    ui?.unmount();
    controlServer?.close();
    controlServer = null;
  };

  type RotationHandoff = { plan: RotationPlan; store: GridStore };
  let resolveRotation!: (value: RotationHandoff) => void;
  const rotationRequested = new Promise<RotationHandoff>((resolvePromise) => {
    resolveRotation = resolvePromise;
  });
  const transitions = new SessionTransitions<RotationHandoff>({
    installRotationShutdown: () => {
      currentShutdown = (reason) => {
        console.log(`\n[gridbot] ${reason} during rotation — state is persisted; resume with npm run rotate`);
        process.exit(0);
      };
      currentUnhandled = (e) => {
        throw e instanceof Error ? e : new Error(String(e));
      };
    },
    rotationAlert: ({ plan }) => {
      const actor = plan.origin === "stage_b" ? "AUTOPILOT" : "MANUAL";
      const verb = plan.kind === "rerange" ? "re-ranging" : `rotating to ${plan.toSymbol}`;
      void alerts
        .send(`[${mode} ${config.symbol}] ${actor}: ${verb} [${plan.lowerBound}, ${plan.upperBound}]`)
        .catch((e: unknown) =>
          logger.line("alert", `${actor.toLowerCase()} rotation alert failed: ${(e as Error).message}`),
        );
    },
    stopAll: () => {
      stopAll();
      return engine.stopForRotation();
    },
    resolveRotation: (handoff) => {
      store.deleteMeta("enginePid");
      resolveRotation(handoff);
    },
    haltCleanup: () => engine.haltCleanup,
    stop: (reason, restart) => {
      onEvent("shutdown", reason);
      // Tearing down sockets makes their in-flight promises reject, and those
      // rejections land AFTER the store is closed. The running handler would
      // answer one by calling engine.haltNow(), which writes meta to a closed
      // database, throws, and takes the process down with a non-zero exit —
      // turning a deliberate stop into a supervisor respawn. There is nothing
      // left to halt at this point, so record it and let the exit stand.
      currentUnhandled = (e) => {
        logger.line("shutdown", `late rejection after teardown: ${(e as Error)?.message ?? String(e)}`);
      };
      stopAll();
      store.deleteMeta("enginePid");
      store.close();
      console.log(
        `\n[gridbot] ${reason} — engine stopped. Resting orders were LEFT on the exchange (npm run flatten cancels them).`,
      );
      if (restart) {
        console.log(
          `[gridbot] exiting ${RESTART_EXIT_CODE} so the supervisor restarts this process; ` +
            `startup will reconcile against the orders still resting`,
        );
      }
      // Let closed streams and the flushed HTTP response drain naturally.
      process.exitCode = restart ? RESTART_EXIT_CODE : 0;
    },
  });

  const requestStop = (reason: string, restart = false): void => {
    stopRequested = true;
    if (!transitions.requestStop(reason, restart)) {
      onEvent(
        "shutdown",
        transitions.stopQueued
          ? stopQueuedMessage(reason)
          : `${reason} ignored — a safety transition is already in flight`,
      );
    }
  };

  /** The operator confirmed something that restarts trading. Only while the
   *  request will be accepted: a kill still cleaning up came later, and stays. */
  const resumeByOperator = (): void => {
    if (transitions.phase === "running") clearKill(store);
  };

  const getModel = (): DashboardModel => {
    const now = Date.now();
    const environment = ledgerEnvironment(config);
    const mid = lastBid > 0 && lastAsk > 0 ? (lastBid + lastAsk) / 2 : 0;
    const today = store.realizedSince(utcMidnight(now), {
      symbol: config.symbol,
      environment,
    });
    const allTime = store.realizedSince(0, { symbol: config.symbol, environment });
    const unrealized = risk.unrealized(mid);
    return {
      mode,
      symbol: config.symbol,
      bid: lastBid,
      ask: lastAsk,
      lowerBound: config.lowerBound,
      upperBound: config.upperBound,
      apiWeight: rest.usedWeight1m,
      gate: gate.evaluate(now),
      halted: engine.halted,
      haltReason: engine.haltReason,
      buysPaused: engine.buysPaused,
      userStreamGap: engine.userStreamGap,
      levels: levelRows(engine.levels, store.openOrders()),
      perf: {
        cyclesToday: today.cycles,
        pnlToday: today.pnlQuote,
        cyclesAll: allTime.cycles,
        pnlAll: allTime.pnlQuote,
        unrealized: unrealized.pnlQuote,
        unrealizedLimit: config.maxUnrealizedLossQuote,
        inventoryBase: unrealized.inventoryBase,
        unrepresentedBase: unrealized.unrepresentedBase,
        banked: store.bankedTotal(environment),
      },
      fills: fillRows(store.recentFills(8)),
      events: store.recentEvents(10),
      killArmed: armer.armed,
      autopilot: autopilot?.statusLine() ?? null,
    };
  };

  if (process.stdout.isTTY) {
    ui = startDashboard({
      getModel,
      onKillPress: () => {
        if (armer.press() === "fired") {
          const cleanup = kill("kill switch (k pressed twice)");
          transitions.markHalting(cleanup);
        }
        ui?.refresh();
      },
      onQuit: () => requestStop("quit requested (q)"),
    });
  } else {
    log("no TTY — running headless (dashboard off, events logged); Ctrl+C for graceful shutdown");
  }
  // Status heartbeat: always in the log file; echoed to stdout when headless.
  statusTimer = setInterval(() => {
    store.setMeta("heartbeatTs", String(Date.now()));
    refreshStagedConfigSnapshot?.();
    refreshReportSnapshot?.();
    refreshPerformanceSnapshot?.();
    const m = getModel();
    const mid = m.bid > 0 ? ((m.bid + m.ask) / 2).toFixed(2) : "…";
    const line =
      `price ${mid} | gate ${m.halted ? "HALTED" : m.gate.green ? "green" : `red (${m.gate.reasons[0] ?? ""})`} | ` +
      `today ${m.perf.cyclesToday} cycles ${m.perf.pnlToday.toFixed(4)} | unrealized ${m.perf.unrealized.toFixed(4)} | weight ${m.apiWeight}` +
      (m.autopilot !== null ? ` | autopilot ${m.autopilot}` : "");
    logger.line("status", line);
    if (!process.stdout.isTTY) console.log(`[gridbot] ${line}`);
  }, 30_000);
  statusTimer.unref();
  // One pass now (a restart mid-day should not wait five minutes to show a
  // row), then every five minutes: the pass reads the whole fill ledger.
  void dailyLedger.tick();
  dailyLedgerTimer = setInterval(() => void dailyLedger.tick(), 5 * 60_000);
  dailyLedgerTimer.unref();

  currentShutdown = requestStop;
  currentUnhandled = (e) => {
    const cleanup = engine.haltNow(`unhandled rejection: ${(e as Error)?.message ?? String(e)}`);
    transitions.markHalting(cleanup);
  };

  // Amendment 2026-08-14: one background signed permission read. It uses the
  // engine's shared BinanceRest instance and reports only; no result gates the
  // engine. start() performs one guarded tick now, then waits hours.
  credentialVerifier = new CredentialRestrictionVerifier({
    rest,
    store,
    useTestnet: config.useTestnet,
    onEvent,
  });
  credentialVerifier.start();

  // The saved config as raw JSON: what a restart loads. Web control patches
  // it; web and autopilot re-ranges validate their range against it.
  const readRawConfig = (): Record<string, unknown> =>
    JSON.parse(readFileSync("gridbot.config.json", "utf8")) as Record<string, unknown>;

  // ---- Optional web control (Section 21 wiring) ----
  if (controlToken !== null) {
    const bindAddress = resolveWebControlBindAddress();
    const trustedProxyPeer = resolveTrustedProxyPeer();
    const peerLinks = resolvePeerLinks();
    const auth = new WebAuth({
      store,
      token: controlToken,
      alert: (text) => alerts.send(`[${mode} ${config.symbol}] ${text}`),
    });
    let stagedConfigSnapshot: StagedConfigSnapshot = { state: "unknown" };
    let stagedSnapshotFaulted = false;
    const setStagedConfigSnapshot = (raw: Record<string, unknown>): void => {
      stagedConfigSnapshot = {
        state: "known",
        capturedAtMs: Date.now(),
        config: buildConfig(raw),
      };
      stagedSnapshotFaulted = false;
    };
    refreshStagedConfigSnapshot = (): void => {
      stagedConfigSnapshot = captureStagedConfigSnapshot(readRawConfig);
      if (stagedConfigSnapshot.state === "invalid") {
        if (!stagedSnapshotFaulted) {
          stagedSnapshotFaulted = true;
          onEvent("web", `staged config snapshot invalid: ${stagedConfigSnapshot.reason}`);
        }
      } else {
        stagedSnapshotFaulted = false;
      }
    };
    // Startup/background work owns this file read. HTTP requests only see the
    // value captured here, never the file or a callback that can reach it.
    refreshStagedConfigSnapshot();
    const reportSnapshot = {
      current: { text: "", capturedAtMs: 0 },
    };
    refreshReportSnapshot = (): void => {
      const capturedAtMs = Date.now();
      reportSnapshot.current = {
        text: buildWebReportText(store, config, capturedAtMs),
        capturedAtMs,
      };
    };
    // Build once before listening, then only from the background heartbeat.
    refreshReportSnapshot();
    const performanceSnapshot: { current: PerformanceSnapshot | null } = { current: null };
    refreshPerformanceSnapshot = (): void => {
      try {
        const now = Date.now();
        const environment = ledgerEnvironment(config);
        const scope = { symbol: config.symbol, environment };
        const mid = lastBid > 0 && lastAsk > 0 ? (lastBid + lastAsk) / 2 : 0;
        // No book yet (the first seconds after start): an unrealized mark at
        // price 0 is the whole cost basis as a loss. Serve nothing (503) or
        // the last good snapshot rather than that.
        if (!(mid > 0)) return;
        const today = store.realizedSince(utcMidnight(now), scope);
        const allTime = store.realizedSince(0, scope);
        const unrealized = risk.unrealized(mid);
        // Symbol-scoped: a ledger that rotated keeps the old symbol's rows.
        const open = store.openOrders().filter((o) => o.symbol === config.symbol);
        const start = store.generationStart(generation, config.symbol, environment);
        // 62 rows: a re-range day carries two, and the builder keeps 30 days.
        const rows = store.dailyStatsRows({ symbol: config.symbol, source: dailyLedger.source, limit: 62 });
        const firstRowDayMs = rows.length > 0 ? Date.parse(`${rows[0]!.day}T00:00:00Z`) : now;
        performanceSnapshot.current = buildPerformanceSnapshot({
          nowMs: now,
          symbol: config.symbol,
          generation,
          startedAtMs: store.firstOrderTsForGeneration(generation),
          entryPrice: start === null ? null : Number(start.entryPrice),
          totalQuoteCapital: config.totalQuoteCapital,
          maxUnrealizedLossQuote: config.maxUnrealizedLossQuote,
          feePctPerSide: config.feePctPerSide,
          realizedAllQuote: allTime.pnlQuote,
          realizedTodayQuote: today.pnlQuote,
          cyclesAll: allTime.cycles,
          cyclesToday: today.cycles,
          feesAllQuote: store.feeTotals(0, scope).feeQuote,
          feesTodayQuote: store.feeTotals(utcMidnight(now), scope).feeQuote,
          unrealizedQuote: unrealized.pnlQuote,
          inventoryBase: unrealized.inventoryBase,
          restingBuys: open.filter((o) => o.side === "BUY").length,
          restingSells: open.filter((o) => o.side === "SELL").length,
          rows,
          realizedBeforeRowsQuote: store.realizedBefore(firstRowDayMs, scope),
          levels: engine.levels.map(Number),
          lowerBound: config.lowerBound,
          upperBound: config.upperBound,
          fills: store
            .recentFills(60)
            .filter((o) => o.symbol === config.symbol)
            .map((o) => ({ ts: o.updatedAt, side: o.side, price: Number(o.price) }))
            .reverse(),
        });
      } catch (e) {
        onEvent("web", `performance snapshot failed: ${(e as Error).message}`);
      }
    };
    refreshPerformanceSnapshot();
    // 24.2: the Bot page's backtest, on a WORKER THREAD, one at a time. The
    // replay yields on every tick, so it does not freeze this loop, but a long
    // window is still real CPU and heap: on its own thread it shares neither
    // with the engine that is trading. See backtestPreview.ts for the numbers.
    const backtestSnapshot = backtestJob;
    const startBacktest = (
      overrides: Extract<BacktestState, { state: "running" }>["overrides"],
      days: number,
    ): { started: boolean; reason?: string } => {
      if (backtestSnapshot.current.state === "running")
        return { started: false, reason: "a backtest is already running" };
      const startedAtMs = Date.now();
      backtestSnapshot.current = { state: "running", startedAtMs, days, overrides };
      let settled = false;
      const finish = (next: BacktestState): void => {
        if (settled) return;
        settled = true;
        backtestSnapshot.current = next;
      };
      // The worker can outlive this session (a rotation starts a new one and
      // closes this session's store). Logging is best effort: a closed store
      // must never turn a finished backtest into an uncaught exception.
      const note = (message: string): void => {
        try {
          onEvent("web", message);
        } catch {
          // the session that started this backtest has ended
        }
      };
      try {
        const worker = new Worker(new URL("./backtestWorker.js", import.meta.url), {
          // Never inherit the engine's Node flags (npm run bot passes
          // --env-file-if-exists): a worker can refuse flags it does not
          // support, and it needs none — it reads public market data only.
          execArgv: [],
          workerData: {
            // The EFFECTIVE testnet flag: deployment pins are applied from the
            // environment, not written to the file the worker would read.
            baseRaw: { ...readRawConfig(), useTestnet: config.useTestnet },
            overrides,
            days,
          },
        });
        // A backtest must never hold the process open: stop, restart and halt
        // exit on their own schedule, and an unfinished replay just ends.
        worker.unref();
        worker.on("message", (m: { ok: boolean; summary?: BacktestSummary; error?: string }) => {
          const finishedAtMs = Date.now();
          if (m.ok && m.summary) {
            finish({ state: "done", startedAtMs, finishedAtMs, days, overrides, summary: m.summary });
            note(`backtest finished: ${m.summary.cycles} cycle(s) over ${m.summary.days}d`);
          } else {
            finish({
              state: "failed",
              startedAtMs,
              finishedAtMs,
              days,
              overrides,
              error: m.error ?? "unknown error",
            });
            note(`backtest failed: ${m.error ?? "unknown error"}`);
          }
        });
        worker.on("error", (e) => {
          finish({
            state: "failed",
            startedAtMs,
            finishedAtMs: Date.now(),
            days,
            overrides,
            error: e.message,
          });
          note(`backtest failed: ${e.message}`);
        });
        worker.on("exit", (code) => {
          if (code !== 0) {
            finish({
              state: "failed",
              startedAtMs,
              finishedAtMs: Date.now(),
              days,
              overrides,
              error: `worker exited with code ${code}`,
            });
          } else {
            finish({
              state: "failed",
              startedAtMs,
              finishedAtMs: Date.now(),
              days,
              overrides,
              error: "worker exited without a result",
            });
          }
        });
      } catch (e) {
        // The worker never started: say so, so the control action answers an
        // error instead of 202 and does not start the retry cooldown.
        finish({
          state: "failed",
          startedAtMs,
          finishedAtMs: Date.now(),
          days,
          overrides,
          error: (e as Error).message,
        });
        return { started: false, reason: `the backtest could not start: ${(e as Error).message}` };
      }
      return { started: true };
    };
    controlServer = createControlServer({
      auth,
      store,
      status: getModel,
      phase: () => transitions.phase,
      market: () => ({ candles: recentCandles }),
      config,
      stagedConfig: () => stagedConfigSnapshot,
      staticDir: resolve(import.meta.dirname, "..", "web"),
      scanMaxAgeMs: config.scanIntervalHours * 3_600_000,
      reportSnapshot,
      performanceSnapshot,
      backtestSnapshot,
      peerLinks,
      credentials: credentialVerifier,
      advise: (input) => adviseSizing({ ...input, filters }),
      ...(trustedProxyPeer === undefined ? {} : { trustedProxyPeer }),
      log: (message) => logger.line("web", redactControlToken(message, controlToken)),
      control: {
        store,
        readRawConfig,
        onConfigWritten: setStagedConfigSnapshot,
        configPath: "gridbot.config.json",
        config,
        // Fire and forget, deliberately: a scan walks the whole universe over
        // REST, and the request that asked for it shares this event loop with
        // the engine placing orders. The page learns the result by polling the
        // persisted snapshot, exactly as it does for an autopilot scan.
        startBacktest,
        startScreening: () => {
          if (screeningInFlight) return { started: false, reason: "a screening is already running" };
          screeningInFlight = true;
          void performScan(config, store, (line) => logger.line("scan", line), rest)
            .then(() => onEvent("scan", "screening finished; candidates snapshot updated"))
            .catch((e: unknown) => {
              // A failed screening is a skipped ranking, not an emergency: the
              // engine is still trading under its own gates.
              onEvent("scan", `screening failed: ${(e as Error).message}`);
            })
            .finally(() => {
              screeningInFlight = false;
            });
          return { started: true };
        },
        phase: () => transitions.phase,
        currentPrice: () => (lastBid + lastAsk) / 2,
        rangeMarginViolation,
        kill: async (reason) => {
          const cleanup = kill(reason);
          transitions.markHalting(cleanup);
          await cleanup;
        },
        stop: requestStop,
        restart: (reason) => {
          resumeByOperator();
          requestStop(reason, true);
        },
        // 24.3a: the plan, with the same checks requestRotation runs, shown
        // before any confirmation token exists. The fingerprint binds the token
        // to these bounds and this scan; a newer scan invalidates it.
        // Review 2026-09-17: what the restart at the end of a re-range ALSO does.
        // It resumes a halted engine, and it loads the saved file, so saved
        // settings that are not running yet take effect with it.
        previewRerange: (bounds) => {
          const rerangeRestartConsequences = (raw: Record<string, unknown>): string[] => {
            const lines: string[] = [];
            if (engine.halted) lines.push("the bot is HALTED now, and this re-range restarts it trading");
            // Review 2026-09-22: from the file itself, not the heartbeat's
            // snapshot, since the restart loads the file and a hand edit
            // between heartbeats would otherwise go unlisted.
            let saved: StagedConfigSnapshot;
            try {
              saved = { state: "known", capturedAtMs: Date.now(), config: buildConfig(raw) };
            } catch {
              saved = { state: "unknown" };
            }
            const pending = pendingSavedChanges(config, saved, ["lowerBound", "upperBound"]);
            if (pending === null) {
              lines.push("the saved config could not be read, and the restart loads whatever is saved");
            } else if (pending.length > 0) {
              lines.push(`also takes effect, because it is saved but not running yet: ${pending.join(", ")}`);
            }
            return lines;
          };
          if (transitions.phase !== "running")
            return { ok: false, reason: "a transition is already in flight" };
          const cost = risk.unrealized(0).costQuote;
          const cap = config.maxRotateInventoryQuote;
          if (rotationInventoryRefusal(cost, cap) !== null) {
            return {
              ok: false,
              reason:
                `held coin costs ${cost.toFixed(2)}, more than the ${cap} a re-range may leave unsold; ` +
                "wait for the resting sells to fill",
            };
          }
          const nowMs = Date.now();
          let raw: Record<string, unknown>;
          try {
            raw = readRawConfig();
          } catch {
            return {
              ok: false,
              reason: "the saved config could not be read, and a re-range restarts from it",
            };
          }
          if (bounds !== undefined) {
            const errors = chosenRangeErrors(raw, bounds, (lastBid + lastAsk) / 2);
            if (errors.length > 0) return { ok: false, reason: errors.join("; ") };
          }
          const prepared = prepareManualRotation(
            { kind: "rerange", toSymbol: config.symbol, ...(bounds ?? {}) },
            store,
            config,
            nowMs,
          );
          if (!prepared.ok) return { ok: false, reason: prepared.reason };
          const plan = prepared.plan;
          if (bounds === undefined) {
            // Review 2026-09-22: a scan's range gets the checks a typed one
            // does. The scan may be hours old; a range the price has left, or
            // one the saved settings cannot start on, would flatten the grid
            // and leave the supervisor retrying a config that never starts.
            const errors = chosenRangeErrors(raw, plan, (lastBid + lastAsk) / 2);
            if (errors.length > 0) {
              return {
                ok: false,
                reason: `the latest scan's range would not start now: ${errors.join("; ")}`,
              };
            }
          }
          const open = store.openOrders().filter((o) => o.symbol === config.symbol);
          const buys = open.filter((o) => o.side === "BUY").length;
          const minutes = Math.max(0, Math.round((nowMs - plan.scanTs) / 60_000));
          const age = minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
          // The restart loads the saved file with THESE bounds written in
          // (rotate.ts), so judge the file that way: its old range may be the
          // only thing wrong with it.
          const consequences = rerangeRestartConsequences({
            ...raw,
            lowerBound: plan.lowerBound,
            upperBound: plan.upperBound,
          });
          return {
            ok: true,
            // A chosen range is fixed by the request itself; a scan range is
            // bound to the scan it came from. The restart's side effects (a
            // halted resume, saved settings taking effect) are bound too, so a
            // save or halt between preview and confirm invalidates the token.
            fingerprint:
              (bounds !== undefined
                ? `${plan.lowerBound}|${plan.upperBound}|chosen`
                : `${plan.lowerBound}|${plan.upperBound}|${plan.scanTs}`) + `|${consequences.join("|")}`,
            summary: [
              `re-range ${config.symbol} from ${config.lowerBound} to ${config.upperBound}, ` +
                `onto ${plan.lowerBound} to ${plan.upperBound} ` +
                (bounds !== undefined ? "(the range you chose)" : `(from the latest scan, ${age})`),
              `cancels all ${open.length} resting orders now (${buys} buys, ${open.length - buys} sells)`,
              // Pre-live: the flatten cancels by symbol on the exchange, not
              // by this ledger, so an order placed any other way goes too.
              `and cancels EVERY other open ${config.symbol} order on this account, including any this bot did not place`,
              `held coin costing ${cost.toFixed(2)} is not sold now (a re-range allows up to ${cap}): its sell orders ` +
                "are placed again on the new grid, never below what it cost; coin no new step covers is held",
              "then restarts on the new grid and places the buys below the price by itself",
              ...consequences,
            ],
          };
        },
        requestRotation: (req): RotationRequestResult => {
          const inventoryRefusal = rotationInventoryRefusal(
            risk.unrealized(0).costQuote,
            config.maxRotateInventoryQuote,
          );
          if (inventoryRefusal !== null) return { ok: false, reason: inventoryRefusal };
          if (req.lowerBound !== undefined && req.upperBound !== undefined) {
            // 24.3b: validated again at execution. The price or the file may
            // have moved since the operator was shown the plan.
            let errors: string[];
            try {
              errors = chosenRangeErrors(
                readRawConfig(),
                { lowerBound: req.lowerBound, upperBound: req.upperBound },
                (lastBid + lastAsk) / 2,
              );
            } catch (e) {
              errors = [`the saved config could not be read: ${(e as Error).message}`];
            }
            if (errors.length > 0) {
              onEvent("web-control", `manual rerange to a chosen range refused: ${errors.join("; ")}`);
              return { ok: false, reason: "the chosen range is not valid" };
            }
          }
          const prepared = prepareManualRotation(req, store, config, Date.now());
          if (!prepared.ok) {
            // The client gets only a closed-set reason; the operator log keeps
            // the scan helper's useful detail without exposing internals.
            onEvent("web-control", `manual ${req.kind} planning failed: ${prepared.detail}`);
            return { ok: false, reason: prepared.reason };
          }
          if (req.kind === "rerange" && req.lowerBound === undefined) {
            // Review 2026-09-22: the scan's range, checked again at execution
            // as a chosen one is above.
            let errors: string[];
            try {
              errors = chosenRangeErrors(readRawConfig(), prepared.plan, (lastBid + lastAsk) / 2);
            } catch (e) {
              errors = [`the saved config could not be read: ${(e as Error).message}`];
            }
            if (errors.length > 0) {
              onEvent("web-control", `manual rerange to the scan's range refused: ${errors.join("; ")}`);
              return { ok: false, reason: "the latest scan's range would not start now" };
            }
          }
          if (transitions.phase !== "running") {
            return { ok: false, reason: "a transition is already in flight" };
          }
          return {
            ok: true,
            handoff: () => {
              resumeByOperator();
              if (!transitions.requestRotation({ plan: prepared.plan, store })) {
                onEvent("web-control", `manual ${req.kind} ignored — a transition is already in flight`);
              }
            },
          };
        },
        alert: (text) => alerts.send(text),
        limiter: new ActionLimiter(),
        confirms: new ConfirmStore(),
      },
    });
    await new Promise<void>((resolvePromise, reject) => {
      controlServer!.once("error", reject);
      controlServer!.listen(config.webControlPort, bindAddress, () => {
        controlServer!.off("error", reject);
        resolvePromise();
      });
    });
    controlServer.unref();
    log(`web control listening on http://${bindAddress}:${config.webControlPort}`);
    if (trustedProxyPeer !== undefined) {
      log(`web control trusts X-Forwarded-For from gateway ${trustedProxyPeer}`);
    } else if ((process.env["WEB_TRUST_PROXY_GATEWAY"] ?? "").trim().toLowerCase() === "true") {
      log(
        "WARNING: WEB_TRUST_PROXY_GATEWAY is set but no default route was found — " +
          "X-Forwarded-For stays untrusted and the per-IP lockout will apply globally",
      );
    }
    if (!config.useTestnet && !config.shadowMode) {
      log(LIVE_WEB_CONTROL_WARNING);
      void alerts
        .send(`[LIVE ${config.symbol}] ${LIVE_WEB_CONTROL_WARNING}`)
        .catch((e: unknown) => onEvent("alert", `live web-control warning failed: ${(e as Error).message}`));
    }
  }

  // ---- Stage B autopilot (Section 11.10) ----
  // The session promise resolves only here: when every rotation rule passes,
  // the scheduler stops the engine it lives in and hands the plan to main.
  if (config.autopilotEnabled && config.shadowMode) {
    onEvent("autopilot", "Stage B is inert in shadow mode — there are no real orders to rotate");
  } else if (config.autopilotEnabled) {
    autopilot = new AutopilotScheduler({
      config,
      lastScanTs: () => store.latestScanRows()[0]?.ts ?? null,
      // The scan report goes to the log, not the dashboard's stdout.
      scan: () => performScan(config, store, (s) => logger.line("scan", s), rest),
      requestRotation: (req) => {
        const imported = store.sellsWithoutSourceBuy(config.symbol);
        if (imported.length > 0) return importedSellRefusal(imported);
        if (req.kind === "rerange") {
          // Review 2026-09-22: the checks a manual re-range gets. The restart
          // loads the saved file with these bounds; if that config cannot start
          // at the live price, flattening would leave the supervisor retrying
          // a config that never starts. Refuse before stopping anything.
          let errors: string[];
          try {
            errors = chosenRangeErrors(readRawConfig(), req, (lastBid + lastAsk) / 2);
          } catch (e) {
            errors = [`the saved config could not be read: ${(e as Error).message}`];
          }
          if (errors.length > 0) return errors.join("; ");
        }
        const plan: RotationPlan = {
          kind: req.kind,
          origin: "stage_b",
          fromSymbol: config.symbol,
          toSymbol: req.toSymbol,
          lowerBound: req.lowerBound,
          upperBound: req.upperBound,
          // Stage B never sells inventory to free itself (R5/RR5 capped what
          // we can strand); buy fills discovered mid-rotation stop the machine.
          disposeQty: "0",
          disposeAuthorized: false,
          scanTs: req.scanTs,
          createdAt: Date.now(),
        };
        onEvent("autopilot", `stopping engine for ${req.kind} ${config.symbol} -> ${req.toSymbol}`);
        if (!transitions.requestRotation({ plan, store })) {
          onEvent("autopilot", "rotation callback ignored — a transition is already in flight");
        }
        return null;
      },
      alert: (text) => void alerts.send(`[${mode} ${config.symbol}] ${text}`),
      onEvent,
      getMeta: (k) => store.getMeta(k),
      setMeta: (k, v) => store.setMeta(k, v),
    });
    autopilot.start();
  }
  return await rotationRequested;
}

/** Stage B rotation between sessions: the engine is already stopped, so the
 *  11.7 machine runs with heartbeatFresh overridden to false. Any stop or
 *  failure keeps the persisted rotation state and exits loudly — startup
 *  refuses to trade until a human resumes with npm run rotate. */
async function runStageBRotation(plan: RotationPlan, store: GridStore, logger: FileLogger): Promise<void> {
  const config = loadConfigFile(); // still the OLD symbol; rotation reconfigures it
  const creds = loadCredentials({ telegramEnabled: config.telegramEnabled });
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });
  const alerts = new TelegramAlerts({
    enabled: config.telegramEnabled,
    botToken: creds.telegramBotToken,
    chatId: creds.telegramChatId,
    onEvent: (m) => store.addEvent("alert", m),
    retryDelaysMs: [5_000, 30_000, 120_000],
  });
  const out = (line: string): void => {
    logger.line("rotate", line);
    if (!process.stdout.isTTY) console.log(`[gridbot] rotate: ${line}`);
  };

  try {
    await executeRotation(makeRotateDeps({ rest, store, config, out, heartbeatFresh: () => false }), plan);
    const actor = plan.origin === "stage_b" ? "AUTOPILOT" : "MANUAL";
    await alerts.send(`${actor}: rotation ${plan.fromSymbol} -> ${plan.toSymbol} complete — restarting`);
  } catch (e) {
    const msg = e instanceof RotationStop ? e.message : (e as Error).message;
    const actor = plan.origin === "stage_b" ? "AUTOPILOT" : "MANUAL";
    await alerts.send(
      `${actor}: rotation ${plan.fromSymbol} -> ${plan.toSymbol} STOPPED: ${msg} — ` +
        `the bot is DOWN until a human resumes with npm run rotate`,
    );
    throw e;
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const initialConfig = loadConfigFile();
  const dbPath = ledgerDatabasePath(initialConfig);
  const lock = acquireDatabaseLock(dbPath);
  process.on("SIGINT", () => currentShutdown("SIGINT"));
  process.on("SIGTERM", () => currentShutdown("SIGTERM"));
  process.on("unhandledRejection", (e) => currentUnhandled(e));

  try {
    for (;;) {
      const startupConfig = loadConfigFile();
      // The lock was taken once, for one file. Config is reloaded every
      // iteration, so a mode edit between rotations would point runSession at
      // a ledger this process holds no lock for — and the environment
      // assertion below would be reading the wrong database to check it.
      assertLockedLedgerUnchanged(dbPath, startupConfig);
      assertLedgerEnvironmentAtStartup(lock.databasePath, startupConfig);
      synchronizeControlTokenAtStartup(lock.databasePath, startupConfig);
      const { plan, store } = await runSession();
      await runStageBRotation(plan, store, new FileLogger());
    }
  } finally {
    lock.release();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (runDirectly) {
  main().catch(async (e: unknown) => {
    const message = (e as Error).message;
    console.error(`\n[gridbot] REFUSING TO START:\n${message}`);
    new FileLogger().line("fatal", `REFUSING TO START: ${message}`);
    // Amendment 2026-09-24 A: heard, not only logged; deduplicated per reason.
    let label = "gridbot";
    try {
      const cfg = loadConfigFile();
      label = `${modeLabel(cfg)} ${cfg.symbol}`;
    } catch {
      // The config may be the reason; the generic label will do.
    }
    await alertStartupRefusalFromEnv(message, label);
    process.exit(1);
  });
}
