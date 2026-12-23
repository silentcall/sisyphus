// The replace-on-fill state machine (BUILD_SPEC.md Sections 2-4). This is the
// entire trading engine:
//   BUY filled at level i  -> place SELL of the filled qty at level i+1 (paired)
//   SELL filled at level i -> record the cycle's realized PnL (actual fees),
//                             then re-arm a BUY at level i-1
//
// Gate semantics: Layer 1 blocks NEW risk-adding orders (buys). Paired SELLs
// are risk-REDUCING completions of an already-open cycle and are always placed;
// blocking them would strand inventory in exactly the conditions where holding
// it is most dangerous.
//
// LIMIT_MAKER rejections ("would immediately match") follow the deterministic
// repricing rule from Section 4: nearest unoccupied level in the favorable
// direction, max 5 attempts, then PENDING_PAIR retried on every tick. Never a
// taker order. Every reprice is logged.

import { bankableAmount } from "./bank.js";
import type { GridBotConfig } from "./config.js";
import type { SymbolFilters } from "./exchangeFilters.js";
import {
  addBaseQuantities,
  decimalsEqual,
  floorToStep,
  qtyForQuote,
  roundPriceToTick,
  sellableBuyObligation,
  subtractBaseQuantities,
  validateOrder,
} from "./exchangeFilters.js";
import { buildClientOrderId, computeGridLevels, makeOrderIdSuffix, type OrderSide } from "./grid.js";
import type { GateStatus, Candle } from "./regime.js";
import type { RiskMonitor } from "./risk.js";
import {
  isExchangeOrderStatus,
  isOpenStatus,
  ledgerEnvironment,
  type GridStore,
  type OrderRow,
  type PendingPairRow,
} from "./state.js";
import type { ExecutionReport } from "./binanceWs.js";
import {
  reconcile,
  reconcileDisagreements,
  type ExchangeOrder,
  type ExchangeTrade,
  type MissedFill,
} from "./reconcile.js";
import type { FeeRateSource } from "./feeConverter.js";
import { checkAccountBaseBalance } from "./inventoryBalance.js";

/** Thrown by gateways when LIMIT_MAKER would immediately match (Binance -2010). */
export class WouldMatchRejection extends Error {
  constructor(message = "LIMIT_MAKER order would immediately match") {
    super(message);
    this.name = "WouldMatchRejection";
  }
}

/** Thrown by gateways when the exchange DEFINITELY did not place the order and
 *  the reason is not a would-match: no balance, rate limited, a filter failure.
 *  Anything the gateway cannot prove (network death, 5xx, an unknown code) is
 *  NOT this: it stays a plain error, and the engine halts on it. */
export class OrderRefused extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "OrderRefused";
    this.reason = reason;
  }
}

/** The single seam between engine and exchange. Real REST, shadow, and test
 *  gateways implement this — everything above it is shared code. */
export interface OrderGateway {
  placeLimitMaker(p: {
    symbol: string;
    side: OrderSide;
    price: string;
    qty: string;
    clientOrderId: string;
  }): Promise<{ orderId: number }>;
  cancelAllOpen(symbol: string): Promise<number>;
  /** Cancel one order; "gone" = the exchange no longer knows it (filled/canceled). */
  cancelOrder(symbol: string, clientOrderId: string): Promise<"canceled" | "gone">;
  /** Point lookup is required for cancellation races and unknown-report evidence. */
  queryOrder(symbol: string, clientOrderId: string): Promise<ExchangeOrder | null>;
  tradesForOrder(symbol: string, orderId: number): Promise<ExchangeTrade[]>;
  accountBaseQty?(baseAsset: string): Promise<string>;
}

/** What the engine needs from the regime gate (RegimeGate satisfies this). */
export interface GateLike {
  onCandleClose(c: Candle): void;
  onBookTicker(bid: number, ask: number): void;
  evaluate(nowMs: number): GateStatus;
}

export interface EngineDeps {
  config: GridBotConfig;
  filters: SymbolFilters;
  store: GridStore;
  gate: GateLike;
  risk: RiskMonitor;
  gateway: OrderGateway;
  alert: (text: string) => void;
  onEvent?: (kind: string, message: string) => void;
  nowFn?: () => number;
  generation?: number;
  /** Synchronous third-asset fee-rate cache; never performs network I/O here. */
  feeRates?: FeeRateSource;
  /**
   * Backoff between cancel-all retries after a halt. A halt during a NETWORK
   * outage (the common cause: the same outage that made data stale) fails its
   * first cancel-all — one-shot cleanup would leave orders resting for hours.
   */
  haltCancelRetryDelaysMs?: readonly number[];
  sleepFn?: (ms: number) => Promise<void>;
}

const PENDING_PAIR_ALERT_MS = 5 * 60_000;
const REPRICE_MAX_ATTEMPTS = 5;
/**
 * A resting partial BUY owns real, unprotected base until it becomes terminal.
 * Give ordinary maker fills ample time to complete, then cancel the remainder
 * so reconciliation can atomically create the existing terminal-BUY
 * obligation. This is order-management policy, deliberately not configurable.
 */
const PARTIAL_BUY_MAX_REST_MS = 60 * 60_000;
const PARTIAL_BUY_CANCEL_RETRY_MS = 5 * 60_000;
/** A refused order pauses new BUYs this long, then the grid tries again. */
const ORDER_REFUSED_PAUSE_MS = 10 * 60_000;
/** Refusals repeat every pause window while the cause persists; alert once
 *  per window (the same length, so retuning the pause retunes the alert). */
const REFUSAL_ALERT_MS = ORDER_REFUSED_PAUSE_MS;
/** Minimum gap between REST attempts for one PENDING_PAIR. A whipsaw delivers
 *  many book updates a second; without this each one re-sends up to 5 orders. */
const PENDING_PAIR_RETRY_MS = 2_000;
/** After the exchange REFUSES a pairing outright, wait longer: the cause (no
 *  balance, a filter) does not clear in seconds, and every attempt writes a
 *  write-ahead order row and an event. */
const REFUSED_PENDING_RETRY_MS = 60_000;
/** Our own 10 s order-rate guard clears by itself: wait seconds, say nothing. */
const RATE_GUARD_PAUSE_MS = 15_000;
/** A SELL refused for balance while the account HOLDS enough base is retried,
 *  but not for ever: this many refusals in a row for one pairing is a
 *  ledger/exchange disagreement nobody explained, and it quarantines. */
const SELL_BALANCE_REFUSALS_BEFORE_QUARANTINE = 5;

/** Transfer ownership representation before a symbol-wide cancellation can
 * erase it. replacementClientOrderId prevents double-counting while the old
 * SELL still rests; reconcile makes the obligation active once cancellation
 * is exchange-confirmed. */
export function preserveProtectiveSells(
  store: GridStore,
  symbol: string,
  filters: SymbolFilters,
  onEvent: (message: string) => void,
  nowMs: number,
): number {
  let preserved = 0;
  store.transaction(() => {
    for (const sell of store.openProtectiveSells(symbol)) {
      if (
        store
          .pendingPairs(sell.symbol)
          .some(
            (pending) =>
              pending.sourceClientOrderId === sell.clientOrderId ||
              pending.replacementClientOrderId === sell.clientOrderId,
          )
      ) {
        continue;
      }
      const sourceBuy = sell.pairClientOrderId ? store.getOrder(sell.pairClientOrderId) : undefined;
      if (!sourceBuy || sourceBuy.side !== "BUY" || !(Number(sourceBuy.executedQty) > 0)) {
        onEvent(
          `${sell.clientOrderId}: protective SELL has no durable source BUY identity; ` +
            "inventory will be surfaced as unrepresented and reconcile must refuse unsafe repair",
        );
        continue;
      }
      const remainder = subtractBaseQuantities(sell.origQty, sell.executedQty);
      const sellable = floorToStep(remainder, filters.stepSize);
      const dust = subtractBaseQuantities(remainder, sellable);
      if (!(Number(remainder) > 0)) continue;
      const acquired = Math.max(0, Number(sourceBuy.executedQty) - sourceBuy.feeBase);
      const cost = Number(sourceBuy.cummulativeQuoteQty) + sourceBuy.feeQuote;
      store.addPendingPair({
        sourceClientOrderId: sell.clientOrderId,
        originClientOrderId: sourceBuy.clientOrderId,
        symbol: sell.symbol,
        side: "SELL",
        level: sell.level,
        generation: sell.generation,
        qty: Number(sellable) >= Number(filters.minQty) ? sellable : "0",
        dustQty: Number(sellable) >= Number(filters.minQty) ? dust : remainder,
        replacementClientOrderId: sell.clientOrderId,
        costBasisQuote: acquired > 0 ? (cost * Number(remainder)) / acquired : 0,
        createdAt: nowMs,
      });
      preserved++;
    }
  });
  return preserved;
}

export class Engine {
  readonly levels: string[];
  readonly #d: Required<
    Pick<EngineDeps, "config" | "filters" | "store" | "gate" | "risk" | "gateway" | "alert">
  > & { onEvent: (kind: string, message: string) => void; nowFn: () => number; generation: number };

  readonly #haltCancelRetryDelaysMs: readonly number[];
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #feeRates: FeeRateSource;
  #halted = false;
  #haltReason: string | null = null;
  #haltCleanup: Promise<void> | null = null;
  #haltCleanupPending = false;
  /** Settles when the placement REST call now on the wire does; never rejects. */
  #placing: Promise<unknown> | null = null;
  #quarantined = false;
  #quarantineReason: string | null = null;
  #latestBook: { bid: number; ask: number } | null = null;
  #bookTaskQueued = false;
  #refusedUntil: number | null = null;
  #lastRefusalAlertAt: number | null = null;
  /** Pairing (its source order id, unique per PENDING_PAIR) -> earliest time its
   *  next REST attempt may run. Keyed by source, not row id, so the FIRST refusal
   *  (before the row exists; a fresh BUY pairing's source IS its origin) is gated
   *  too, and two pairings of one origin never share a gate. Pruned each pass. */
  readonly #pairRetryAt = new Map<string, number>();
  readonly #sellBalanceRefusals = new Map<string, number>();
  readonly #buyPauseReasons = new Map<string, string>();
  /** The newest disconnected user-stream generation awaiting reconciliation.
   *  A generation, rather than a boolean, prevents an older successful
   *  reconciliation from clearing a newer gap. Paired SELLs still process
   *  normally; this blocks only fresh risk-adding BUYs. */
  #userStreamGapEpoch: number | null = null;
  #userStreamEpoch = 0;
  #lastBid = 0;
  #lastAsk = 0;
  #lastGateGreen: boolean | null = null;
  #unknownFeeAssets = new Set<string>();
  #newSellConsequences = new Set<string>();
  /** Avoid hammering a still-open order if cancellation acknowledgement and
   * point-query visibility lag one another. A restart may safely try again. */
  readonly #partialBuyCancelAttemptAt = new Map<string, number>();
  #queue: Promise<void> = Promise.resolve();
  #started = false;
  /** 22.3: one generation-start capture attempt per process. */
  #generationStartRecorded = false;
  #acceptingWork = true;

  constructor(deps: EngineDeps) {
    this.#d = {
      config: deps.config,
      filters: deps.filters,
      store: deps.store,
      gate: deps.gate,
      risk: deps.risk,
      gateway: deps.gateway,
      alert: deps.alert,
      onEvent: deps.onEvent ?? (() => {}),
      nowFn: deps.nowFn ?? Date.now,
      generation: deps.generation ?? 1,
    };
    this.#haltCancelRetryDelaysMs = deps.haltCancelRetryDelaysMs ?? [];
    this.#sleep = deps.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#feeRates = deps.feeRates ?? { rateFor: () => undefined };
    if (deps.store.hasFeeIntegrityIssues()) {
      this.#buyPauseReasons.set("fee-integrity", "fee integrity: unresolved fee evidence");
    }
    const activeQuarantine = deps.store.activeQuarantine(deps.config.symbol);
    if (activeQuarantine) {
      this.#quarantined = true;
      this.#quarantineReason = activeQuarantine.reason;
      this.#acceptingWork = false;
    }
    this.levels = computeGridLevels(
      deps.config.lowerBound,
      deps.config.upperBound,
      deps.config.numGrids,
      deps.filters,
    );
  }

  get halted(): boolean {
    return this.#halted;
  }

  get haltReason(): string | null {
    return this.#haltReason;
  }

  /** The halt's cancel-all, while it is still running. */
  get haltCleanup(): Promise<void> | null {
    return this.#haltCleanupPending ? this.#haltCleanup : null;
  }

  get quarantined(): boolean {
    return this.#quarantined;
  }

  get quarantineReason(): string | null {
    return this.#quarantineReason;
  }

  get buysPaused(): string | null {
    return this.#buyPauseReasons.size > 0 ? [...this.#buyPauseReasons.values()].join("; ") : null;
  }

  get userStreamGap(): boolean {
    return this.#userStreamGapEpoch !== null;
  }

  get userStreamGapEpoch(): number | null {
    return this.#userStreamGapEpoch;
  }

  get currentPrice(): number {
    return this.#lastBid > 0 && this.#lastAsk > 0 ? (this.#lastBid + this.#lastAsk) / 2 : 0;
  }

  /** Serialize all mutating entry points: WS callbacks are sync, engine work is async.
   *  The catch handler AWAITS halt cleanup (cancel-all + retries) before the
   *  queue resolves — a fire-and-forget halt let callers (shutdown, the next
   *  enqueued tick) proceed while exchange orders were still unmanaged. */
  #enqueue(work: () => Promise<void>): Promise<void> {
    if (!this.#acceptingWork) return Promise.resolve();
    this.#queue = this.#queue.then(work).catch(async (e: unknown) => {
      if (this.#quarantined) {
        const message = `quarantine cleanup/queued work failed: ${(e as Error).message}`;
        this.#d.store.addEvent("quarantine", message, this.#d.nowFn());
        this.#d.alert(`QUARANTINE: ${message}`);
        return;
      }
      await this.haltNow(`engine error: ${(e as Error).message}`);
    });
    return this.#queue;
  }

  /** Run work that reads or repairs the ledger with no engine task interleaved.
   *  Its error reaches the caller instead of halting. Undefined = not run:
   *  admission is closed. Never call this from inside an engine task. */
  async runExclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
    let result: T | undefined;
    let failure: { error: unknown } | null = null as { error: unknown } | null;
    await this.#enqueue(async () => {
      try {
        result = await work();
      } catch (error) {
        failure = { error };
      }
    });
    if (failure) throw failure.error;
    return result;
  }

  /** Latch synchronously; privileged cleanup is appended despite closed admission. */
  quarantineNow(reason: string, report?: ExecutionReport): Promise<void> {
    let evidenceKey: string | undefined;
    if (report) {
      evidenceKey = this.#unknownReportKey(report);
      this.#d.store.recordUnknownExecutionReport({
        dedupeKey: evidenceKey,
        symbol: report.symbol,
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId,
        status: report.status,
        rawPayload: JSON.stringify(report),
        now: this.#d.nowFn(),
      });
      if (this.#quarantined) this.#d.onEvent("quarantine", reason);
    }
    if (!this.#quarantined) {
      this.#quarantined = true;
      this.#quarantineReason = reason;
      this.#acceptingWork = false;
      this.#d.store.activateQuarantine(this.#d.config.symbol, reason, evidenceKey, this.#d.nowFn());
      this.#d.onEvent("quarantine", reason);
      this.#d.alert(`QUARANTINE: ${reason}`);
      // Do not use ordinary admission: it is intentionally closed above.
      this.#queue = this.#queue
        .then(() => this.#quarantineCleanup(report))
        .catch((e: unknown) => {
          const message = `privileged cleanup failed: ${(e as Error).message}`;
          this.#d.store.addEvent("quarantine", message, this.#d.nowFn());
          this.#d.alert(`QUARANTINE cleanup FAILED: ${message}`);
        });
    }
    return this.#queue;
  }

  #unknownReportKey(r: ExecutionReport): string {
    return `execution:${r.symbol}:${r.orderId}:${r.clientOrderId}:${r.executionType}:${r.status}:${r.executedQty}:${r.cummulativeQuoteQty}:${r.tradeId}:${r.eventTime}`;
  }

  async #quarantineCleanup(trigger?: ExecutionReport): Promise<void> {
    if (trigger) {
      const queried = await this.#d.gateway.queryOrder(trigger.symbol, trigger.clientOrderId);
      const orderId = queried?.orderId ?? trigger.orderId;
      const trades = await this.#d.gateway.tradesForOrder(trigger.symbol, orderId);
      this.#d.store.recordUnknownExecutionReport({
        dedupeKey: `resolved:${this.#unknownReportKey(trigger)}`,
        symbol: trigger.symbol,
        clientOrderId: trigger.clientOrderId,
        exchangeOrderId: orderId,
        status: queried?.status ?? trigger.status,
        rawPayload: JSON.stringify({ report: trigger, queried, trades }),
        now: this.#d.nowFn(),
      });
    }

    const queriedKnown = new Map<string, ExchangeOrder | null>();
    for (const row of this.#d.store.openOrders()) {
      if (row.side !== "BUY") continue; // protective SELLs remain resting
      try {
        await this.#d.gateway.cancelOrder(row.symbol, row.clientOrderId);
      } catch (e) {
        this.#d.onEvent(
          "quarantine",
          `${row.clientOrderId}: cancel outcome unknown (${(e as Error).message}); querying exchange truth`,
        );
      }
      // A cancel acknowledgement is not settlement: it can race a fill.
      queriedKnown.set(row.clientOrderId, await this.#d.gateway.queryOrder(row.symbol, row.clientOrderId));
    }
    if (queriedKnown.size === 0) return;
    const open = [...queriedKnown.values()].filter(
      (o): o is ExchangeOrder => o !== null && isOpenStatus(o.status),
    );
    const result = await reconcile(
      this.#d.store,
      {
        openOrders: async () => open,
        queryOrder: async (clientOrderId) =>
          queriedKnown.has(clientOrderId)
            ? (queriedKnown.get(clientOrderId) ?? null)
            : this.#d.gateway.queryOrder(this.#d.config.symbol, clientOrderId),
        tradesForOrder: (symbol, orderId) => this.#d.gateway.tradesForOrder(symbol, orderId),
        ...(this.#d.gateway.accountBaseQty
          ? { accountBaseQty: (baseAsset: string) => this.#d.gateway.accountBaseQty!(baseAsset) }
          : {}),
      },
      {
        filters: this.#d.filters,
        gridLevels: this.levels,
        environment: ledgerEnvironment(this.#d.config),
        quoteAsset: this.#d.filters.quoteAsset,
        feeRates: this.#feeRates,
      },
    );
    if (!result.ok) {
      this.#d.onEvent(
        "quarantine",
        `known-BUY settlement remains unresolved: ${result.unresolved.join("; ")}`,
      );
    }
  }

  // ---- lifecycle -----------------------------------------------------------

  /** Enter the engine loop after startup checks (spec startup step 8). */
  start(currentBid: number, currentAsk: number): Promise<void> {
    return this.#enqueue(async () => {
      this.#started = true;
      this.#lastBid = currentBid;
      this.#lastAsk = currentAsk;
      await this.#retireStaleGenerationBuys();
      await this.#armGrid();
    });
  }

  /**
   * Amendment 2026-09-24 B: an existing grid restarted with the price outside
   * its range starts with the range buy-pause already set, exactly where the
   * candle-close path would have left a bot that never stopped. It must land
   * before start() arms anything; the candle-close path lifts it once a candle
   * closes back inside. The caller sends the one startup alert.
   */
  pauseBuysOutOfRangeAtStartup(reason: string): void {
    if (this.#started) throw new Error("pauseBuysOutOfRangeAtStartup must run before start()");
    this.#buyPauseReasons.set("risk-range", reason);
    this.#d.onEvent("risk", `buys paused: ${reason}`);
  }

  /** A kill from an earlier run: latched before reconcile's missed fills, so not
   *  even their paired SELLs are placed. The caller still issues haltNow. */
  latchHaltAtStartup(reason: string): void {
    if (this.#started) throw new Error("latchHaltAtStartup must run before start()");
    this.#halted = true;
    this.#haltReason = reason;
  }

  /** Rotation barrier: reject future callbacks immediately and resolve only
   *  after everything already serialized on the engine queue has finished. */
  stopForRotation(): Promise<void> {
    this.#acceptingWork = false;
    return this.#queue;
  }

  /**
   * A config change bumps the generation, but resting orders from the old
   * generation used the OLD sizing — without this, they occupy their levels
   * and the new config never takes effect there (armGrid skips occupied
   * levels). BUYs are just committed capital: cancel them so armGrid re-places
   * the level under the current config. SELLs keep resting whatever their
   * generation — they close cycles for inventory already bought, and canceling
   * them would strand that inventory (Section 2: never market-sell).
   */
  async #retireStaleGenerationBuys(): Promise<void> {
    for (const o of this.#d.store.openOrders()) {
      if (o.generation === this.#d.generation) continue;
      if (o.side === "SELL") {
        this.#d.onEvent(
          "order",
          `keeping g${o.generation} SELL at L${o.level} (${o.clientOrderId}) — it guards inventory and closes at its original price`,
        );
        continue;
      }
      try {
        const res = await this.#d.gateway.cancelOrder(this.#d.config.symbol, o.clientOrderId);
        if (res === "canceled") {
          this.#d.store.closeOrder(o.clientOrderId, "CANCELED", this.#d.nowFn());
          this.#d.onEvent(
            "order",
            `canceled stale g${o.generation} BUY at L${o.level} (${o.clientOrderId}) — re-placing at current sizing`,
          );
        } else {
          // Filled or already canceled: the execution report (or the next
          // startup's reconcile) settles the row — never guess here.
          this.#d.onEvent(
            "order",
            `stale g${o.generation} BUY ${o.clientOrderId} already gone on the exchange — leaving the row to reconcile`,
          );
        }
      } catch (e) {
        await this.haltNow(`cancel outcome unknown for stale ${o.clientOrderId}: ${(e as Error).message}`);
        return;
      }
    }
  }

  /** Hard halt: latch, cancel ALL open orders, alert. Manual restart required. */
  haltNow(reason: string): Promise<void> {
    if (this.#haltCleanup) return this.#haltCleanup;
    this.#halted = true;
    this.#haltReason = reason;
    this.#d.store.setMeta("lastHalt", `${new Date(this.#d.nowFn()).toISOString()} ${reason}`);
    this.#d.onEvent("halt", reason);
    this.#d.alert(`HARD HALT: ${reason}`);
    this.#haltCleanupPending = true;
    // At most one placement can be on the wire, and none starts once halted.
    const placing = this.#placing;
    this.#haltCleanup = (async () => {
      // Preservation is best-effort bookkeeping; cancel-all is the safety
      // action. `addPendingPair` throws by design on a non-equivalent existing
      // obligation, and letting that reject the cleanup would leave every
      // order resting through a hard halt — the one thing a halt exists to
      // prevent. Record the failure loudly and go on to cancel.
      let preserved = 0;
      try {
        preserved = this.#preserveProtectiveSellObligations();
      } catch (e) {
        const message =
          `preserving protective SELL obligations FAILED: ${(e as Error).message} — ` +
          "cancelling anyway; inventory will surface as unrepresented and reconcile must refuse unsafe repair";
        this.#d.onEvent("halt", message);
        this.#d.alert(`HALT CLEANUP: ${message}`);
      }
      if (preserved > 0) {
        this.#d.onEvent(
          "halt",
          `durably preserved ${preserved} protective SELL obligation(s) before cancel-all; no order was placed`,
        );
      }
      await this.#cancelAllWithRetries();
      if (placing) {
        // That order may have landed after the cancel-all above.
        await placing;
        await this.#cancelAllWithRetries();
      }
    })().finally(() => {
      this.#haltCleanupPending = false;
    });
    return this.#haltCleanup;
  }

  /** The halt's own cause (usually a network outage) also breaks the first
   *  cancel-all — keep retrying so orders don't rest unmanaged for hours. */
  async #cancelAllWithRetries(): Promise<void> {
    const delays = [0, ...this.#haltCancelRetryDelaysMs];
    for (let attempt = 1; attempt <= delays.length; attempt++) {
      if (delays[attempt - 1]! > 0) await this.#sleep(delays[attempt - 1]!);
      try {
        const n = await this.#d.gateway.cancelAllOpen(this.#d.config.symbol);
        this.#d.onEvent(
          "halt",
          `cancel-all issued (${n} orders)${attempt > 1 ? ` on attempt ${attempt}` : ""}`,
        );
        if (attempt > 1)
          this.#d.alert(`Halt cleanup recovered: cancel-all succeeded on attempt ${attempt} (${n} orders).`);
        return;
      } catch (e) {
        const last = attempt === delays.length;
        this.#d.onEvent(
          "halt",
          `cancel-all attempt ${attempt}/${delays.length} FAILED: ${(e as Error).message}` +
            (last ? " — flatten manually (npm run flatten)" : " — retrying"),
        );
        if (last)
          this.#d.alert(
            `cancel-all FAILED after halt (${delays.length} attempts) — run npm run flatten. ${(e as Error).message}`,
          );
      }
    }
  }

  #preserveProtectiveSellObligations(): number {
    return preserveProtectiveSells(
      this.#d.store,
      this.#d.config.symbol,
      this.#d.filters,
      (message) => this.#d.onEvent("halt", message),
      this.#d.nowFn(),
    );
  }

  // ---- user-data stream health (finding #3) --------------------------------

  /** Host calls this the moment the user-data stream disconnects: any fill
   *  between now and a confirmed reconnect+reconcile would be invisible. */
  pauseForStreamGap(reason: string): Promise<void> {
    // Like quarantineNow, admission closes synchronously. The queued callback
    // is bookkeeping only: work already ahead of it observes the latch at
    // every BUY REST boundary and before continuing an armGrid loop.
    const epoch = ++this.#userStreamEpoch;
    this.#userStreamGapEpoch = epoch;
    return this.#enqueue(async () => {
      this.#d.onEvent("stream", `user-data stream gap epoch ${epoch}: pausing new orders — ${reason}`);
    });
  }

  /** Host calls this only after reconciling past the gap (missed fills
   *  replayed) — never on the subscribe response alone, which proves the
   *  stream is back but nothing about what was missed while it was down. */
  resumeAfterStreamGap(epoch: number): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#userStreamGapEpoch !== epoch) {
        this.#d.onEvent(
          "stream",
          `reconciliation for stale stream epoch ${epoch} cannot resume current epoch ${this.#userStreamGapEpoch ?? "none"}`,
        );
        return;
      }
      this.#userStreamGapEpoch = null;
      this.#d.onEvent("stream", `user-data stream epoch ${epoch} reconciled — resuming`);
      if (this.#gateGreen()) await this.#armGrid();
      await this.#retryPendingPairs();
    });
  }

  // ---- market events -------------------------------------------------------

  onBookTicker(bid: number, ask: number): Promise<void> {
    if (!this.#acceptingWork) return Promise.resolve();
    // The gate's spread window wants EVERY update and is in-memory, so it sees
    // each one now. The engine's own work (a ledger read and maybe an order)
    // only needs the LATEST book, so at most one such task waits in the queue:
    // on a busy live feed the old one-task-per-update queue grew without bound
    // whenever the engine was slower than the stream.
    try {
      this.#d.gate.onBookTicker(bid, ask);
    } catch (e) {
      // Outside the queue now, so its error handler no longer covers this. Halt
      // THROUGH the queue, so a placement already in flight finishes before the
      // cancel-all goes out and cannot land after it.
      const reason = `engine error: ${(e as Error).message}`;
      return this.#enqueue(async () => {
        await this.haltNow(reason);
      });
    }
    this.#latestBook = { bid, ask };
    if (this.#bookTaskQueued) return this.#queue;
    this.#bookTaskQueued = true;
    return this.#enqueue(async () => {
      this.#bookTaskQueued = false;
      const book = this.#latestBook!;
      this.#lastBid = book.bid;
      this.#lastAsk = book.ask;
      if (!this.#started) return;
      if (this.#halted) return;
      await this.#retryPendingPairs();
    });
  }

  onCandleClose(candle: Candle): Promise<void> {
    return this.#enqueue(async () => {
      this.#d.gate.onCandleClose(candle);
      if (!this.#started) return;
      if (this.#halted) return;

      const verdict = this.#d.risk.evaluate({
        nowMs: this.#d.nowFn(),
        currentPrice: candle.close,
        lastClosedCandle: candle,
      });
      if (verdict.halts.length > 0) {
        await this.haltNow(verdict.halts.join("; "));
        return;
      }
      const feeReasons = verdict.pauseBuys.filter((reason) => reason.startsWith("fee integrity:"));
      const rangeReasons = verdict.pauseBuys.filter((reason) => !reason.startsWith("fee integrity:"));
      if (feeReasons.length > 0) {
        this.#buyPauseReasons.set("fee-integrity", feeReasons.join("; "));
      }
      if (rangeReasons.length > 0) {
        const reason = rangeReasons.join("; ");
        // The reason carries each candle's close, so it changes every minute
        // out of range: announce the pause once, then keep its text current.
        const wasPaused = this.#buyPauseReasons.has("risk-range");
        this.#buyPauseReasons.set("risk-range", reason);
        if (!wasPaused) {
          this.#d.onEvent("risk", `buys paused: ${reason}`);
          this.#d.alert(`Buys paused: ${reason}`);
        }
      } else if (this.#buyPauseReasons.delete("risk-range")) {
        this.#d.onEvent("risk", "buys resumed: price back inside range");
        this.#d.alert("Buys resumed: price back inside the grid range");
      }
      this.#syncFeeIntegrityPause();
      this.#liftRefusalPause();

      this.#checkGateTransition();
      if (this.#gateGreen()) await this.#armGrid();
      await this.#retryPendingPairs();
      // Run after #armGrid: the canceled remainder is intentionally re-armed
      // on a later candle, never in the same tick that retires this order.
      await this.#cancelStalePartialBuys();
    });
  }

  /**
   * Retire BUY remainders that have left acquired base unprotected for too
   * long. Cancel acknowledgements are not exchange truth: a final fill can
   * race the request, so point-query and feed the result through the same
   * reconciliation transaction used at startup/reconnect. That transaction
   * owns fee backfill, terminal state, and the unique pending obligation.
   */
  async #cancelStalePartialBuys(): Promise<void> {
    if (this.#quarantined) return;
    const now = this.#d.nowFn();
    const candidates = this.#d.store.openOrders().filter((row) => {
      if (row.side !== "BUY" || row.status !== "PARTIALLY_FILLED" || Number(row.executedQty) <= 0) {
        return false;
      }
      const lastAttempt = this.#partialBuyCancelAttemptAt.get(row.clientOrderId);
      return (
        now - row.updatedAt >= PARTIAL_BUY_MAX_REST_MS &&
        (lastAttempt === undefined || now - lastAttempt >= PARTIAL_BUY_CANCEL_RETRY_MS)
      );
    });

    if (candidates.length === 0) return;

    // Cancel every candidate first, then settle them all through ONE
    // reconcile. Reconciling per candidate re-point-queries the entire open
    // ledger each time (candidates x open rows REST calls) to learn exchange
    // truth that is identical for all of them. This mirrors the quarantine
    // settlement path above: cancel, memoize each point query, reconcile once.
    const queriedKnown = new Map<string, ExchangeOrder | null>();
    for (const row of candidates) {
      // Quarantine can latch synchronously while earlier queued work awaits
      // I/O. Break rather than return: an order this call already cancelled
      // must still be settled by this call's reconcile, or it is left canceled
      // on the exchange and PARTIALLY_FILLED in the ledger, with the base it
      // did acquire unprotected.
      if (this.#quarantined) break;
      this.#partialBuyCancelAttemptAt.set(row.clientOrderId, now);
      try {
        const outcome = await this.#d.gateway.cancelOrder(row.symbol, row.clientOrderId);
        this.#d.onEvent(
          "order",
          `${row.clientOrderId}: stale partial BUY remainder cancel returned ${outcome}; querying exchange truth`,
        );
      } catch (e) {
        this.#d.onEvent(
          "order",
          `${row.clientOrderId}: stale partial BUY cancel outcome unknown (${(e as Error).message}); querying exchange truth`,
        );
      }
      queriedKnown.set(row.clientOrderId, await this.#d.gateway.queryOrder(row.symbol, row.clientOrderId));
    }
    if (queriedKnown.size === 0) return;

    const stillOpen = [...queriedKnown.values()].filter(
      (o): o is ExchangeOrder => o !== null && isOpenStatus(o.status),
    );
    const result = await reconcile(
      this.#d.store,
      {
        openOrders: async () => stillOpen,
        queryOrder: async (clientOrderId) =>
          queriedKnown.has(clientOrderId)
            ? (queriedKnown.get(clientOrderId) ?? null)
            : this.#d.gateway.queryOrder(this.#d.config.symbol, clientOrderId),
        tradesForOrder: (symbol, orderId) => this.#d.gateway.tradesForOrder(symbol, orderId),
        ...(this.#d.gateway.accountBaseQty
          ? { accountBaseQty: (baseAsset: string) => this.#d.gateway.accountBaseQty!(baseAsset) }
          : {}),
      },
      {
        filters: this.#d.filters,
        gridLevels: this.levels,
        environment: ledgerEnvironment(this.#d.config),
        quoteAsset: this.#d.filters.quoteAsset,
        feeRates: this.#feeRates,
      },
    );
    this.#syncFeeIntegrityPause();
    // NOT `!result.ok` — see `reconcileDisagreements`.
    const disagreements = reconcileDisagreements(result);
    if (disagreements.length > 0) {
      void this.quarantineNow(
        `stale partial BUY settlement failed for ${[...queriedKnown.keys()].join(", ")}: ` +
          disagreements.join("; "),
      );
      return;
    }
    for (const miss of result.missedFills) {
      const settled = this.#d.store.getOrder(miss.clientOrderId);
      if (!settled) continue;
      this.#d.onEvent(
        "reconcile",
        `stale partial BUY settled as ${miss.finalStatus} at ${miss.executedQty}; arming protective SELL`,
      );
      await this.#afterFill(settled);
    }
    // Forget the throttle only once the LEDGER row is settled, not merely
    // because the exchange snapshot is terminal. When the settlement is
    // deferred behind a fee gap the row stays PARTIALLY_FILLED with an
    // unchanged updatedAt, so it requalifies as a candidate immediately —
    // dropping the throttle there bought another cancel, query and full
    // reconcile every single candle until someone ran resolve-fee-gap.
    for (const clientOrderId of queriedKnown.keys()) {
      const local = this.#d.store.getOrder(clientOrderId);
      if (!isOpenStatus(local?.status ?? "")) {
        this.#partialBuyCancelAttemptAt.delete(clientOrderId);
      }
    }
  }

  // ---- fills ---------------------------------------------------------------

  onExecutionReport(r: ExecutionReport): Promise<void> {
    if (r.symbol !== this.#d.config.symbol) return Promise.resolve();
    let authorized: ReturnType<GridStore["getAuthorizedOrder"]>;
    try {
      authorized = this.#d.store.getAuthorizedOrder(r.clientOrderId);
    } catch (e) {
      return this.quarantineNow(
        `authorized-ledger collision for ${r.clientOrderId}: ${(e as Error).message}`,
        r,
      );
    }
    if (!authorized) {
      return this.quarantineNow(`executionReport for unknown order ${r.clientOrderId} (${r.status})`, r);
    }
    if (authorized.kind === "disposal") {
      return this.#enqueue(async () => {
        const queried = await this.#d.gateway.queryOrder(r.symbol, r.clientOrderId);
        if (
          queried === null ||
          queried.symbol !== authorized.row.symbol ||
          queried.side !== "SELL" ||
          !decimalsEqual(queried.origQty, authorized.row.qty) ||
          !decimalsEqual(queried.price, authorized.row.price) ||
          (authorized.row.exchangeOrderId !== null && queried.orderId !== authorized.row.exchangeOrderId)
        ) {
          void this.quarantineNow(`disposal scope mismatch for ${r.clientOrderId}`, r);
          return;
        }
        // Same hole as the main report path, one branch over: `openDisposals`
        // filters on the three open statuses, so writing an unrecognized one
        // drops the row out of the open set with base that may never have
        // sold. Reconcile already refuses unknown statuses on both of its
        // disposal paths; this is the last writer that did not.
        //
        // Refusing means NOT writing: the row keeps its last known status and
        // stays visible as an open disposal, which is the recoverable
        // direction. Quarantine closes admission anyway, so nothing re-places
        // it behind the operator's back.
        if (!isExchangeOrderStatus(queried.status)) {
          void this.quarantineNow(
            `disposal ${r.clientOrderId} returned unrecognized status ${JSON.stringify(queried.status)} ` +
              `(executed ${queried.executedQty}) — this build has no settlement rule for it`,
            r,
          );
          return;
        }
        this.#d.store.updateDisposal(
          r.clientOrderId,
          queried.status,
          queried.executedQty,
          this.#d.nowFn(),
          queried.orderId,
          queried.cummulativeQuoteQty,
        );
      });
    }
    return this.#enqueue(async () => {
      if (r.executionType === "TRADE") {
        this.#checkFeeAsset(r);
        if (!Number.isSafeInteger(r.tradeId) || r.tradeId < 0) {
          this.#recordRuntimeFeeGap(
            r,
            "invalid_trade_id",
            "fatal",
            `${r.clientOrderId}: TRADE report has no valid trade id; raw commission ${r.commission} ${r.commissionAsset ?? "unknown"} was not applied`,
          );
        } else if (r.commission !== 0 && r.commissionAsset === null) {
          this.#recordRuntimeFeeGap(
            r,
            "unknown_commission_asset",
            "fatal",
            `${r.clientOrderId}: TRADE report has commission ${r.commission} with no commission asset`,
          );
        } else {
          const { feeQuote, feeBase, unvalued } = this.#feeSplit(r);
          if (unvalued) {
            this.#recordRuntimeFeeGap(
              r,
              "third_asset_unvalued",
              "unvalued",
              `${r.clientOrderId}: commission ${r.commission} ${r.commissionAsset ?? "unknown"} has no cached ${this.#d.filters.quoteAsset} valuation`,
            );
          }
          this.#d.store.applyTrade({
            symbol: r.symbol,
            tradeId: r.tradeId,
            clientOrderId: r.clientOrderId,
            feeAsset: r.commissionAsset,
            feeRaw: r.commission,
            feeQuote,
            feeBase,
            feeUnvalued: unvalued,
            now: this.#d.nowFn(),
          });
        }
      }
      // Reconcile refuses an unrecognized exchange status (step 26); the live
      // report path must too, and for a sharper reason. `statusRank[unknown]`
      // is undefined, `undefined < n` is false, so the monotonicity guard
      // waves it through, `terminal` is false, and the raw string lands in
      // orders.status. That row is then neither open nor terminal: invisible
      // to openOrders() and to reconcile, and carrying no protective SELL for
      // base it may already have acquired. EXPIRED_IN_MATCH (self-trade
      // prevention) is exactly this shape and only fires on live.
      if (!isExchangeOrderStatus(r.status)) {
        // `void`, not `await`: quarantineNow returns #queue, and this task is
        // running inside it — awaiting deadlocks. Same shape as the
        // more-executed-quantity branch below.
        void this.quarantineNow(
          `executionReport for ${r.clientOrderId} carries unrecognized status ${JSON.stringify(r.status)} ` +
            `(executed ${r.executedQty}) — this build has no settlement rule for it`,
          r,
        );
        return;
      }
      const state = {
        clientOrderId: r.clientOrderId,
        status: r.status,
        executedQty: r.executedQty,
        cummulativeQuoteQty: r.cummulativeQuoteQty,
        exchangeOrderId: r.orderId,
        now: this.#d.nowFn(),
      };
      const terminal = r.status === "FILLED" || r.status === "CANCELED" || r.status === "EXPIRED";
      const current = this.#d.store.getOrder(r.clientOrderId)!;
      const statusRank: Record<OrderRow["status"], number> = {
        PENDING_NEW: 0,
        NEW: 1,
        PARTIALLY_FILLED: 2,
        FILLED: 3,
        CANCELED: 3,
        REJECTED: 3,
        EXPIRED: 3,
      };
      const currentTerminal = statusRank[current.status] === 3;
      const stateRegressed =
        (currentTerminal && r.status !== current.status) ||
        statusRank[r.status] < statusRank[current.status] ||
        Number(r.executedQty) < Number(current.executedQty) ||
        Number(r.cummulativeQuoteQty) < Number(current.cummulativeQuoteQty);
      if (stateRegressed) {
        const carriesMoreExecution =
          Number(r.executedQty) > Number(current.executedQty) ||
          Number(r.cummulativeQuoteQty) > Number(current.cummulativeQuoteQty);
        if (carriesMoreExecution) {
          void this.quarantineNow(
            `exchange reported more executed quantity than the ledger holds for order ${r.clientOrderId}: ` +
              `executed base exchange=${r.executedQty}, ledger=${current.executedQty}; ` +
              `cumulative quote exchange=${r.cummulativeQuoteQty}, ledger=${current.cummulativeQuoteQty}`,
            r,
          );
          return;
        }
        this.#d.onEvent(
          "replay",
          `ignored non-monotonic executionReport for ${r.clientOrderId}: local ${current.status} ${current.executedQty}/${current.cummulativeQuoteQty}, report ${r.status} ${r.executedQty}/${r.cummulativeQuoteQty}`,
        );
        return;
      }
      const fatalGaps = this.#d.store
        .openFeeGapsForOrder(r.clientOrderId)
        .filter((gap) => gap.severity === "fatal");
      const existingDeferred = terminal
        ? this.#d.store
            .deferredConsequences("PENDING")
            .find((candidate) => candidate.clientOrderId === r.clientOrderId)
        : undefined;
      if (terminal && Number(r.executedQty) > 0 && (fatalGaps.length > 0 || existingDeferred)) {
        const buy = current.pairClientOrderId ? this.#d.store.getOrder(current.pairClientOrderId) : undefined;
        if (!existingDeferred && fatalGaps.length > 0)
          this.#d.store.deferConsequence({
            dedupeKey: `terminal:${r.clientOrderId}:${r.orderId}:${r.status}:${r.executedQty}:${r.cummulativeQuoteQty}`,
            clientOrderId: r.clientOrderId,
            consequenceKind: current.side === "BUY" ? "BUY_PAIR" : "SELL_CYCLE",
            terminalState: JSON.stringify(state),
            executedQty: r.executedQty,
            cummulativeQuoteQty: r.cummulativeQuoteQty,
            buyClientOrderId: current.side === "BUY" ? current.clientOrderId : current.pairClientOrderId,
            buyCostSnapshot: JSON.stringify(buy ?? (current.side === "BUY" ? current : null)),
            gapKeys: fatalGaps.map((gap) => gap.dedupeKey),
            consequencePayload: JSON.stringify({
              order: current,
              buy,
              filters: this.#d.filters,
              gridLevels: this.levels,
              environment: ledgerEnvironment(this.#d.config),
            }),
            now: this.#d.nowFn(),
          });
        this.#pauseForFeeIntegrity(r.clientOrderId);
        return;
      }
      const pairLevel = Math.min(current.level + 1, this.levels.length - 1);
      const buyObligation = sellableBuyObligation(
        r.executedQty,
        current.feeBase,
        this.levels[pairLevel]!,
        this.#d.filters,
      );
      const known =
        terminal && current.side === "BUY" && Number(r.executedQty) > 0
          ? this.#d.store.applyOrderStateWithPendingPair(state, {
              sourceClientOrderId: r.clientOrderId,
              originClientOrderId: r.clientOrderId,
              symbol: r.symbol,
              side: "SELL",
              level: pairLevel,
              generation: current.generation,
              qty: buyObligation.placeable ? buyObligation.sellableQty : "0",
              dustQty: buyObligation.placeable
                ? buyObligation.remainderQty
                : addBaseQuantities(buyObligation.sellableQty, buyObligation.remainderQty),
              costBasisQuote: Number(r.cummulativeQuoteQty) + current.feeQuote,
              createdAt: this.#d.nowFn(),
            })
          : terminal && current.side === "SELL" && Number(r.executedQty) > 0
            ? this.#applyTerminalSellConsequence(state, current)
            : this.#d.store.applyOrderState(state);
      if (!known) {
        const stillKnown = this.#d.store.getOrder(r.clientOrderId) !== undefined;
        this.#d.onEvent(
          stillKnown ? "replay" : "warn",
          stillKnown
            ? `executionReport consequence for ${r.clientOrderId} was already applied equivalently`
            : `executionReport for unknown order ${r.clientOrderId} (${r.status}) — ignored`,
        );
        return;
      }
      if (this.#halted) return;

      if (terminal && Number(r.executedQty) > 0) {
        const row = this.#d.store.getOrder(r.clientOrderId);
        if (row) await this.#afterFill(row);
      }
    });
  }

  /** Retroactive replace-on-fill for fills that happened while we were down. */
  processMissedFills(fills: readonly MissedFill[]): Promise<void> {
    return this.#enqueue(async () => {
      for (const miss of fills) {
        const row = this.#d.store.getOrder(miss.clientOrderId);
        if (!row) continue;
        this.#d.onEvent(
          "reconcile",
          `retroactive replace-on-fill for ${miss.clientOrderId} (${miss.executedQty})`,
        );
        await this.#afterFill(row);
      }
    });
  }

  // ---- replace-on-fill core ------------------------------------------------

  #applyTerminalSellConsequence(
    state: {
      clientOrderId: string;
      status: OrderRow["status"];
      executedQty: string;
      cummulativeQuoteQty: string;
      exchangeOrderId: number;
      now: number;
    },
    row: OrderRow,
  ): boolean {
    const alreadyRecorded = this.#d.store.cycleExistsForSell(row.clientOrderId);
    const buy = row.pairClientOrderId ? this.#d.store.getOrder(row.pairClientOrderId) : undefined;
    const importedOrigin = this.#d.store.getImportedSellOrigin(row.clientOrderId);
    const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
    const unitNotional = importedOrigin
      ? importedOrigin.costBasisQuote / Number(importedOrigin.originalQty)
      : hasBuy
        ? Number(buy.cummulativeQuoteQty) / Number(buy.executedQty)
        : Number(row.price);
    const unitFee = hasBuy ? buy.feeQuote / Number(buy.executedQty) : 0;
    const executedQty = Number(state.executedQty);
    const buyQuote = unitNotional * executedQty;
    const fees = unitFee * executedQty + row.feeQuote;
    const sellQuote = Number(state.cummulativeQuoteQty);
    const remainder = subtractBaseQuantities(row.origQty, state.executedQty);
    const sellableRemainder = floorToStep(remainder, this.#d.filters.stepSize);
    const stepDust = subtractBaseQuantities(remainder, sellableRemainder);
    const violations =
      Number(sellableRemainder) > 0 ? validateOrder(this.#d.filters, row.price, sellableRemainder) : [];
    const pending =
      Number(remainder) > 0
        ? {
            sourceClientOrderId: row.clientOrderId,
            originClientOrderId: row.pairClientOrderId ?? row.clientOrderId,
            symbol: row.symbol,
            side: row.side,
            level: row.level,
            generation: row.generation,
            qty: violations.length === 0 ? sellableRemainder : "0",
            dustQty: violations.length === 0 ? stepDust : remainder,
            costBasisQuote: (unitNotional + unitFee) * Number(remainder),
            createdAt: state.now,
          }
        : undefined;
    const known = this.#d.store.applyTerminalSellConsequence(
      state,
      {
        symbol: row.symbol,
        environment: ledgerEnvironment(this.#d.config),
        generation: row.generation,
        level: row.level,
        qty: state.executedQty,
        buyClientOrderId:
          row.pairClientOrderId ?? (importedOrigin ? `manual:${importedOrigin.origin}` : "unknown"),
        sellClientOrderId: row.clientOrderId,
        buyQuote,
        sellQuote,
        feeQuote: fees,
        pnlQuote: sellQuote - buyQuote - fees,
        unvalued: row.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
        closedAt: state.now,
      },
      pending,
    );
    if (known && !alreadyRecorded) this.#newSellConsequences.add(row.clientOrderId);
    return known;
  }

  async #afterFill(row: OrderRow): Promise<void> {
    if (row.side === "BUY") {
      if (row.pairClientOrderId !== null) return; // already paired (duplicate report)
      const existingPending = this.#d.store
        .pendingPairs(this.#d.config.symbol)
        .find((p) => p.originClientOrderId === row.clientOrderId);
      if (existingPending) {
        if (Number(existingPending.qty) <= 0) return;
        const level = this.#pairingLevel(row, existingPending, 1);
        if (level === null) return;
        await this.#placePaired(
          existingPending.side,
          level,
          existingPending.qty,
          row.clientOrderId,
          existingPending.costBasisQuote,
          existingPending.id,
        );
        return;
      }
      // A BUY that filled while we were down can belong to an older grid; its
      // recorded level indexes a grid that no longer exists (processMissedFills
      // replays exactly these). Translate through the price it actually filled
      // at rather than pairing against an unrelated level of the new grid.
      const sellLevel = this.#pairingLevel(
        row,
        {
          qty: String(Number(row.executedQty) - row.feeBase),
          dustQty: "0",
          costBasisQuote: Number(row.cummulativeQuoteQty) + row.feeQuote,
          level: row.level + 1,
          generation: row.generation,
        },
        1,
      );
      if (sellLevel === null) {
        this.#d.onEvent(
          "warn",
          `${row.clientOrderId}: filled at ${row.price}, and no level of the current grid covers its cost — ` +
            `holding ${row.executedQty} as PENDING_PAIR rather than selling it at an unrelated level`,
        );
        // Decompose exactly as every other obligation does. Storing the raw
        // executedQty claims base the fee already consumed and is not a
        // stepSize multiple, so LOT_SIZE would reject it on every retry — the
        // obligation would never place while representedBaseQty kept counting
        // base the account does not hold.
        const fallbackLevel = this.levels.length - 1;
        const fallback = sellableBuyObligation(
          row.executedQty,
          row.feeBase,
          this.levels[fallbackLevel]!,
          this.#d.filters,
        );
        this.#d.store.addPendingPair({
          originClientOrderId: row.clientOrderId,
          symbol: this.#d.config.symbol,
          side: "SELL",
          level: fallbackLevel,
          generation: this.#d.generation,
          qty: fallback.sellableQty,
          dustQty: fallback.remainderQty,
          costBasisQuote: Number(row.cummulativeQuoteQty) + row.feeQuote,
          createdAt: this.#d.nowFn(),
        });
        return;
      }
      const sellable = sellableBuyObligation(
        row.executedQty,
        row.feeBase,
        this.levels[Math.min(sellLevel, this.levels.length - 1)]!,
        this.#d.filters,
      ).sellableQty;
      if (Number(sellable) <= 0) {
        this.#d.onEvent(
          "warn",
          `${row.clientOrderId}: filled qty ${row.executedQty} not sellable after base fees — dust, no pair`,
        );
        return;
      }
      this.#d.onEvent(
        "fill",
        `BUY filled at L${row.level} (${row.executedQty}) -> SELL ${sellable} at L${sellLevel}`,
      );
      await this.#placePaired(
        "SELL",
        sellLevel,
        sellable,
        row.clientOrderId,
        Number(row.cummulativeQuoteQty) + row.feeQuote,
      );
      return;
    }

    // SELL side: full or partial cycle completion.
    const durableRemainder = this.#d.store
      .pendingPairs(this.#d.config.symbol)
      .find((p) => p.sourceClientOrderId === row.clientOrderId);
    const remainderLevel = durableRemainder ? this.#pairingLevel(row, durableRemainder, 0) : null;
    if (
      this.#d.store.cycleExistsForSell(row.clientOrderId) &&
      !this.#newSellConsequences.delete(row.clientOrderId)
    ) {
      if (durableRemainder && Number(durableRemainder.qty) > 0 && remainderLevel !== null) {
        this.#d.onEvent(
          "fill",
          `${row.clientOrderId}: partial fill sold ${row.executedQty} of ${row.origQty} — ` +
            `re-placing remainder ${durableRemainder.qty}`,
        );
        await this.#placePaired(
          durableRemainder.side,
          remainderLevel,
          durableRemainder.qty,
          durableRemainder.originClientOrderId,
          durableRemainder.costBasisQuote,
          durableRemainder.id,
        );
      }
      return;
    }
    const buy = row.pairClientOrderId ? this.#d.store.getOrder(row.pairClientOrderId) : undefined;
    const importedOrigin = this.#d.store.getImportedSellOrigin(row.clientOrderId);
    // Per-unit cost from the IMMUTABLE original buy (terminal before any SELL
    // is ever paired): safe to reuse across any number of replacement sells
    // for the same lot's remainder, never re-inflated to the buy's full size.
    const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
    const unitNotional = importedOrigin
      ? importedOrigin.costBasisQuote / Number(importedOrigin.originalQty)
      : hasBuy
        ? Number(buy!.cummulativeQuoteQty) / Number(buy!.executedQty)
        : Number(row.price);
    const unitFee = hasBuy ? buy!.feeQuote / Number(buy!.executedQty) : 0;

    const executedQty = Number(row.executedQty);
    const origQty = Number(row.origQty);
    const buyQuote = unitNotional * executedQty;
    const fees = unitFee * executedQty + row.feeQuote;
    const sellQuote = Number(row.cummulativeQuoteQty);
    const pnl = sellQuote - buyQuote - fees;
    this.#d.store.recordCycle({
      symbol: this.#d.config.symbol,
      environment: ledgerEnvironment(this.#d.config),
      generation: row.generation,
      level: row.level,
      qty: row.executedQty,
      buyClientOrderId:
        row.pairClientOrderId ?? (importedOrigin ? `manual:${importedOrigin.origin}` : "unknown"),
      sellClientOrderId: row.clientOrderId,
      buyQuote,
      sellQuote,
      feeQuote: fees,
      pnlQuote: pnl,
      unvalued: row.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
      closedAt: this.#d.nowFn(),
    });
    const partial = executedQty < origQty;
    this.#d.onEvent(
      "cycle",
      `cycle ${partial ? "partially " : ""}closed at L${row.level}: PnL ${pnl.toFixed(4)} (fees ${fees.toFixed(4)})` +
        (partial ? ` — sold ${row.executedQty} of ${row.origQty}` : ""),
    );

    // A canceled/expired SELL that only partially filled leaves the REMAINDER
    // as real, unsold inventory — re-place (or pend) it for the same lot
    // rather than silently dropping it from every risk/capital calculation
    // (correctness review, 2026-07-18: this was previously stranded).
    if (partial) {
      if (durableRemainder && Number(durableRemainder.dustQty) > 0) {
        this.#d.onEvent(
          "warn",
          `${row.clientOrderId}: unsold remainder ${durableRemainder.dustQty} after partial fill is dust — ` +
            `durably tracked for manual resolution`,
        );
      }
      if (durableRemainder && remainderLevel === null) {
        this.#d.onEvent(
          "warn",
          `${row.clientOrderId}: unsold remainder ${addBaseQuantities(durableRemainder.qty, durableRemainder.dustQty)} ` +
            `rested at ${row.price}, and no level of the current grid covers its cost — held as PENDING_PAIR`,
        );
      }
      if (durableRemainder && Number(durableRemainder.qty) > 0 && remainderLevel !== null) {
        this.#d.onEvent(
          "fill",
          `${row.clientOrderId}: partial fill sold ${row.executedQty} of ${row.origQty} — ` +
            `re-placing remainder ${durableRemainder.qty}`,
        );
        await this.#placePaired(
          durableRemainder.side,
          remainderLevel,
          durableRemainder.qty,
          durableRemainder.originClientOrderId,
          durableRemainder.costBasisQuote,
          durableRemainder.id,
        );
      }
      return; // do not re-arm a new BUY while this lot's remainder is unresolved
    }

    // Profit banking (Section 11.8): ledger entry + nudge at the threshold.
    const environment = ledgerEnvironment(this.#d.config);
    const lifetimeNet = this.#d.store.realizedSince(0, { environment }).pnlQuote;
    const bankable = this.#d.store.hasFeeIntegrityIssues()
      ? 0
      : bankableAmount(
          lifetimeNet,
          this.#d.store.bankedTotal(environment),
          this.#d.config.bankThresholdQuote,
        );
    if (bankable > 0) {
      this.#d.store.addBankEntry({
        ts: this.#d.nowFn(),
        amountQuote: bankable,
        lifetimeNetQuote: lifetimeNet,
        environment,
      });
      this.#d.onEvent(
        "bank",
        `banked +${bankable.toFixed(2)} — move it out of the exchange account (ledger only; keys cannot withdraw)`,
      );
      this.#d.alert(
        `Banked +${bankable.toFixed(2)} — move it off the exchange. Lifetime realized net: ${lifetimeNet.toFixed(2)}.`,
      );
    }

    // Re-arm: a fresh BUY one level below (this is a NEW risk-adding order -> gated).
    const buyLevel = row.level - 1;
    if (buyLevel < 0) return;
    if (!this.#gateGreen() || this.buysPaused !== null) {
      this.#d.onEvent(
        "gate",
        `re-arm BUY at L${buyLevel} deferred (gate red or buys paused) — will re-arm when green`,
      );
      return;
    }
    await this.#armGrid();
  }

  /** Place a paired (risk-reducing) order; on would-match, reprice per spec. */
  async #placePaired(
    side: OrderSide,
    level: number,
    qty: string,
    originId: string,
    costBasisQuote: number,
    pendingId?: number,
  ): Promise<void> {
    const placed = await this.#tryPlaceWithReprice(side, level, qty, originId, pendingId);
    if (placed && pendingId !== undefined) {
      this.#d.store.settlePendingPair(pendingId);
    } else if (!placed && pendingId === undefined) {
      this.#d.store.addPendingPair({
        originClientOrderId: originId,
        symbol: this.#d.config.symbol,
        side,
        level,
        generation: this.#d.generation,
        qty,
        costBasisQuote,
        createdAt: this.#d.nowFn(),
      });
      this.#d.onEvent(
        "pair",
        `${side} for ${originId} unplaceable now — held as PENDING_PAIR, retrying on ticks`,
      );
    }
  }

  async #tryPlaceWithReprice(
    side: OrderSide,
    intendedLevel: number,
    qty: string,
    pairOf: string | null,
    pendingId?: number,
  ): Promise<boolean> {
    let level: number | null = Math.min(Math.max(intendedLevel, 0), this.levels.length - 1);
    for (let attempt = 1; attempt <= REPRICE_MAX_ATTEMPTS; attempt++) {
      if (level === null) return false;
      if (this.#levelOccupied(level) || !this.#placeableAsMaker(side, level)) {
        const next = this.#nearestPlaceableLevel(side, level);
        if (next === null) return false;
        if (next !== level) {
          this.#d.onEvent("pair", `repricing ${side}: level L${intendedLevel} -> L${next} (price moved)`);
        }
        level = next;
      }
      const outcome = await this.#placeOrder(side, level, qty, pairOf, pendingId);
      if (outcome === "placed") return true;
      if (outcome === "halted" || outcome === "refused") return false;
      // would-match: the exchange's book is at or through the price we just tried.
      // Our own book cannot have changed (this task holds the queue), so retrying
      // the same level re-sends the identical refused order. Step one level in
      // the favourable direction (Section 4: the sell moves up, the buy down) and
      // log it, as every reprice must be.
      const stepped: number = side === "SELL" ? level + 1 : level - 1;
      const next: number | null =
        stepped >= 0 && stepped < this.levels.length ? this.#nearestPlaceableLevel(side, stepped) : null;
      if (next !== null) {
        this.#d.onEvent(
          "pair",
          `repricing ${side}: L${level} -> L${next} (the exchange rejected L${level} as would-match)`,
        );
      }
      level = next;
    }
    return false;
  }

  /** Write-ahead -> REST -> ack. Returns "would-match" for reprice handling. */
  async #placeOrder(
    side: OrderSide,
    level: number,
    qty: string,
    pairOf: string | null,
    pendingId?: number,
  ): Promise<"placed" | "would-match" | "refused" | "halted"> {
    const price = this.levels[level]!;
    const violations = validateOrder(this.#d.filters, price, qty);
    if (violations.length > 0) {
      await this.haltNow(`internal error: order fails filters (${violations.join("; ")})`);
      return "halted";
    }
    const clientOrderId = buildClientOrderId(
      this.#d.generation,
      side,
      level,
      makeOrderIdSuffix(this.#d.nowFn()),
    );
    this.#d.store.transaction(() => {
      this.#d.store.recordPendingNew({
        clientOrderId,
        symbol: this.#d.config.symbol,
        side,
        generation: this.#d.generation,
        level,
        price,
        origQty: qty,
        pairClientOrderId: pairOf,
        now: this.#d.nowFn(),
      });
      if (pendingId !== undefined) this.#d.store.setPendingPairReplacement(pendingId, clientOrderId);
    });
    try {
      // A halt or quarantine may have latched while this work was preparing its durable
      // write-ahead row. The REST boundary is the final admission check.
      if (this.#halted || this.#quarantined || (side === "BUY" && this.#userStreamGapEpoch !== null)) {
        this.#d.store.closeOrder(clientOrderId, "REJECTED", this.#d.nowFn());
        if (pendingId !== undefined) this.#d.store.clearPendingPairReplacement(pendingId);
        return "halted";
      }
      const call = this.#d.gateway.placeLimitMaker({
        symbol: this.#d.config.symbol,
        side,
        price,
        qty,
        clientOrderId,
      });
      this.#placing = call.catch(() => {});
      let res: { orderId: number };
      try {
        res = await call;
      } finally {
        this.#placing = null;
      }
      if (pairOf) {
        this.#d.store.ackOrderAndLinkPair(clientOrderId, res.orderId, pairOf, this.#d.nowFn());
      } else {
        this.#d.store.ackOrder(clientOrderId, res.orderId, this.#d.nowFn());
      }
      this.#d.onEvent("order", `${side} ${qty} @ ${price} (L${level}) placed as ${clientOrderId}`);
      if (this.#halted && side === "SELL") {
        // Halted mid-call: the cleanup is about to cancel this SELL, so its
        // obligation takes the preserved form now. The caller's settle is a no-op.
        if (pendingId !== undefined) this.#d.store.settlePendingPair(pendingId);
        this.#preserveProtectiveSellObligations();
      }
      return "placed";
    } catch (e) {
      if (e instanceof WouldMatchRejection) {
        this.#d.store.closeOrder(clientOrderId, "REJECTED", this.#d.nowFn());
        if (pendingId !== undefined) this.#d.store.clearPendingPairReplacement(pendingId);
        this.#d.onEvent("pair", `${clientOrderId} rejected: would immediately match`);
        return "would-match";
      }
      if (e instanceof OrderRefused) {
        // The exchange proved it placed nothing. That is a known outcome, not an
        // ambiguous one, so it must not tear down the book: a BUY refused for
        // balance after a few losing cycles is routine, and a halt here cancels
        // every resting order, protective SELLs included. The row closes, the
        // obligation (if any) stays durable, and NEW risk waits.
        this.#d.store.closeOrder(clientOrderId, "REJECTED", this.#d.nowFn());
        if (pendingId !== undefined) this.#d.store.clearPendingPairReplacement(pendingId);
        const now = this.#d.nowFn();
        const gateKey =
          pairOf === null
            ? null
            : pendingId !== undefined
              ? (this.#sourceOfPending(pendingId) ?? pairOf)
              : pairOf;
        if (e.reason === "order-rate guard") {
          // Our own throttle: it clears within seconds. No alert, no long
          // backoff; the arming pass resumes at the next candle close.
          if (gateKey !== null) this.#pairRetryAt.set(gateKey, now + RATE_GUARD_PAUSE_MS);
          this.#refusedUntil = Math.max(this.#refusedUntil ?? 0, now + RATE_GUARD_PAUSE_MS);
          this.#buyPauseReasons.set("order-refused", "order-rate guard: near Binance's 50 orders per 10 s");
          this.#d.onEvent("order", `${clientOrderId} held back by the local order-rate guard`);
          return "refused";
        }
        if (side === "SELL" && e.reason === "insufficient balance") {
          // The ledger says we hold base the exchange says we cannot sell. If the
          // account really holds less than the ledger owns, waiting does not fix
          // that and it is exactly what quarantine exists for (cancel resting
          // BUYs, keep SELLs, refuse to trade until reconcile has checked the
          // account). If the account holds enough (base still locked by an order
          // being replaced, or a surplus of its own) it is retried, but only so
          // many times in a row: an unexplained disagreement must not sit there
          // with an unprotected lot. The pairing stays durable either way.
          const missing = await this.#sellBalanceIsMissing();
          const repeats = gateKey === null ? 1 : (this.#sellBalanceRefusals.get(gateKey) ?? 0) + 1;
          if (gateKey !== null) this.#sellBalanceRefusals.set(gateKey, repeats);
          if (missing || repeats >= SELL_BALANCE_REFUSALS_BEFORE_QUARANTINE) {
            void this.quarantineNow(
              `SELL ${clientOrderId} refused for insufficient balance` +
                (missing
                  ? ": the ledger holds base the account does not"
                  : ` ${repeats} times in a row although the account holds the base: unexplained`) +
                ` (${e.message})`,
            );
            return "halted";
          }
        }
        if (gateKey !== null) this.#pairRetryAt.set(gateKey, now + REFUSED_PENDING_RETRY_MS);
        // While a pairing keeps being refused this is re-extended on every retry,
        // on purpose: no NEW risk while a protective SELL cannot be placed. The
        // alert (once per window) is how the operator hears it.
        this.#refusedUntil = now + ORDER_REFUSED_PAUSE_MS;
        this.#buyPauseReasons.set(
          "order-refused",
          `the exchange refused a ${side} (${e.reason}); buys wait ${ORDER_REFUSED_PAUSE_MS / 60_000} min`,
        );
        this.#d.onEvent("order", `${clientOrderId} refused by the exchange (${e.reason}): ${e.message}`);
        if (this.#lastRefusalAlertAt === null || now - this.#lastRefusalAlertAt >= REFUSAL_ALERT_MS) {
          this.#lastRefusalAlertAt = now;
          this.#d.alert(
            `Exchange refused a ${side} (${e.reason}): ${e.message}. Resting orders untouched; ` +
              (side === "SELL" ? "the pairing stays pending and retries. " : "") +
              `New buys paused ${ORDER_REFUSED_PAUSE_MS / 60_000} min.`,
          );
        }
        return "refused";
      }
      // Outcome unknown (network death mid-call, etc.): the order may exist.
      // Never guess — halt; reconciliation resolves the row on restart.
      await this.haltNow(`order placement outcome unknown for ${clientOrderId}: ${(e as Error).message}`);
      return "halted";
    }
  }

  // ---- grid arming ---------------------------------------------------------

  /** 22.3: record the market price this generation armed at, once, so the
   *  buy-and-hold benchmark exists for a real ledger too. This sits ON the
   *  money path, so it may never throw and never block arming: a failure
   *  leaves the row missing, and a missing row means the benchmark is simply
   *  not computable for this generation (never guessed, never back-filled). */
  #recordGenerationStart(): void {
    if (this.#generationStartRecorded) return;
    this.#generationStartRecorded = true; // one attempt per process, win or lose
    try {
      // A generation that already placed orders started before this process
      // did, so "the price right now" is NOT its entry — recording it would
      // anchor the benchmark to a restart instead of to the generation, which
      // is the guessing 22.3 forbids. Leave the row missing and let the
      // harness say the benchmark is not computable.
      if (this.#d.store.firstOrderTsForGeneration(this.#d.generation) !== null) return;
      const mark = this.currentPrice > 0 ? this.currentPrice : this.#lastBid;
      if (!(mark > 0)) return;
      this.#d.store.recordGenerationStart({
        generation: this.#d.generation,
        symbol: this.#d.config.symbol,
        environment: ledgerEnvironment(this.#d.config),
        startedAt: this.#d.nowFn(),
        entryPrice: roundPriceToTick(mark, this.#d.filters),
      });
    } catch (e) {
      this.#d.onEvent("validation", `generation start price not recorded: ${(e as Error).message}`);
    }
  }

  /** Place BUYs at every unoccupied level strictly below price (cold start and re-arm). */
  async #armGrid(): Promise<void> {
    if (
      !this.#started ||
      this.#halted ||
      this.#quarantined ||
      this.buysPaused !== null ||
      this.#userStreamGapEpoch !== null ||
      !this.#gateGreen()
    )
      return;
    const bid = this.#lastBid;
    if (!(bid > 0)) return;
    this.#recordGenerationStart();

    // Never the top level: it has no level above to sell at, so its lot would be
    // sold at the price it was bought at and lose both fees.
    for (let level = this.levels.length - 2; level >= 0; level--) {
      if (this.#halted || this.#userStreamGapEpoch !== null || this.#quarantined) return;
      const price = Number(this.levels[level]);
      if (price >= bid) continue;
      if (this.#levelOccupied(level) || this.#levelOccupied(level + 1, "SELL")) continue;

      let qty: string;
      try {
        qty = qtyForQuote(this.#d.config.quotePerOrder, price, this.#d.filters).qty;
      } catch (e) {
        await this.haltNow(`cannot size order at L${level}: ${(e as Error).message}`);
        return;
      }
      const commitment = this.#committedQuote() + Number(qty) * price;
      if (commitment > this.#d.config.totalQuoteCapital) {
        this.#d.onEvent(
          "capital",
          `skipping BUY at L${level}: would commit ${commitment.toFixed(2)} > cap ${this.#d.config.totalQuoteCapital}`,
        );
        continue;
      }
      const outcome = await this.#placeOrder("BUY", level, qty, null);
      // A refusal ends this pass: every remaining level has the same size and
      // would be refused for the same reason.
      if (outcome === "halted" || outcome === "refused") return;
      // would-match on a grid buy means price crossed below this level mid-flight;
      // the next armGrid pass re-evaluates from fresh book data.
    }
  }

  // ---- pending pairs -------------------------------------------------------

  async #retryPendingPairs(): Promise<void> {
    const pendingNow = this.#d.store.pendingPairs(this.#d.config.symbol);
    const live = new Set(pendingNow.map((p) => p.sourceClientOrderId));
    for (const origin of this.#pairRetryAt.keys()) if (!live.has(origin)) this.#pairRetryAt.delete(origin);
    for (const source of this.#sellBalanceRefusals.keys())
      if (!live.has(source)) this.#sellBalanceRefusals.delete(source);
    for (const pending of pendingNow) {
      if (this.#halted || this.#quarantined) return;
      const origin = this.#d.store.getOrder(pending.originClientOrderId);
      const existingSell = this.#d.store
        .openOrders()
        .find((o) => o.side === pending.side && o.pairClientOrderId === pending.originClientOrderId);
      const buyPairingObligation = pending.sourceClientOrderId === pending.originClientOrderId;
      if (
        buyPairingObligation &&
        origin?.pairClientOrderId !== null &&
        origin?.pairClientOrderId !== undefined
      ) {
        this.#d.store.settlePendingPair(pending.id);
        continue;
      }
      if (buyPairingObligation && this.#d.store.cycleExistsForBuy(pending.originClientOrderId)) {
        this.#d.store.settlePendingPair(pending.id);
        continue;
      }
      if (existingSell) {
        this.#d.store.setPair(pending.originClientOrderId, existingSell.clientOrderId, this.#d.nowFn());
        this.#d.store.settlePendingPair(pending.id);
        continue;
      }
      if (Number(pending.qty) <= 0) continue;
      const intendedLevel = this.#pairingLevel(origin, pending, 1);
      const level =
        intendedLevel === null || this.#placeableAsMaker(pending.side, intendedLevel)
          ? intendedLevel
          : this.#nearestPlaceableLevel(pending.side, intendedLevel);
      if (level !== null && validateOrder(this.#d.filters, this.levels[level]!, pending.qty).length === 0) {
        const now = this.#d.nowFn();
        const notBefore = this.#pairRetryAt.get(pending.sourceClientOrderId);
        if (notBefore === undefined || now >= notBefore) {
          this.#pairRetryAt.set(pending.sourceClientOrderId, now + PENDING_PAIR_RETRY_MS);
          const ok = await this.#tryPlaceWithReprice(
            pending.side,
            level,
            pending.qty,
            pending.originClientOrderId,
            pending.id,
          );
          if (ok) {
            this.#pairRetryAt.delete(pending.sourceClientOrderId);
            this.#sellBalanceRefusals.delete(pending.sourceClientOrderId);
            this.#d.store.settlePendingPair(pending.id);
            this.#d.onEvent("pair", `PENDING_PAIR for ${pending.originClientOrderId} placed`);
            continue;
          }
        }
      }
      if (!pending.alerted && this.#d.nowFn() - pending.createdAt > PENDING_PAIR_ALERT_MS) {
        this.#d.store.markPendingPairAlerted(pending.id);
        this.#d.alert(
          intendedLevel === null
            ? `Holding ${pending.qty} bought by ${pending.originClientOrderId}: no level of this range covers its cost, so it is not offered for sale`
            : `Pairing for ${pending.originClientOrderId} still unplaced after 5 min (${pending.side} ${pending.qty} intended L${intendedLevel})`,
        );
      }
    }
  }

  // ---- helpers -------------------------------------------------------------

  #gateGreen(): boolean {
    return this.#d.gate.evaluate(this.#d.nowFn()).green;
  }

  #checkGateTransition(): void {
    const status = this.#d.gate.evaluate(this.#d.nowFn());
    if (this.#lastGateGreen !== null && status.green !== this.#lastGateGreen) {
      const msg = status.green ? "gate GREEN: trading enabled" : `gate RED: ${status.reasons.join("; ")}`;
      this.#d.onEvent("gate", msg);
      this.#d.alert(msg);
    }
    this.#lastGateGreen = status.green;
  }

  #pauseForFeeIntegrity(clientOrderId: string): void {
    const wasPaused = this.#buyPauseReasons.has("fee-integrity");
    this.#buyPauseReasons.set("fee-integrity", "fee integrity: unresolved fee evidence");
    if (!wasPaused) {
      this.#d.onEvent("fee", `buys paused for fee integrity after ${clientOrderId}`);
      this.#d.alert(`Fee integrity gap on ${clientOrderId}: BUYs paused; protective SELLs remain resting.`);
    }
  }

  #syncFeeIntegrityPause(): void {
    if (this.#d.store.hasFeeIntegrityIssues()) {
      this.#buyPauseReasons.set("fee-integrity", "fee integrity: unresolved fee evidence");
    } else if (this.#buyPauseReasons.delete("fee-integrity")) {
      this.#d.onEvent("fee", "fee-integrity evidence resolved");
    }
  }

  #recordRuntimeFeeGap(
    r: ExecutionReport,
    kind: string,
    severity: "fatal" | "unvalued",
    message: string,
  ): void {
    const validTradeId = Number.isSafeInteger(r.tradeId) && r.tradeId >= 0;
    const evidenceIdentity = validTradeId
      ? `${r.orderId}:trade:${r.tradeId}`
      : `${r.orderId}:${r.executionType}:${r.status}:${r.executedQty}:${r.cummulativeQuoteQty}:${r.lastExecutedQty}:${r.lastExecutedPrice}`;
    this.#d.store.recordFeeGap({
      dedupeKey: `ws:${r.symbol}:${r.clientOrderId}:${evidenceIdentity}:${kind}`,
      symbol: r.symbol,
      clientOrderId: r.clientOrderId,
      exchangeOrderId: r.orderId,
      tradeId: validTradeId ? r.tradeId : null,
      evidenceIdentity,
      kind,
      severity,
      message,
      rawPayload: JSON.stringify(r),
      now: this.#d.nowFn(),
    });
    this.#d.onEvent("warn", message);
    this.#pauseForFeeIntegrity(r.clientOrderId);
  }

  /**
   * The current-grid level a filled order should be reasoned about at.
   *
   * For a current-generation order that is simply its recorded level. For one
   * left over from an older generation the recorded index belongs to a grid
   * that no longer exists, so it is translated through the price the order
   * actually sat at. Null means that price is outside the current grid — the
   * caller must not invent a level, because the levels it would pick are
   * arbitrary prices with no relationship to the lot's cost.
   */
  #levelForFilledOrder(row: OrderRow): number | null {
    if (row.generation === this.#d.generation) return row.level;
    const price = Number(row.price);
    const half = this.#halfStep();
    if (!(half > 0) || !Number.isFinite(price)) return null;
    let best: number | null = null;
    let bestDistance = Infinity;
    for (let i = 0; i < this.levels.length; i++) {
      const distance = Math.abs(Number(this.levels[i]) - price);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    return bestDistance <= half ? best : null;
  }

  /**
   * The level a SELL for this lot belongs at, or null to hold it. On the grid
   * that bought it, its own level plus `offset`. A lot from an older grid has no
   * level here: translate through its price, but never below the first level
   * that covers its unit cost plus the sell fee (Amendment 2026-12-23).
   */
  #pairingLevel(
    order: OrderRow | undefined,
    lot: Pick<PendingPairRow, "qty" | "dustQty" | "costBasisQuote" | "level" | "generation">,
    offset: 0 | 1,
  ): number | null {
    if ((order ?? lot).generation === this.#d.generation) return order ? order.level + offset : lot.level;
    const unitCost = lot.costBasisQuote / (Number(lot.qty) + Number(lot.dustQty));
    const floor = this.levels.findIndex((p) => Number(p) * (1 - this.#d.config.feePctPerSide) >= unitCost);
    if (floor < 0) return null;
    const translated = order ? this.#levelForFilledOrder(order) : null;
    return translated === null
      ? floor
      : Math.min(Math.max(translated + offset, floor), this.levels.length - 1);
  }

  /** Half the gap between adjacent levels; 0 when there is no grid to measure. */
  #halfStep(): number {
    if (this.levels.length < 2) return 0;
    return Math.abs(Number(this.levels[1]) - Number(this.levels[0])) / 2;
  }

  /**
   * Is this level already spoken for?
   *
   * A level INDEX is only meaningful inside its own generation. A config
   * change renumbers the grid, so index N before and after a re-range are
   * different prices. Orders of the current generation therefore occupy their
   * index as you would expect; an order left over from an older generation
   * instead reserves the price it actually rests at.
   *
   * Without this, surviving SELLs block levels that have nothing to do with
   * them: a real case had seven stale sells at old indices L1-L7 blocking
   * L0-L6 of a freshly re-ranged grid (armGrid also checks level+1 for a
   * SELL), killing seven of eleven levels while their real prices sat far
   * above the new range entirely.
   */
  #levelOccupied(level: number, side?: OrderSide): boolean {
    const levelPrice = Number(this.levels[level] ?? NaN);
    const halfStep = this.#halfStep();
    // Without a measurable grid there is nothing to compare prices against, so
    // fall back to the index — wrong only in the case this guards, and that
    // case needs at least two levels to exist.
    const priceComparable = Number.isFinite(levelPrice) && halfStep > 0;
    return this.#d.store.openOrders().some((o) => {
      if (side !== undefined && o.side !== side) return false;
      if (o.generation === this.#d.generation) return o.level === level;
      if (!priceComparable) return o.level === level;
      return Math.abs(Number(o.price) - levelPrice) < halfStep;
    });
  }

  /**
   * Nearest grid level placeable as a maker order right now, searching only in
   * the FAVOURABLE direction from `from`: a SELL looks at `from` and above, a
   * BUY at `from` and below (Section 4: a reprice "never reduces the pair's
   * profit"). The old search ran from the far end of the ladder, so a SELL
   * whose intended level was taken could land on the first free level above the
   * ask, which can be the very level the lot was bought at.
   */
  #nearestPlaceableLevel(side: OrderSide, from: number): number | null {
    const start = Math.min(Math.max(from, 0), this.levels.length - 1);
    if (side === "SELL") {
      for (let i = start; i < this.levels.length; i++) {
        if (this.#placeableAsMaker("SELL", i) && !this.#levelOccupied(i)) return i;
      }
    } else {
      for (let i = start; i >= 0; i--) {
        if (this.#placeableAsMaker("BUY", i) && !this.#levelOccupied(i)) return i;
      }
    }
    return null;
  }

  #sourceOfPending(pendingId: number): string | undefined {
    return this.#d.store.pendingPairs(this.#d.config.symbol).find((p) => p.id === pendingId)
      ?.sourceClientOrderId;
  }

  /** True when the account does NOT hold the base the ledger says the bot owns,
   *  or when that cannot be checked (never assume a mismatch is harmless). */
  async #sellBalanceIsMissing(): Promise<boolean> {
    if (!this.#d.gateway.accountBaseQty) return true;
    try {
      const expected = this.#d.store.ledgerInventory(
        this.#d.config.symbol,
        ledgerEnvironment(this.#d.config),
      ).accountBase;
      const actual = await this.#d.gateway.accountBaseQty(this.#d.filters.baseAsset);
      return !checkAccountBaseBalance(actual, expected, this.#d.filters.stepSize).sufficient;
    } catch {
      return true;
    }
  }

  /** Hold NEW BUYs for a reason owned by the host (the engine never lifts it).
   *  Protective SELLs and pairings are unaffected. */
  holdBuys(key: string, reason: string): void {
    if (this.#buyPauseReasons.get(key) !== reason) this.#d.onEvent("risk", `buys held: ${reason}`);
    this.#buyPauseReasons.set(key, reason);
  }

  releaseBuys(key: string): void {
    if (this.#buyPauseReasons.delete(key)) {
      this.#d.onEvent("risk", `buys released: ${key} cleared`);
      void this.#enqueue(async () => {
        if (this.#gateGreen()) await this.#armGrid();
      });
    }
  }

  #liftRefusalPause(): void {
    if (this.#refusedUntil === null || this.#d.nowFn() < this.#refusedUntil) return;
    this.#refusedUntil = null;
    if (this.#buyPauseReasons.delete("order-refused")) {
      this.#d.onEvent("order", "refusal pause over: trying the grid again");
    }
  }

  #placeableAsMaker(side: OrderSide, level: number): boolean {
    const price = Number(this.levels[level]);
    return side === "SELL" ? price > this.#lastAsk : price < this.#lastBid;
  }

  /** Quote committed to open buys + held inventory (for the capital cap).
   *  PENDING_PAIR rows are real held inventory too — a BUY that filled but
   *  couldn't place its paired SELL yet — and must count or the capital cap
   *  can be silently exceeded (correctness review, 2026-07-18). */
  #committedQuote(): number {
    let committed = 0;
    for (const o of this.#d.store.openOrders()) {
      if (o.side === "BUY") {
        committed += Number(o.price) * (Number(o.origQty) - Number(o.executedQty));
      } else {
        const remaining = Number(o.origQty) - Number(o.executedQty);
        const buy = o.pairClientOrderId ? this.#d.store.getOrder(o.pairClientOrderId) : undefined;
        committed +=
          buy && Number(buy.executedQty) > 0
            ? ((Number(buy.cummulativeQuoteQty) + buy.feeQuote) / Number(buy.executedQty)) * remaining
            : Number(o.price) * remaining;
      }
    }
    for (const p of this.#d.store.pendingPairs(this.#d.config.symbol)) {
      if (p.side !== "SELL") continue;
      const replacement = p.replacementClientOrderId
        ? this.#d.store.getOrder(p.replacementClientOrderId)
        : undefined;
      const linked = replacement?.status === "NEW" || replacement?.status === "PARTIALLY_FILLED";
      const totalQty = Number(p.qty) + Number(p.dustQty);
      const representedHere = (linked ? 0 : Number(p.qty)) + Number(p.dustQty);
      committed += totalQty > 0 ? (p.costBasisQuote * representedHere) / totalQty : 0;
    }
    return committed;
  }

  /** Split a report's commission into quote/base parts; unknown assets are flagged once. */
  #feeAssetChecked = false;

  /** 13.1: the first real fill reveals the ACTUAL fee tier — warn loudly when
   *  it contradicts what feePctPerSide assumes, in either direction. */
  #checkFeeAsset(r: ExecutionReport): void {
    if (this.#feeAssetChecked || r.commissionAsset === null || !(Number(r.executedQty) > 0)) return;
    this.#feeAssetChecked = true;
    const fee = this.#d.config.feePctPerSide;
    if (r.commissionAsset === "BNB" && fee > 0.00075) {
      this.#d.onEvent(
        "warn",
        `fees are paid in BNB (discount ACTIVE) but feePctPerSide is ${fee} — set 0.00075 so spacing and PnL match reality`,
      );
    } else if (r.commissionAsset !== "BNB" && fee > 0 && fee <= 0.00075) {
      this.#d.onEvent(
        "warn",
        `feePctPerSide ${fee} assumes the BNB discount but fees are paid in ${r.commissionAsset} — ` +
          `discount NOT active; enable it or set feePctPerSide 0.001`,
      );
    }
  }

  #feeSplit(r: ExecutionReport): { feeQuote: number; feeBase: number; unvalued: boolean } {
    if (!r.commission || !r.commissionAsset) return { feeQuote: 0, feeBase: 0, unvalued: false };
    if (r.commissionAsset === this.#d.filters.quoteAsset)
      return { feeQuote: r.commission, feeBase: 0, unvalued: false };
    if (r.commissionAsset === this.#d.filters.baseAsset) {
      return { feeQuote: r.commission * Number(r.lastExecutedPrice), feeBase: r.commission, unvalued: false };
    }
    const rate = this.#feeRates.rateFor(r.commissionAsset);
    if (rate !== undefined) return { feeQuote: r.commission * rate, feeBase: 0, unvalued: false };
    if (!this.#unknownFeeAssets.has(r.commissionAsset)) {
      this.#unknownFeeAssets.add(r.commissionAsset);
      this.#d.onEvent(
        "warn",
        `commission in ${r.commissionAsset} has no cached ${this.#d.filters.quoteAsset} rate — raw fee ${r.commission} recorded, PnL slightly overstated`,
      );
    }
    return { feeQuote: 0, feeBase: 0, unvalued: true };
  }
}
