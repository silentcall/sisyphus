// npm run rotate — Stage A rotation (BUILD_SPEC.md Section 11.7): a crash-safe,
// resumable state machine that encodes the manual symbol-switch procedure.
// The persisted state is the last COMPLETED step; every step is idempotent;
// a crash resumes from the next step or stops loudly — never guesses.
//
//   PLANNED -> ENGINE_STOPPED -> FLATTENED -> RECONCILED -> DISPOSED
//           -> RECONFIGURED -> (IDLE + lastRotationAt + 'rotation' event)
//
// Missed fills found at RECONCILED are handled HERE, not deferred: reconcile
// syncs the rows immediately, so a later bot startup would never re-detect
// them. SELL fills become recorded cycles (deterministic math, duplicate-
// guarded); BUY fills become inventory that joins the maker-only disposal or
// stop the machine resumably when disposal wasn't authorized.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";

import { loadConfigFile, loadCredentials, writeFileAtomic, type GridBotConfig } from "./config.js";
import { BinanceRest, BinanceApiError, isWouldMatchError, accountBaseQty } from "./binanceRest.js";
import {
  addBaseQuantities,
  canonicalBaseQuantity,
  decimalsEqual,
  floorToStep,
  parseSymbolFilters,
  subtractBaseQuantities,
  type SymbolFilters,
} from "./exchangeFilters.js";
import {
  GridStore,
  isOpenStatus,
  ledgerDatabasePath,
  ledgerEnvironment,
  type LedgerEnvironment,
  type OrderRow,
} from "./state.js";
import { reconcile, formatReconcileReport, type ExchangeOrder, type ReconcileReport } from "./reconcile.js";
import { runFlatten } from "./flatten.js";
import { RiskMonitor } from "./risk.js";
import { FileLogger } from "./logger.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import type { DerivedRange } from "./scanner.js";
import { FeeConverter } from "./feeConverter.js";
import { computeGridLevels } from "./grid.js";

const META_STATE = "rotationState";
const META_PLAN = "rotationPlan";
const HEARTBEAT_FRESH_MS = 90_000;

export type RotationState =
  "PLANNED" | "ENGINE_STOPPED" | "FLATTENED" | "RECONCILED" | "DISPOSED" | "RECONFIGURED";

const ORDER: readonly RotationState[] = [
  "PLANNED",
  "ENGINE_STOPPED",
  "FLATTENED",
  "RECONCILED",
  "DISPOSED",
  "RECONFIGURED",
];

export interface RotationPlan {
  /** "rerange" (13.3) keeps the symbol and only moves the bounds; identical
   *  state machine otherwise. */
  kind: "rotate" | "rerange";
  /** Who initiated it — only [stage_b] events consume Stage B budgets
   *  (issue #4: manual actions are logged, never budget-counted). */
  origin: "manual" | "stage_b";
  fromSymbol: string;
  toSymbol: string;
  lowerBound: number;
  upperBound: number;
  /** Base qty to maker-sell on fromSymbol after flatten ("0" = nothing). */
  disposeQty: string;
  /** Human authorized disposal (--dispose). Without it, discovered inventory stops the machine. */
  disposeAuthorized: boolean;
  scanTs: number;
  createdAt: number;
}

export function readRotation(store: GridStore): { state: RotationState; plan: RotationPlan } | null {
  const state = store.getMeta(META_STATE);
  const plan = store.getMeta(META_PLAN);
  if (!state || !plan) return null;
  const parsed = JSON.parse(plan) as Partial<RotationPlan> & Omit<RotationPlan, "kind" | "origin">;
  // Plans persisted before kind/origin existed were always manual full rotations.
  return {
    state: state as RotationState,
    plan: { kind: "rotate", origin: "manual", ...parsed },
  };
}

function persist(store: GridStore, state: RotationState, plan: RotationPlan): void {
  store.transaction(() => {
    store.setMeta(META_STATE, state);
    store.setMeta(META_PLAN, JSON.stringify(plan));
  });
}

function clearRotation(store: GridStore): void {
  store.transaction(() => {
    store.setMeta(META_STATE, "");
    store.setMeta(META_PLAN, "");
  });
}

/** Stops the machine WITHOUT clearing state — resolve, then rerun to resume. */
export class RotationStop extends Error {}

/** Refused before anything is cancelled: reconcile will not invent an owner for
 *  an imported SELL's coin, so the machine would stop with it unprotected. */
export function importedSellRefusal(ids: readonly string[]): string {
  return (
    `imported sell order(s) still open: ${ids.join(", ")} — ` +
    "their coin has no recorded BUY, so it could not be re-placed; wait for them to fill"
  );
}

/** disposeInventory sold SOME but not all of the target quantity — carries
 *  the true remainder so the caller can persist it instead of resubmitting
 *  the original (already-partially-sold) amount on the next attempt. */
export class DisposalPartial extends Error {
  constructor(
    public readonly remainingQty: string,
    message: string,
  ) {
    super(message);
    this.name = "DisposalPartial";
  }
}

export interface RotateDeps {
  store: GridStore;
  environment: LedgerEnvironment;
  /** True while the engine's heartbeat is fresh — rotation must refuse. */
  heartbeatFresh: () => boolean;
  /** Inventory visible before flatten cancels its protective SELLs. */
  inventoryBeforeFlatten: () => { openSellQty: number; costQuote: number };
  maxRotateInventoryQuote: number;
  /** Current exchange snapshot used only for authorized-ledger ownership. */
  openOrdersForOwnership: (symbol: string) => Promise<readonly RotationOpenOrder[]>;
  cancelAllOpen: (symbol: string) => Promise<number>;
  reconcileOldSymbol: (symbol: string) => Promise<ReconcileReport>;
  /** Maker-only disposal; resolves when sold, throws on timeout. Never MARKET. */
  disposeInventory: (symbol: string, qty: string, planId: string) => Promise<void>;
  writeConfigPatch: (p: { symbol: string; lowerBound: number; upperBound: number }) => void;
  out: (line: string) => void;
  nowFn?: () => number;
}

export type RotationOpenOrder = Pick<
  ExchangeOrder,
  "clientOrderId" | "orderId" | "symbol" | "side" | "price" | "origQty" | "status"
>;

/** IDs, naming grammar and prefixes prove nothing; only an authorized ledger
 *  row explains an exchange order. Disposal rows are first-class ownership. */
export function unexplainedOpenOrderIds(
  store: GridStore,
  symbol: string,
  open: readonly RotationOpenOrder[],
): string[] {
  const unexplained: string[] = [];
  for (const order of open) {
    const authorized = store.getAuthorizedOrder(order.clientOrderId);
    if (authorized === undefined) {
      unexplained.push(`${order.clientOrderId} (no authorized local row)`);
      continue;
    }
    const local = authorized.row;
    const reasons: string[] = [];
    if (local.symbol !== symbol || order.symbol !== symbol) {
      reasons.push(`symbol local=${local.symbol} exchange=${order.symbol} expected=${symbol}`);
    }
    if (!isOpenStatus(local.status)) reasons.push(`local row is terminal (${local.status})`);
    const localSide = authorized.kind === "disposal" ? "SELL" : authorized.row.side;
    if (localSide !== order.side) reasons.push(`side local=${localSide} exchange=${order.side}`);
    const localQty = authorized.kind === "disposal" ? authorized.row.qty : authorized.row.origQty;
    if (!decimalsEqual(localQty, order.origQty)) {
      reasons.push(`quantity local=${localQty} exchange=${order.origQty}`);
    }
    if (!decimalsEqual(local.price, order.price)) {
      reasons.push(`price local=${local.price} exchange=${order.price}`);
    }
    if (local.exchangeOrderId !== null && local.exchangeOrderId !== order.orderId) {
      reasons.push(`orderId local=${local.exchangeOrderId} exchange=${order.orderId}`);
    }
    if (reasons.length > 0) unexplained.push(`${order.clientOrderId} (${reasons.join("; ")})`);
  }
  return unexplained;
}

export interface MissedSellResult {
  recorded: number;
  /** Unsold remainder base qty from a sell that only partially filled before
   *  flatten canceled it — there is no grid to re-place it on during a
   *  rotation, so it must join disposal rather than vanish (same defect as
   *  the live-engine partial-fill bug, correctness review 2026-07-18). */
  strandedQty: number;
}

/** Record cycles for SELL fills that landed while no engine was alive (engine math, duplicate-guarded). */
export function recordMissedSellCycles(
  store: GridStore,
  sellClientOrderIds: readonly string[],
  nowMs: number,
  environment: LedgerEnvironment,
): MissedSellResult {
  let recorded = 0;
  let strandedQty = 0;
  for (const id of sellClientOrderIds) {
    const row = store.getOrder(id);
    if (!row || row.side !== "SELL" || Number(row.executedQty) <= 0) continue;
    if (store.cycleExistsForSell(row.clientOrderId)) continue;
    const buy = row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined;
    const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
    // Per-unit cost from the immutable original buy — see engine.ts#afterFill
    // for why this is safe to prorate rather than charging the full buy cost
    // against whatever fraction of the sell actually executed.
    const unitNotional = hasBuy
      ? Number(buy!.cummulativeQuoteQty) / Number(buy!.executedQty)
      : Number(row.price);
    const unitFee = hasBuy ? buy!.feeQuote / Number(buy!.executedQty) : 0;
    const executedQty = Number(row.executedQty);
    const origQty = Number(row.origQty);
    const buyQuote = unitNotional * executedQty;
    const fees = unitFee * executedQty + row.feeQuote;
    const sellQuote = Number(row.cummulativeQuoteQty);
    store.recordCycle({
      symbol: row.symbol,
      environment,
      generation: row.generation,
      level: row.level,
      qty: row.executedQty,
      buyClientOrderId: row.pairClientOrderId ?? "unknown",
      sellClientOrderId: row.clientOrderId,
      buyQuote,
      sellQuote,
      feeQuote: fees,
      pnlQuote: sellQuote - buyQuote - fees,
      unvalued: row.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
      closedAt: nowMs,
    });
    recorded++;
    if (executedQty < origQty) strandedQty += origQty - executedQty;
  }
  return { recorded, strandedQty };
}

// ---------------------------------------------------------------------------
// Disposal (11.7 manual --dispose): maker-only, cumulative-executed-tracked
// ---------------------------------------------------------------------------

/** The exchange operations disposal needs, injected so the retry/accounting
 *  logic (finding #4) is testable without a live REST client. */
export interface DisposalOps {
  bidPrice: (symbol: string) => Promise<number>;
  /** Throws WouldMatch-like (caller treats as "reprice, try again") on -2010. */
  placeMakerSell: (
    symbol: string,
    qty: string,
    price: string,
    clientOrderId: string,
  ) => Promise<void | { orderId: number }>;
  /** null = the exchange has no record of this order (e.g. Binance -2013). */
  queryOrder: (
    symbol: string,
    clientOrderId: string,
  ) => Promise<{
    status: string;
    executedQty: string;
    orderId?: number;
    cummulativeQuoteQty?: string;
  } | null>;
  /** Never throws for "already gone" (-2011) — swallow it; the caller ALWAYS
   *  re-queries afterward rather than trusting a cancel response as proof of fill. */
  cancelOrder: (symbol: string, clientOrderId: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export class WouldMatchDisposal extends Error {}

/**
 * Maker-only disposal of `qty` base on `symbol`, tracking CUMULATIVE executed
 * quantity across attempts (finding #4: the original resubmitted the full
 * original qty on every attempt, which could oversell past what's actually
 * held once an earlier attempt had partially filled). Never trusts a cancel
 * race's "-2011 unknown order" as proof of a fill — always re-queries the
 * order's true terminal state.
 */
export async function disposeInventoryCore(
  symbol: string,
  qty: string,
  filters: SymbolFilters,
  ops: DisposalOps,
  out: (line: string) => void,
  durability?: { store: GridStore; planId: string },
): Promise<void> {
  const now = ops.nowFn ?? Date.now;
  const targetStr = floorToStep(qty, filters.stepSize);
  const target = Number(targetStr);
  const trackDust = (dustQty: number, reason: "sub-step" | "below-min-notional"): void => {
    if (!durability || !(dustQty > 0)) return;
    const note = `rotation ${durability.planId} disposal ${reason} remainder`;
    if (durability.store.inventoryAdjustments(symbol).some((row) => row.note === note)) return;
    durability.store.recordInventoryAdjustment({
      symbol,
      kind: "DUST",
      // Dust is by definition sub-step, so it is exactly the magnitude that
      // `String` would render as "1e-7" and make unparseable on read back.
      qty: canonicalBaseQuantity(dustQty),
      costBasisQuote: 0,
      note,
      now: now(),
    });
  };
  trackDust(Number(subtractBaseQuantities(qty, targetStr)), "sub-step");
  let totalExecuted = durability
    ? durability.store
        .disposalsForPlan(durability.planId)
        .reduce((sum, row) => sum + Number(row.executedQty), 0)
    : 0;
  const tickDecimals = Math.max(0, filters.tickSize.replace(/0+$/, "").split(".")[1]?.length ?? 0);
  const isDust = (remaining: number, bid: number): boolean =>
    remaining <= 0 || remaining * bid < Number(filters.minNotional);

  const settle = async (clientOrderId: string): Promise<number> => {
    for (let poll = 0; poll < 10; poll++) {
      await ops.sleep(3000);
      const o = await ops.queryOrder(symbol, clientOrderId);
      if (o === null) continue;
      durability?.store.updateDisposal(
        clientOrderId,
        o.status,
        o.executedQty,
        now(),
        o.orderId,
        o.cummulativeQuoteQty,
      );
      if (o.status === "FILLED") return Number(o.executedQty);
      if (o.status !== "NEW" && o.status !== "PARTIALLY_FILLED") return Number(o.executedQty);
    }
    await ops.cancelOrder(symbol, clientOrderId);
    const final = await ops.queryOrder(symbol, clientOrderId);
    if (final === null) {
      if (durability) {
        throw new Error(
          `disposal ${clientOrderId} outcome remains unknown after query/cancel — refusing another order`,
        );
      }
      return 0;
    }
    durability?.store.updateDisposal(
      clientOrderId,
      final.status,
      final.executedQty,
      now(),
      final.orderId,
      final.cummulativeQuoteQty,
    );
    return Number(final.executedQty);
  };

  if (durability) {
    for (const row of durability.store.disposalsForPlan(durability.planId)) {
      if (row.status !== "PENDING_NEW" && row.status !== "NEW" && row.status !== "PARTIALLY_FILLED") {
        continue;
      }
      await settle(row.clientOrderId);
    }
    totalExecuted = durability.store
      .disposalsForPlan(durability.planId)
      .reduce((sum, row) => sum + Number(row.executedQty), 0);
  }

  for (let attempt = 1; attempt <= 4; attempt++) {
    // Math.max: floorToStep rejects a negative, which an over-executed
    // disposal (a fill racing the executed-qty read) would otherwise hand it.
    const remaining = Number(floorToStep(Math.max(0, target - totalExecuted), filters.stepSize));
    const bid = await ops.bidPrice(symbol);
    if (isDust(remaining, bid)) {
      if (remaining > 0) {
        trackDust(remaining, "below-min-notional");
        out(
          `remaining ${remaining} is dust (below step or minNotional at current book) — leaving it, cannot be sold further`,
        );
      }
      return;
    }
    const remainingStr = floorToStep(remaining, filters.stepSize);
    const tick = Number(filters.tickSize);
    const price = (Math.ceil(bid / tick) * tick + tick).toFixed(tickDecimals);
    const priorAttempts = durability?.store.disposalsForPlan(durability.planId).length ?? 0;
    const clientOrderId = `rotD${now().toString(36)}${attempt + priorAttempts}`;
    durability?.store.recordPendingDisposal({
      clientOrderId,
      planId: durability.planId,
      symbol,
      qty: remainingStr,
      price,
      now: now(),
    });
    try {
      const placed = await ops.placeMakerSell(symbol, remainingStr, price, clientOrderId);
      if (placed) {
        durability?.store.updateDisposal(clientOrderId, "NEW", "0", now(), placed.orderId);
      }
    } catch (e) {
      if (e instanceof WouldMatchDisposal) {
        durability?.store.updateDisposal(clientOrderId, "REJECTED", "0", now());
        continue;
      }
      throw e;
    }
    durability?.store.updateDisposal(clientOrderId, "NEW", "0", now());
    out(`disposal attempt ${attempt}: SELL ${remainingStr} @ ${price} (${clientOrderId})`);

    totalExecuted += await settle(clientOrderId);
    if (totalExecuted >= target) return;
  }

  const remainingQty = floorToStep(Math.max(0, target - totalExecuted), filters.stepSize);
  if (Number(remainingQty) <= 0) return;
  throw new DisposalPartial(
    remainingQty,
    `disposal incomplete after 4 maker attempts: sold ${totalExecuted}, ${remainingQty} still held on ${symbol}`,
  );
}

/** Base inventory awaiting paired sells, summed from open SELL rows (pre-flatten). */
export function inventoryQtyFromOpenSells(openOrders: readonly OrderRow[]): number {
  let qty = 0;
  for (const row of openOrders) {
    if (row.side !== "SELL") continue;
    const remaining = Number(row.origQty) - Number(row.executedQty);
    if (remaining > 0) qty += remaining;
  }
  return qty;
}

/**
 * Run (or resume) the rotation. Persists after each completed step; throws
 * RotationStop (state kept) when human input is required; rethrows hard
 * failures with the state kept at the last completed step.
 */
export async function executeRotation(deps: RotateDeps, newPlan?: RotationPlan): Promise<void> {
  const { store, out } = deps;
  const now = deps.nowFn ?? Date.now;

  let state: RotationState;
  let plan: RotationPlan;
  const existing = readRotation(store);
  if (existing) {
    ({ state, plan } = existing);
    out(`resuming rotation ${plan.fromSymbol} -> ${plan.toSymbol} from state ${state}`);
  } else {
    if (newPlan === undefined) throw new Error("no rotation in progress and no plan given");
    plan = newPlan;
    persist(store, "PLANNED", plan);
    state = "PLANNED";
    out(`rotation planned: ${plan.fromSymbol} -> ${plan.toSymbol} [${plan.lowerBound}, ${plan.upperBound}]`);
  }

  const done = (s: RotationState): boolean => ORDER.indexOf(state) >= ORDER.indexOf(s);

  if (!done("ENGINE_STOPPED")) {
    if (deps.heartbeatFresh()) {
      throw new RotationStop(
        "the bot is RUNNING (fresh heartbeat) — quit it (q), then rerun npm run rotate to resume",
      );
    }
    persist(store, (state = "ENGINE_STOPPED"), plan);
    out("engine confirmed stopped");
  }

  // Amendment 2026-12-23: a re-range keeps its coin, so no cap or disposal
  // applies: each lot crosses as its PENDING_PAIR and the new session places it.
  const keepsHeldCoin = plan.kind === "rerange" && !plan.disposeAuthorized;

  if (!done("FLATTENED")) {
    const inventory = deps.inventoryBeforeFlatten();
    if (!keepsHeldCoin && inventory.costQuote > deps.maxRotateInventoryQuote && !plan.disposeAuthorized) {
      throw new RotationStop(
        `held inventory costs ${inventory.costQuote.toFixed(2)} quote ` +
          `(cap ${deps.maxRotateInventoryQuote}) — protective SELLs were left open; ` +
          `authorize maker-only disposal with npm run rotate -- --dispose`,
      );
    }
    if (plan.disposeAuthorized && inventory.openSellQty > Number(plan.disposeQty)) {
      plan = { ...plan, disposeQty: canonicalBaseQuantity(inventory.openSellQty) };
      persist(store, state, plan);
    }

    const exchangeOpen = await deps.openOrdersForOwnership(plan.fromSymbol);
    const unexplained = unexplainedOpenOrderIds(store, plan.fromSymbol, exchangeOpen);
    if (unexplained.length > 0) {
      throw new RotationStop(
        `unexplained open order(s) on ${plan.fromSymbol}: ${unexplained.join(", ")} — ` +
          "rotation refused before cancel-all; import or remove them, then resume",
      );
    }
    const imported = store
      .sellsWithoutSourceBuy(plan.fromSymbol)
      .filter((id) => exchangeOpen.some((o) => o.clientOrderId === id));
    if (imported.length > 0) throw new RotationStop(importedSellRefusal(imported));
    // This refusal covers only the snapshot above. Binance has no atomic
    // "verify ownership then cancel all" operation, so an order placed after
    // openOrders returns but before cancelOpenOrders is not checked here.
    // Do not describe this guard as total ownership proof.
  }

  if (!done("FLATTENED")) {
    const n = await deps.cancelAllOpen(plan.fromSymbol);
    persist(store, (state = "FLATTENED"), plan);
    out(`flattened ${plan.fromSymbol}: ${n} order(s) canceled`);
  }

  if (!done("RECONCILED")) {
    const report = await deps.reconcileOldSymbol(plan.fromSymbol);
    out(formatReconcileReport(report));
    if (!report.ok) {
      throw new Error(
        "reconcile found unrepairable mismatches — resolve manually, then rerun npm run rotate",
      );
    }
    const sells = report.missedFills.filter((m) => m.side === "SELL").map((m) => m.clientOrderId);
    const missedSells = recordMissedSellCycles(store, sells, now(), deps.environment);
    if (missedSells.recorded > 0)
      out(`recorded ${missedSells.recorded} cycle(s) from sell fills that landed while the bot was down`);
    if (missedSells.strandedQty > 0 && !keepsHeldCoin) {
      plan = { ...plan, disposeQty: addBaseQuantities(plan.disposeQty, missedSells.strandedQty) };
      out(
        `+${missedSells.strandedQty} base from a partially-filled sell canceled during flatten joins the disposal`,
      );
    }
    const missedBuys = report.missedFills.filter((m) => m.side === "BUY");
    if (missedBuys.length > 0 && !keepsHeldCoin) {
      const extra = missedBuys.reduce((s, m) => s + Number(m.executedQty), 0);
      plan = { ...plan, disposeQty: addBaseQuantities(plan.disposeQty, extra) };
      out(`buy fill(s) landed while the bot was down: +${extra} base joins the disposal`);
    }
    // A PENDING_PAIR is inventory the engine bought but never managed to place
    // a grid-level SELL for. Flatten only cancels EXCHANGE orders, so this
    // never clears on its own — left alone, a later engine session on the NEW
    // symbol would retry it there (correctness review, 2026-07-18: "manual
    // rotation can carry an old pending pair into the new symbol"). Fold it
    // into disposal, same as a missed buy fill, and clear the rows.
    const stranded = store.pendingPairs(plan.fromSymbol);
    if (keepsHeldCoin) {
      plan = { ...plan, disposeQty: "0" };
      out(`${stranded.length} unsold lot(s) kept for the new range`);
    } else if (stranded.length > 0) {
      const extra = stranded.reduce((s, p) => s + Number(p.qty), 0);
      let trackedDust = 0;
      plan = { ...plan, disposeQty: addBaseQuantities(plan.disposeQty, extra) };
      for (const p of stranded) {
        const dustQty = Number(p.dustQty);
        if (dustQty > 0) {
          const note = `rotation ${plan.createdAt} pending-pair dust ${p.sourceClientOrderId}`;
          if (!store.inventoryAdjustments(plan.fromSymbol).some((row) => row.note === note)) {
            const totalQty = Number(p.qty) + dustQty;
            store.recordInventoryAdjustment({
              symbol: plan.fromSymbol,
              kind: "DUST",
              qty: p.dustQty,
              costBasisQuote: totalQty > 0 ? (p.costBasisQuote * dustQty) / totalQty : 0,
              note,
              now: now(),
            });
          }
          trackedDust += dustQty;
        }
        store.removePendingPair(p.id);
      }
      out(
        `${stranded.length} pending pair(s): ${extra} sellable base folded into disposal` +
          (trackedDust > 0 ? `; ${trackedDust} base retained as tracked dust` : ""),
      );
    }
    persist(store, (state = "RECONCILED"), plan);
  }

  if (!done("DISPOSED")) {
    if (Number(plan.disposeQty) > 0) {
      if (!plan.disposeAuthorized) {
        throw new RotationStop(
          `inventory ${plan.disposeQty} base is held on ${plan.fromSymbol} and disposal was not authorized — ` +
            `rerun as npm run rotate -- --dispose (maker-only sell), or sell manually and rerun to resume`,
        );
      }
      try {
        await deps.disposeInventory(
          plan.fromSymbol,
          plan.disposeQty,
          `${plan.createdAt}:${plan.fromSymbol}:${plan.toSymbol}`,
        );
        out(`disposed ${plan.disposeQty} base maker-only on ${plan.fromSymbol}`);
      } catch (e) {
        if (e instanceof DisposalPartial) {
          // Persist the TRUE remainder — resuming must never resubmit the
          // original amount and oversell what's already gone (finding #4).
          plan = { ...plan, disposeQty: e.remainingQty };
          persist(store, state, plan);
          throw new RotationStop(
            `${e.message} — rerun npm run rotate to continue with the remainder (already authorized)`,
          );
        }
        throw e;
      }
    }
    persist(store, (state = "DISPOSED"), plan);
  }

  if (!done("RECONFIGURED")) {
    deps.writeConfigPatch({
      symbol: plan.toSymbol,
      lowerBound: plan.lowerBound,
      upperBound: plan.upperBound,
    });
    persist(store, (state = "RECONFIGURED"), plan);
    out(
      `config now points at ${plan.toSymbol} [${plan.lowerBound}, ${plan.upperBound}] — generation bumps at next start`,
    );
  }

  store.transaction(() => {
    if (plan.kind === "rerange") {
      // 13.3: a re-range has its own dwell clock and budget — it must never
      // consume the (more expensive) rotation dwell or R4 budget.
      store.setMeta("lastRerangeAt", String(now()));
      store.addEvent(
        "rerange",
        `[${plan.origin}] re-ranged ${plan.fromSymbol} -> [${plan.lowerBound}, ${plan.upperBound}] (scan ${new Date(plan.scanTs).toISOString()})`,
        now(),
      );
    } else {
      store.setMeta("lastRotationAt", String(now()));
      store.addEvent(
        "rotation",
        `[${plan.origin}] rotated ${plan.fromSymbol} -> ${plan.toSymbol} [${plan.lowerBound}, ${plan.upperBound}] (scan ${new Date(plan.scanTs).toISOString()})`,
        now(),
      );
    }
  });
  clearRotation(store);
  out(`${plan.kind === "rerange" ? "re-range" : "rotation"} complete — start the bot with npm start`);
}

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

interface ScanCandidate {
  symbol: string;
  score: number;
  range: DerivedRange;
}

/** Best eligible candidate (or --to override) from the latest persisted scan. */
export function planFromScan(
  rows: readonly {
    ts: number;
    symbol: string;
    role: string;
    eligible: boolean;
    score: number;
    inputs: string;
  }[],
  cfg: Pick<GridBotConfig, "symbol" | "scanIntervalHours">,
  nowMs: number,
  toOverride: string | null,
): ScanCandidate {
  if (rows.length === 0) throw new Error("no scan snapshot found — run npm run scan first");
  const ts = rows[0]!.ts;
  if (nowMs - ts > cfg.scanIntervalHours * 3_600_000) {
    throw new Error(`latest scan is ${((nowMs - ts) / 3_600_000).toFixed(1)}h old — run npm run scan again`);
  }
  const eligible = rows
    .filter((r) => r.role === "candidate" && r.eligible && r.symbol !== cfg.symbol)
    .map((r) => ({
      symbol: r.symbol,
      score: r.score,
      range: (JSON.parse(r.inputs) as { range: DerivedRange | null }).range,
    }))
    .filter((r): r is ScanCandidate => r.range !== null)
    .sort((a, b) => b.score - a.score);
  if (toOverride) {
    const hit = eligible.find((r) => r.symbol === toOverride);
    if (!hit) throw new Error(`${toOverride} is not an eligible candidate in the latest scan`);
    return hit;
  }
  if (eligible.length === 0) throw new Error("no eligible candidates in the latest scan");
  return eligible[0]!;
}

/** 13.3: the incumbent's freshly derived range from the latest persisted scan
 *  — the RERANGE target. Same freshness rule as planFromScan. */
export function rerangeFromScan(
  rows: readonly { ts: number; symbol: string; role: string; inputs: string }[],
  cfg: Pick<GridBotConfig, "symbol" | "scanIntervalHours">,
  nowMs: number,
): DerivedRange {
  if (rows.length === 0) throw new Error("no scan snapshot found — run npm run scan first");
  const ts = rows[0]!.ts;
  if (nowMs - ts > cfg.scanIntervalHours * 3_600_000) {
    throw new Error(`latest scan is ${((nowMs - ts) / 3_600_000).toFixed(1)}h old — run npm run scan again`);
  }
  const inc = rows.find((r) => r.role === "incumbent" && r.symbol === cfg.symbol);
  if (!inc) throw new Error(`latest scan has no incumbent row for ${cfg.symbol} — run npm run scan again`);
  const range = (JSON.parse(inc.inputs) as { range: DerivedRange | null }).range;
  if (range === null) {
    throw new Error(`the scan could not derive a valid range for ${cfg.symbol} — re-ranging has no target`);
  }
  return range;
}

/** Real-exchange RotateDeps, shared by the CLI and the Stage B scheduler.
 *  Stage B overrides heartbeatFresh with () => false: it stopped the engine
 *  itself, and the just-written heartbeat would otherwise refuse it. */
export function makeRotateDeps(opts: {
  rest: BinanceRest;
  store: GridStore;
  config: GridBotConfig;
  out: (line: string) => void;
  heartbeatFresh?: () => boolean;
}): RotateDeps {
  const { rest, store, out } = opts;
  return {
    store,
    environment: ledgerEnvironment(opts.config),
    heartbeatFresh:
      opts.heartbeatFresh ??
      (() => Date.now() - Number(store.getMeta("heartbeatTs") ?? "0") < HEARTBEAT_FRESH_MS),
    inventoryBeforeFlatten: () => ({
      openSellQty: inventoryQtyFromOpenSells(store.openOrders()),
      costQuote: new RiskMonitor(opts.config, store).unrealized(0).costQuote,
    }),
    maxRotateInventoryQuote: opts.config.maxRotateInventoryQuote,
    openOrdersForOwnership: async (symbol) =>
      (await rest.signed("GET", "/api/v3/openOrders", { symbol })) as ExchangeOrder[],
    cancelAllOpen: (symbol) => runFlatten({ rest, symbol, out }),
    reconcileOldSymbol: async (symbol) => {
      const feeConverter = new FeeConverter({ rest, quoteAsset: opts.config.quoteAsset });
      await feeConverter.refresh(["BNB"]);
      const info = (await rest.publicGet("/api/v3/exchangeInfo", { symbol })) as { symbols?: unknown[] };
      const filters = parseSymbolFilters(info.symbols?.[0]);
      const gridLevels = computeGridLevels(
        opts.config.lowerBound,
        opts.config.upperBound,
        opts.config.numGrids,
        filters,
      );
      return reconcile(
        store,
        {
          openOrders: async () =>
            (await rest.signed("GET", "/api/v3/openOrders", { symbol })) as ExchangeOrder[],
          queryOrder: async (clientOrderId) => {
            try {
              return (await rest.signed("GET", "/api/v3/order", {
                symbol,
                origClientOrderId: clientOrderId,
              })) as ExchangeOrder;
            } catch (e) {
              if (e instanceof BinanceApiError && e.binanceCode === -2013) return null;
              throw e;
            }
          },
          tradesForOrder: async (tradeSymbol, orderId) => {
            const rows = (await rest.signed("GET", "/api/v3/myTrades", {
              symbol: tradeSymbol,
              orderId,
            })) as {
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
              symbol: tradeSymbol,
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
          accountBaseQty: (baseAsset) => accountBaseQty(rest, baseAsset),
        },
        {
          quoteAsset: opts.config.quoteAsset,
          feeRates: feeConverter,
          filters,
          gridLevels,
          environment: ledgerEnvironment(opts.config),
        },
      );
    },
    disposeInventory: async (symbol, qty, planId) => {
      const info = (await rest.publicGet("/api/v3/exchangeInfo", { symbol })) as { symbols?: unknown[] };
      const filters = parseSymbolFilters(info.symbols?.[0]);
      const ops: DisposalOps = {
        bidPrice: async (s) =>
          Number(
            ((await rest.publicGet("/api/v3/ticker/bookTicker", { symbol: s })) as { bidPrice: string })
              .bidPrice,
          ),
        placeMakerSell: async (s, sellQty, price, clientOrderId) => {
          try {
            return (await rest.signed("POST", "/api/v3/order", {
              symbol: s,
              side: "SELL",
              type: "LIMIT_MAKER",
              quantity: sellQty,
              price,
              newClientOrderId: clientOrderId,
            })) as { orderId: number };
          } catch (e) {
            if (isWouldMatchError(e)) throw new WouldMatchDisposal();
            throw e;
          }
        },
        queryOrder: async (s, clientOrderId) => {
          try {
            return (await rest.signed("GET", "/api/v3/order", {
              symbol: s,
              origClientOrderId: clientOrderId,
            })) as { status: string; executedQty: string };
          } catch (e) {
            if (e instanceof BinanceApiError && e.binanceCode === -2013) return null; // exchange has no record — never guess
            throw e;
          }
        },
        cancelOrder: async (s, clientOrderId) => {
          try {
            await rest.signed("DELETE", "/api/v3/order", { symbol: s, origClientOrderId: clientOrderId });
          } catch (e) {
            if (!(e instanceof BinanceApiError && e.binanceCode === -2011)) throw e; // else: already gone — queryOrder settles the truth
          }
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      };
      await disposeInventoryCore(symbol, qty, filters, ops, out, { store, planId });
    },
    writeConfigPatch: (p) => {
      const path = "gridbot.config.json";
      const cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      cfg["symbol"] = p.symbol;
      cfg["lowerBound"] = p.lowerBound;
      cfg["upperBound"] = p.upperBound;
      writeFileAtomic(path, JSON.stringify(cfg, null, 2) + "\n");
    },
    out,
  };
}

/**
 * Shadow mode places no orders, so there is nothing for a rotation to move —
 * and flatten is cancel-all on whatever key is loaded. The engine's own manual
 * path (prepareManualRotation in index.ts) already refuses with this reason;
 * the CLI must agree, including when RESUMING a persisted plan. runFlatten
 * separately refuses under the paper pin, but a config with shadowMode: true
 * and no pin would otherwise reach real cancel-all. Checked before any key is
 * loaded and before any plan is read.
 */
export function rotateRefusalInShadow(config: Pick<GridBotConfig, "shadowMode">): string | null {
  if (!config.shadowMode) return null;
  return "rotate refused: shadow mode cannot rotate — shadow mode has no real orders, and cancel-all would reach whatever orders this key can see.";
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dispose = args.includes("--dispose");
  const rerange = args.includes("--rerange");
  const toIdx = args.indexOf("--to");
  const toOverride = toIdx >= 0 ? (args[toIdx + 1] ?? null) : null;
  if (rerange && toOverride)
    throw new Error("--rerange keeps the current symbol; it cannot be combined with --to");

  const config = loadConfigFile();
  const shadowRefusal = rotateRefusalInShadow(config);
  if (shadowRefusal !== null) {
    console.error(shadowRefusal);
    process.exitCode = 2;
    return;
  }
  const dbPath = ledgerDatabasePath(config);
  const lock = acquireDatabaseLock(dbPath);
  const creds = loadCredentials({ telegramEnabled: false });
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });
  const store = new GridStore(lock.databasePath);
  const logger = new FileLogger();
  const out = (line: string): void => {
    console.log(line);
    logger.line("rotate", line);
  };
  const deps = makeRotateDeps({ rest, store, config, out });

  try {
    const existing = readRotation(store);
    if (existing) {
      if (dispose) {
        persist(store, existing.state, { ...existing.plan, disposeAuthorized: true });
      }
      await executeRotation(deps);
      return;
    }

    if (deps.heartbeatFresh()) {
      out(
        "the bot is RUNNING (fresh heartbeat) — quit it (q) first; rotation never operates on a live engine.",
      );
      process.exitCode = 1;
      return;
    }

    const imported = store.sellsWithoutSourceBuy(config.symbol);
    if (imported.length > 0) {
      out(importedSellRefusal(imported));
      process.exitCode = 1;
      return;
    }
    const inventoryQty = inventoryQtyFromOpenSells(store.openOrders());
    const unrealized = new RiskMonitor(config, store).unrealized(0); // cost basis only; mark needs no price here
    if (unrealized.costQuote > config.maxRotateInventoryQuote && !dispose) {
      out(
        `held inventory costs ${unrealized.costQuote.toFixed(2)} quote (cap ${config.maxRotateInventoryQuote}) — ` +
          `wait for the resting sells to fill, or authorize maker-only disposal with npm run rotate -- --dispose`,
      );
      process.exitCode = 1;
      return;
    }

    // 13.3 manual re-range vs 11.7 full rotation: same machine, different target.
    let toSymbol: string;
    let range: DerivedRange;
    if (rerange) {
      range = rerangeFromScan(store.latestScanRows(), config, Date.now());
      toSymbol = config.symbol;
      out(
        `re-range plan: ${config.symbol} stays; range ${config.lowerBound}-${config.upperBound} -> ${range.lowerBound}-${range.upperBound}`,
      );
      out(
        `  step ${range.stepPctAtTop.toFixed(2)}% at top; held inventory: ${inventoryQty} base ${dispose ? "(disposal authorized, maker-only)" : "(kept, not sold)"}`,
      );
    } else {
      const target = planFromScan(store.latestScanRows(), config, Date.now(), toOverride);
      toSymbol = target.symbol;
      range = target.range;
      out(`rotation plan: ${config.symbol} -> ${target.symbol}`);
      out(
        `  new range ${range.lowerBound} - ${range.upperBound} (step ${range.stepPctAtTop.toFixed(2)}% at top)`,
      );
      out(
        `  candidate score ${target.score.toFixed(1)}; inventory to dispose: ${inventoryQty} base ${dispose ? "(authorized, maker-only)" : "(none expected)"}`,
      );
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (
      await rl.question(`type the target symbol (${toSymbol}) to confirm, anything else aborts: `)
    ).trim();
    rl.close();
    if (answer !== toSymbol) {
      out("aborted — nothing was changed");
      return;
    }

    await executeRotation(deps, {
      kind: rerange ? "rerange" : "rotate",
      origin: "manual",
      fromSymbol: config.symbol,
      toSymbol,
      lowerBound: range.lowerBound,
      upperBound: range.upperBound,
      disposeQty: canonicalBaseQuantity(inventoryQty),
      disposeAuthorized: dispose,
      scanTs: store.latestScanRows()[0]?.ts ?? Date.now(),
      createdAt: Date.now(),
    });
  } catch (e) {
    if (e instanceof RotationStop) {
      out(`rotation paused: ${e.message}`);
      process.exitCode = 1;
      return;
    }
    throw e;
  } finally {
    store.close();
    lock.release();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`rotate FAILED: ${(e as Error).message}`);
    console.error(
      "the rotation state is preserved — rerun npm run rotate to resume after resolving the cause.",
    );
    new FileLogger().line("fatal", `rotate FAILED: ${(e as Error).message}`);
    process.exit(1);
  });
}
