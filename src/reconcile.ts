// Startup reconciliation (BUILD_SPEC.md Section 4): diff local DB against the
// exchange and repair mechanically — or refuse to trade.
//
// Rules:
// - Exchange open orders with no authorized ledger row are NEVER adopted: they are
//   recorded as evidence, the symbol is quarantined, and the report is not ok.
//   (`adopted` stays in the report shape for its consumers and is always empty;
//   `import` is the only path that takes a foreign order into the ledger.)
// - Local open rows the exchange shows differently -> sync (exchange is truth).
// - Local open rows the exchange has no record of: PENDING_NEW means the crash
//   happened before placement succeeded -> close as never-placed. Anything else
//   is unexplainable -> UNRESOLVED, and the caller MUST hard-halt.
// - Fills we missed while down are returned as missedFills so the engine can run
//   replace-on-fill retroactively. Never guess, never continue past a mismatch.

import {
  GridStore,
  isExchangeOrderStatus,
  isOpenStatus,
  type ActiveLedgerEnvironment,
  type FeeGapRow,
  type PendingPairInput,
  type CycleRow,
  type OrderRow,
  type OrderStatus,
} from "./state.js";
import type { FeeRateSource } from "./feeConverter.js";
import { checkAccountBaseBalance } from "./inventoryBalance.js";
import {
  addBaseQuantities,
  decimalsEqual,
  floorToStep,
  sellableBuyObligation,
  subtractBaseQuantities,
  type SymbolFilters,
} from "./exchangeFilters.js";

/** An order as the exchange reports it (REST openOrders / query order). */
export interface ExchangeOrder {
  clientOrderId: string;
  orderId: number;
  symbol: string;
  side: "BUY" | "SELL";
  price: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: string; // NEW | PARTIALLY_FILLED | FILLED | CANCELED | REJECTED | EXPIRED
}

export interface ExchangeTrade {
  symbol: string;
  orderId: number;
  tradeId: number;
  price: string;
  qty: string;
  quoteQty: string;
  commission: number;
  commissionAsset: string | null;
  time: number;
}

/** Injected exchange access — real REST adapter in production, fixtures in tests. */
export interface ExchangeView {
  openOrders(): Promise<ExchangeOrder[]>;
  /** Query one order by clientOrderId; null when the exchange has no record of it. */
  queryOrder(clientOrderId: string): Promise<ExchangeOrder | null>;
  /** All identified trades for one order (`GET /api/v3/myTrades`). */
  tradesForOrder(symbol: string, orderId: number): Promise<ExchangeTrade[]>;
  /** Free + locked base. Required before a vanished SELL obligation may be armed. */
  accountBaseQty?(baseAsset: string): Promise<string>;
}

export interface MissedFill {
  clientOrderId: string;
  side: "BUY" | "SELL";
  level: number;
  generation: number;
  executedQty: string;
  cummulativeQuoteQty: string;
  finalStatus: OrderStatus;
}

export interface ReconcileReport {
  /** false -> the caller must refuse STARTUP. It is not a quarantine trigger:
   *  see `reconcileDisagreements`. */
  ok: boolean;
  adopted: string[];
  synced: string[];
  closedNeverPlaced: string[];
  /** Orders that (partially) filled while we were down; engine pairs them retroactively. */
  missedFills: MissedFill[];
  /** Exchange orders absent from every authorized ledger. Always fatal. */
  unexplained: string[];
  /** Explicit raw figures that could not be converted/recovered; never a silent zero. */
  feeGaps: string[];
  /** Protective obligations restored after account-balance confirmation. */
  restoredObligations: string[];
  /** Durable refusal evidence when ledger ownership cannot be confirmed. */
  inventoryDiscrepancies: string[];
  /** True statements worth an operator's attention that are not failures. */
  notes: string[];
  unresolved: string[];
}

export interface ReconcileOptions {
  filters: SymbolFilters;
  /** Current grid prices; BUY obligations are validated at their clamped SELL level. */
  gridLevels: readonly string[];
  environment: ActiveLedgerEnvironment;
  quoteAsset?: string;
  feeRates?: FeeRateSource;
  /** Eventual-consistency retry schedule for myTrades after an executed order. */
  tradeBackfillRetryDelaysMs?: readonly number[];
  sleepFn?: (ms: number) => Promise<void>;
}

/** One definition, shared with the live executionReport path in engine.ts. */
const isKnownStatus = isExchangeOrderStatus;

function toRowStatus(s: OrderStatus): OrderStatus {
  return s;
}

export async function reconcile(
  store: GridStore,
  exchange: ExchangeView,
  opts: ReconcileOptions,
): Promise<ReconcileReport> {
  store.assertLedgerEnvironment(opts.environment);
  const report: ReconcileReport = {
    ok: false,
    adopted: [],
    synced: [],
    closedNeverPlaced: [],
    missedFills: [],
    unexplained: [],
    feeGaps: [],
    restoredObligations: [],
    inventoryDiscrepancies: [],
    notes: [],
    unresolved: [],
  };

  const quoteAsset = opts.quoteAsset ?? "USDT";
  const retryDelays = opts.tradeBackfillRetryDelaysMs ?? [100, 400];
  const sleep = opts.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const seenGapKeys = new Set<string>();
  const restResolvableGapKeys = new Set<string>();
  const noteGap = (gap: FeeGapRow): void => {
    if (seenGapKeys.has(gap.dedupeKey)) return;
    seenGapKeys.add(gap.dedupeKey);
    report.feeGaps.push(gap.message);
  };
  const persistGap = (input: Parameters<GridStore["recordFeeGap"]>[0]): FeeGapRow => {
    const gap = store.recordFeeGap(input);
    noteGap(gap);
    return gap;
  };
  type BackfillResult = {
    identified: boolean;
    resolutions: { dedupeKey: string; payload: string }[];
  };
  const backfillTrades = async (order: ExchangeOrder, clientOrderId: string): Promise<BackfillResult> => {
    const gapsBefore = store.openFeeGapsForOrder(clientOrderId);
    const totals = (trades: readonly ExchangeTrade[]): { qty: string; quoteQty: string } => ({
      qty: trades.reduce((sum, trade) => addBaseQuantities(sum, trade.qty), "0"),
      quoteQty: trades.reduce((sum, trade) => addBaseQuantities(sum, trade.quoteQty), "0"),
    });
    const complete = (trades: readonly ExchangeTrade[]): boolean => {
      const summed = totals(trades);
      return (
        decimalsEqual(summed.qty, order.executedQty) &&
        decimalsEqual(summed.quoteQty, order.cummulativeQuoteQty)
      );
    };
    let trades = await exchange.tradesForOrder(order.symbol, order.orderId);
    for (const delay of retryDelays) {
      if (complete(trades)) break;
      await sleep(delay);
      trades = await exchange.tradesForOrder(order.symbol, order.orderId);
    }
    if (!complete(trades)) {
      const summed = totals(trades);
      const visibility = trades.length === 0 ? "no identified trades" : `${trades.length} partial trade(s)`;
      const message =
        `${clientOrderId}: executed totals are ${order.executedQty} base / ${order.cummulativeQuoteQty} quote, ` +
        `but myTrades returned ${visibility} summing to ${summed.qty} base / ${summed.quoteQty} quote ` +
        "(trade/commission backfill incomplete)";
      persistGap({
        dedupeKey: `rest:${order.symbol}:${clientOrderId}:${order.orderId}:missing:${order.executedQty}:${order.cummulativeQuoteQty}`,
        symbol: order.symbol,
        clientOrderId,
        exchangeOrderId: order.orderId,
        tradeId: null,
        evidenceIdentity: `${order.orderId}:${order.executedQty}:${order.cummulativeQuoteQty}`,
        kind: "missing_trades",
        severity: "fatal",
        message,
        rawPayload: JSON.stringify(order),
      });
      return { identified: false, resolutions: [] };
    }
    const resolutions = new Map<string, string>();
    const baseAsset = order.symbol.endsWith(quoteAsset) ? order.symbol.slice(0, -quoteAsset.length) : "";
    for (const trade of trades) {
      let feeQuote = 0;
      let feeBase = 0;
      let feeUnvalued = false;
      if (trade.commissionAsset === quoteAsset) feeQuote = trade.commission;
      else if (trade.commissionAsset === baseAsset) {
        feeQuote = trade.commission * Number(trade.price);
        feeBase = trade.commission;
      } else if (trade.commissionAsset === null && trade.commission !== 0) {
        const message = `${clientOrderId}: trade ${trade.tradeId} has commission ${trade.commission} with no commission asset`;
        persistGap({
          dedupeKey: `rest:${trade.symbol}:${clientOrderId}:${order.orderId}:trade:${trade.tradeId}:unknown-asset`,
          symbol: trade.symbol,
          clientOrderId,
          exchangeOrderId: order.orderId,
          tradeId: trade.tradeId,
          evidenceIdentity: `${order.orderId}:${trade.tradeId}`,
          kind: "unknown_commission_asset",
          severity: "fatal",
          message,
          rawPayload: JSON.stringify(trade),
        });
      } else if (trade.commissionAsset !== null && trade.commission !== 0) {
        const rate = opts.feeRates?.rateFor(trade.commissionAsset);
        if (rate !== undefined) feeQuote = trade.commission * rate;
        else {
          feeUnvalued = true;
          const message = `${clientOrderId}: unconverted fee ${trade.commission} ${trade.commissionAsset} (trade ${trade.tradeId})`;
          persistGap({
            dedupeKey: `rest:${trade.symbol}:${clientOrderId}:${order.orderId}:trade:${trade.tradeId}:unvalued`,
            symbol: trade.symbol,
            clientOrderId,
            exchangeOrderId: order.orderId,
            tradeId: trade.tradeId,
            evidenceIdentity: `${order.orderId}:${trade.tradeId}`,
            kind: "third_asset_unvalued",
            severity: "unvalued",
            message,
            rawPayload: JSON.stringify(trade),
          });
        }
      }
      store.applyTrade({
        symbol: trade.symbol,
        tradeId: trade.tradeId,
        clientOrderId,
        feeAsset: trade.commissionAsset,
        feeRaw: trade.commission,
        feeQuote,
        feeBase,
        feeUnvalued,
        now: trade.time,
      });
      if (!feeUnvalued && trade.commissionAsset !== null) {
        for (const gap of gapsBefore) {
          if (
            gap.tradeId === trade.tradeId &&
            (gap.kind === "third_asset_unvalued" || gap.kind === "unknown_commission_asset")
          ) {
            resolutions.set(gap.dedupeKey, JSON.stringify({ feeQuote, feeBase }));
          }
        }
      }
    }
    for (const gap of gapsBefore) {
      if (gap.kind === "missing_trades" || gap.kind === "invalid_trade_id") {
        resolutions.set(gap.dedupeKey, JSON.stringify({ alreadyApplied: true }));
      }
    }
    return {
      identified: true,
      resolutions: [...resolutions].map(([dedupeKey, payload]) => ({ dedupeKey, payload })),
    };
  };

  const stagedConsequences: (() => void)[] = [];
  const stagedRepairs: (() => void)[] = [];
  const stagedClosedNeverPlaced: string[] = [];
  const stagedSynced: string[] = [];
  const stagedConsequenceSynced: string[] = [];
  const stagedMissedFills: MissedFill[] = [];
  const stagedDeferredIds = new Set<number>();
  const stagedRestoredObligations: string[] = [];
  const stagedInventoryDiscrepancies: string[] = [];
  let protectiveRepairRequired = false;
  let projectedAccountBaseDelta = 0;
  const resolveEvidenceOnly = (clientOrderId: string, result: BackfillResult): void => {
    if (!result.identified) return;
    if (store.deferredConsequences("PENDING").some((d) => d.clientOrderId === clientOrderId)) return;
    for (const resolution of result.resolutions) {
      store.resolveFeeGap(resolution.dedupeKey, resolution.payload);
    }
  };
  const buildBuyPending = (row: OrderRow, eo: ExchangeOrder): PendingPairInput => {
    const withFees = store.getOrder(row.clientOrderId)!;
    const pairLevel = Math.min(row.level + 1, opts.gridLevels.length - 1);
    const sellPrice = opts.gridLevels[pairLevel];
    if (sellPrice === undefined) throw new Error("reconciliation requires at least one grid level");
    const obligation = sellableBuyObligation(eo.executedQty, withFees.feeBase, sellPrice, opts.filters);
    return {
      sourceClientOrderId: row.clientOrderId,
      originClientOrderId: row.clientOrderId,
      symbol: row.symbol,
      side: "SELL",
      level: pairLevel,
      generation: row.generation,
      qty: obligation.placeable ? obligation.sellableQty : "0",
      dustQty: obligation.placeable
        ? obligation.remainderQty
        : addBaseQuantities(obligation.sellableQty, obligation.remainderQty),
      costBasisQuote: Number(eo.cummulativeQuoteQty) + withFees.feeQuote,
      createdAt: Date.now(),
    };
  };
  const buildSellRemainderPending = (
    row: OrderRow,
    eo: ExchangeOrder,
    unitCost?: number,
  ): PendingPairInput | undefined => {
    const remainder = subtractBaseQuantities(row.origQty, eo.executedQty);
    if (!(Number(remainder) > 0)) return undefined;
    const buy = row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined;
    const acquired = buy ? Math.max(0, Number(buy.executedQty) - buy.feeBase) : 0;
    const derivedUnitCost =
      buy && acquired > 0 ? (Number(buy.cummulativeQuoteQty) + buy.feeQuote) / acquired : Number(row.price);
    const sellableRemainder = floorToStep(remainder, opts.filters.stepSize);
    const stepDust = subtractBaseQuantities(remainder, sellableRemainder);
    const lotSizeValid =
      Number(sellableRemainder) >= Number(opts.filters.minQty) &&
      Number(sellableRemainder) <= Number(opts.filters.maxQty);
    return {
      sourceClientOrderId: row.clientOrderId,
      originClientOrderId: row.pairClientOrderId ?? row.clientOrderId,
      symbol: row.symbol,
      side: "SELL",
      level: row.level,
      generation: row.generation,
      qty: lotSizeValid ? sellableRemainder : "0",
      dustQty: lotSizeValid ? stepDust : remainder,
      costBasisQuote: (unitCost ?? derivedUnitCost) * Number(remainder),
      createdAt: Date.now(),
    };
  };
  const buildSellConsequence = (
    row: OrderRow,
    eo: ExchangeOrder,
  ): {
    cycle: Omit<CycleRow, "id">;
    pending?: PendingPairInput;
  } => {
    const withFees = store.getOrder(row.clientOrderId)!;
    const buy = row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined;
    const importedOrigin = store.getImportedSellOrigin(row.clientOrderId);
    const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
    const unitNotional = importedOrigin
      ? importedOrigin.costBasisQuote / Number(importedOrigin.originalQty)
      : hasBuy
        ? Number(buy.cummulativeQuoteQty) / Number(buy.executedQty)
        : Number(row.price);
    const unitFee = hasBuy ? buy.feeQuote / Number(buy.executedQty) : 0;
    const executedQty = Number(eo.executedQty);
    const buyQuote = unitNotional * executedQty;
    const fees = unitFee * executedQty + withFees.feeQuote;
    const sellQuote = Number(eo.cummulativeQuoteQty);
    const pending = buildSellRemainderPending(row, eo, unitNotional + unitFee);
    return {
      cycle: {
        symbol: row.symbol,
        environment: opts.environment,
        generation: row.generation,
        level: row.level,
        qty: eo.executedQty,
        buyClientOrderId:
          row.pairClientOrderId ?? (importedOrigin ? `manual:${importedOrigin.origin}` : "unknown"),
        sellClientOrderId: row.clientOrderId,
        buyQuote,
        sellQuote,
        feeQuote: fees,
        pnlQuote: sellQuote - buyQuote - fees,
        unvalued: withFees.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
        closedAt: Date.now(),
      },
      pending,
    };
  };

  const exchangeOpen = await exchange.openOrders();
  const exchangeOpenById = new Map(exchangeOpen.map((o) => [o.clientOrderId, o]));

  const statusRank: Record<OrderStatus, number> = {
    PENDING_NEW: 0,
    NEW: 1,
    PARTIALLY_FILLED: 2,
    FILLED: 3,
    CANCELED: 3,
    REJECTED: 3,
    EXPIRED: 3,
  };
  const gridScopeMismatch = (local: OrderRow, eo: ExchangeOrder): string[] => {
    const mismatches: string[] = [];
    if (local.symbol !== eo.symbol) mismatches.push(`symbol local=${local.symbol} exchange=${eo.symbol}`);
    if (local.side !== eo.side) mismatches.push(`side local=${local.side} exchange=${eo.side}`);
    if (!decimalsEqual(local.origQty, eo.origQty))
      mismatches.push(`origQty local=${local.origQty} exchange=${eo.origQty}`);
    if (!decimalsEqual(local.price, eo.price))
      mismatches.push(`price local=${local.price} exchange=${eo.price}`);
    if (local.exchangeOrderId !== null && local.exchangeOrderId !== eo.orderId) {
      mismatches.push(`orderId local=${local.exchangeOrderId} exchange=${eo.orderId}`);
    }
    if (Number(eo.executedQty) < Number(local.executedQty)) {
      mismatches.push(`executedQty regressed local=${local.executedQty} exchange=${eo.executedQty}`);
    }
    if (isKnownStatus(eo.status) && statusRank[eo.status] < statusRank[local.status]) {
      mismatches.push(`status regressed from terminal local=${local.status} exchange=${eo.status}`);
    }
    return mismatches;
  };
  const disposalScopeMismatch = (
    local: NonNullable<ReturnType<GridStore["getDisposal"]>>,
    eo: ExchangeOrder,
  ): string[] => {
    const mismatches: string[] = [];
    if (local.symbol !== eo.symbol) mismatches.push(`symbol local=${local.symbol} exchange=${eo.symbol}`);
    if (eo.side !== "SELL") mismatches.push(`side local=SELL exchange=${eo.side}`);
    if (!decimalsEqual(local.qty, eo.origQty))
      mismatches.push(`origQty local=${local.qty} exchange=${eo.origQty}`);
    if (!decimalsEqual(local.price, eo.price))
      mismatches.push(`price local=${local.price} exchange=${eo.price}`);
    if (local.exchangeOrderId !== null && local.exchangeOrderId !== eo.orderId) {
      mismatches.push(`orderId local=${local.exchangeOrderId} exchange=${eo.orderId}`);
    }
    if (Number(eo.executedQty) < Number(local.executedQty)) {
      mismatches.push(`executedQty regressed local=${local.executedQty} exchange=${eo.executedQty}`);
    }
    return mismatches;
  };

  // Pass 1: exchange -> authorized ledger. Client-id grammar is irrelevant.
  for (const eo of exchangeOpen) {
    if (!isKnownStatus(eo.status)) {
      report.unresolved.push(
        `${eo.clientOrderId}: exchange returned unknown status ${JSON.stringify(eo.status)}`,
      );
      continue;
    }
    const authorized = store.getAuthorizedOrder(eo.clientOrderId);
    if (!authorized) {
      const queried = await exchange.queryOrder(eo.clientOrderId);
      const resolved = queried ?? eo;
      // Snapshot membership is not resolution: point-query the order and its
      // trades even when it currently says NEW (a fill can race this read).
      const trades = await exchange.tradesForOrder(resolved.symbol, resolved.orderId);
      const evidenceKey = `reconcile:${resolved.symbol}:${resolved.orderId}:${resolved.status}:${resolved.executedQty}:${resolved.cummulativeQuoteQty}`;
      store.recordUnknownExecutionReport({
        dedupeKey: evidenceKey,
        symbol: resolved.symbol,
        clientOrderId: resolved.clientOrderId,
        exchangeOrderId: resolved.orderId,
        status: resolved.status,
        rawPayload: JSON.stringify({ snapshot: eo, queried, trades }),
      });
      store.activateQuarantine(
        resolved.symbol,
        `unexplained exchange order ${resolved.clientOrderId} (${resolved.status})`,
        evidenceKey,
      );
      report.unexplained.push(eo.clientOrderId);
      continue;
    }
    if (authorized.kind === "disposal") {
      const mismatches = disposalScopeMismatch(authorized.row, eo);
      if (mismatches.length > 0) {
        report.unresolved.push(`${eo.clientOrderId}: disposal scope mismatch: ${mismatches.join("; ")}`);
        continue;
      }
      const stateDrift =
        authorized.row.status !== eo.status ||
        !decimalsEqual(authorized.row.executedQty, eo.executedQty) ||
        !decimalsEqual(authorized.row.cummulativeQuoteQty, eo.cummulativeQuoteQty) ||
        authorized.row.exchangeOrderId === null;
      if (stateDrift) {
        projectedAccountBaseDelta -= Number(eo.executedQty) - Number(authorized.row.executedQty);
        stagedRepairs.push(() =>
          store.updateDisposal(
            eo.clientOrderId,
            eo.status,
            eo.executedQty,
            Date.now(),
            eo.orderId,
            eo.cummulativeQuoteQty,
          ),
        );
        stagedSynced.push(eo.clientOrderId);
      }
      continue;
    }
    const local = authorized.row;
    const mismatches = gridScopeMismatch(local, eo);
    if (mismatches.length > 0) {
      report.unresolved.push(`${eo.clientOrderId}: grid scope mismatch: ${mismatches.join("; ")}`);
      continue;
    }
    if (isOpenStatus(local.status)) {
      const stateDrift =
        local.status !== eo.status ||
        !decimalsEqual(local.executedQty, eo.executedQty) ||
        local.exchangeOrderId === null;
      const retriableGaps = store
        .openFeeGapsForOrder(eo.clientOrderId)
        .some(
          (gap) =>
            gap.kind === "missing_trades" ||
            gap.kind === "invalid_trade_id" ||
            gap.kind === "third_asset_unvalued" ||
            gap.kind === "unknown_commission_asset",
        );
      if (Number(eo.executedQty) > Number(local.executedQty) || retriableGaps) {
        resolveEvidenceOnly(eo.clientOrderId, await backfillTrades(eo, eo.clientOrderId));
      }
      if (stateDrift) {
        projectedAccountBaseDelta +=
          (local.side === "BUY" ? 1 : -1) * (Number(eo.executedQty) - Number(local.executedQty));
        const status = toRowStatus(eo.status);
        stagedRepairs.push(() => {
          store.applyOrderState({
            clientOrderId: eo.clientOrderId,
            status,
            executedQty: eo.executedQty,
            cummulativeQuoteQty: eo.cummulativeQuoteQty,
            exchangeOrderId: eo.orderId,
          });
        });
        stagedSynced.push(eo.clientOrderId);
      }
    } else {
      report.unresolved.push(
        `${eo.clientOrderId}: local status is terminal (${local.status}) but the exchange shows it OPEN (${eo.status})`,
      );
    }
  }

  // Pass 2: local open rows the exchange's open set doesn't contain.
  const localOpen: OrderRow[] = store.openOrders();
  for (const row of localOpen) {
    if (exchangeOpenById.has(row.clientOrderId)) continue;

    const eo = await exchange.queryOrder(row.clientOrderId);
    if (eo === null) {
      if (row.status === "PENDING_NEW") {
        // Write-ahead row whose REST call never succeeded: safe to close.
        stagedRepairs.push(() => {
          store.closeOrder(row.clientOrderId, "REJECTED");
        });
        stagedClosedNeverPlaced.push(row.clientOrderId);
      } else {
        report.unresolved.push(
          `${row.clientOrderId}: local ${row.status} but the exchange has no record of it`,
        );
      }
      continue;
    }

    if (!isKnownStatus(eo.status)) {
      report.unresolved.push(
        `${row.clientOrderId}: exchange returned unknown status ${JSON.stringify(eo.status)}`,
      );
      continue;
    }
    const mismatches = gridScopeMismatch(row, eo);
    if (mismatches.length > 0) {
      report.unresolved.push(`${row.clientOrderId}: grid scope mismatch: ${mismatches.join("; ")}`);
      continue;
    }

    if (isOpenStatus(eo.status)) {
      // Race between the openOrders snapshot and now: sync it.
      const retriableGaps = store
        .openFeeGapsForOrder(row.clientOrderId)
        .some(
          (gap) =>
            gap.kind === "missing_trades" ||
            gap.kind === "invalid_trade_id" ||
            gap.kind === "third_asset_unvalued" ||
            gap.kind === "unknown_commission_asset",
        );
      if (Number(eo.executedQty) > Number(row.executedQty) || retriableGaps) {
        resolveEvidenceOnly(row.clientOrderId, await backfillTrades(eo, row.clientOrderId));
      }
      const status = toRowStatus(eo.status);
      projectedAccountBaseDelta +=
        (row.side === "BUY" ? 1 : -1) * (Number(eo.executedQty) - Number(row.executedQty));
      stagedRepairs.push(() => {
        store.applyOrderState({
          clientOrderId: row.clientOrderId,
          status,
          executedQty: eo.executedQty,
          cummulativeQuoteQty: eo.cummulativeQuoteQty,
          exchangeOrderId: eo.orderId,
        });
      });
      stagedSynced.push(row.clientOrderId);
      continue;
    }

    // Terminal on the exchange while we thought it was open: apply the truth.
    const finalStatus = toRowStatus(eo.status);
    projectedAccountBaseDelta +=
      (row.side === "BUY" ? 1 : -1) * (Number(eo.executedQty) - Number(row.executedQty));
    const protectiveRemainder =
      row.side === "SELL" ? subtractBaseQuantities(row.origQty, eo.executedQty) : "0";
    if (row.side === "SELL" && Number(protectiveRemainder) > 0 && row.pairClientOrderId) {
      const sourceBuy = store.getOrder(row.pairClientOrderId);
      if (sourceBuy?.side === "BUY" && Number(sourceBuy.executedQty) > 0) {
        protectiveRepairRequired = true;
        const alreadyDurable = store
          .pendingPairs(row.symbol)
          .some((pending) => pending.sourceClientOrderId === row.clientOrderId);
        stagedRestoredObligations.push(
          `${row.clientOrderId}: ${protectiveRemainder} base for source BUY ${sourceBuy.clientOrderId} ` +
            (alreadyDurable ? "preserved through cancellation" : "restored after out-of-band cancellation"),
        );
      } else {
        stagedInventoryDiscrepancies.push(
          `${row.clientOrderId}: protective SELL disappeared with ${protectiveRemainder} base remaining, ` +
            `but source BUY ${row.pairClientOrderId} is missing or unfilled; refusing to invent an obligation`,
        );
      }
    } else if (row.side === "SELL" && Number(protectiveRemainder) > 0) {
      stagedInventoryDiscrepancies.push(
        `${row.clientOrderId}: protective SELL disappeared with ${protectiveRemainder} base remaining ` +
          "and no source BUY identity; refusing to invent an obligation",
      );
    }
    const existingDeferred = store
      .deferredConsequences("PENDING")
      .find((candidate) => candidate.clientOrderId === row.clientOrderId);
    let backfill: BackfillResult = { identified: false, resolutions: [] };
    const retriableGaps = store
      .openFeeGapsForOrder(row.clientOrderId)
      .some(
        (gap) =>
          gap.kind === "missing_trades" ||
          gap.kind === "invalid_trade_id" ||
          gap.kind === "third_asset_unvalued" ||
          gap.kind === "unknown_commission_asset",
      );
    if (Number(eo.executedQty) > Number(row.executedQty) || retriableGaps) {
      backfill = await backfillTrades(eo, row.clientOrderId);
      if (!existingDeferred) resolveEvidenceOnly(row.clientOrderId, backfill);
    }
    const finalState = {
      clientOrderId: row.clientOrderId,
      status: finalStatus,
      executedQty: eo.executedQty,
      cummulativeQuoteQty: eo.cummulativeQuoteQty,
      exchangeOrderId: eo.orderId,
    };
    const fatalGaps = store.openFeeGapsForOrder(row.clientOrderId).filter((g) => g.severity === "fatal");
    for (const gap of store.openFeeGapsForOrder(row.clientOrderId)) noteGap(gap);
    if ((fatalGaps.length > 0 || existingDeferred) && Number(eo.executedQty) > 0) {
      const withFees = store.getOrder(row.clientOrderId)!;
      const buy = row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined;
      const deferred =
        existingDeferred ??
        store.deferConsequence({
          dedupeKey: `terminal:${row.clientOrderId}:${eo.orderId}:${eo.status}:${eo.executedQty}:${eo.cummulativeQuoteQty}`,
          clientOrderId: row.clientOrderId,
          consequenceKind: row.side === "BUY" ? "BUY_PAIR" : "SELL_CYCLE",
          terminalState: JSON.stringify(finalState),
          executedQty: eo.executedQty,
          cummulativeQuoteQty: eo.cummulativeQuoteQty,
          buyClientOrderId: row.side === "BUY" ? row.clientOrderId : row.pairClientOrderId,
          buyCostSnapshot: JSON.stringify(buy ?? (row.side === "BUY" ? withFees : null)),
          gapKeys: fatalGaps.map((g) => g.dedupeKey),
          consequencePayload: JSON.stringify({
            order: row,
            orderWithKnownFees: withFees,
            buy,
            filters: opts.filters,
            gridLevels: opts.gridLevels,
            environment: opts.environment,
          }),
        });
      const requiredKeys = new Set(JSON.parse(deferred.gapKeys) as string[]);
      const resolutions = backfill.resolutions.filter((resolution) => requiredKeys.has(resolution.dedupeKey));
      const resolvableKeys = new Set(resolutions.map((resolution) => resolution.dedupeKey));
      const restResolvable = (JSON.parse(deferred.gapKeys) as string[]).every((key) => {
        const gap = store.feeGaps().find((candidate) => candidate.dedupeKey === key);
        return gap?.status === "RESOLVED" || resolvableKeys.has(key);
      });
      if (restResolvable) {
        for (const resolution of resolutions) restResolvableGapKeys.add(resolution.dedupeKey);
        stagedDeferredIds.add(deferred.id);
        if (row.side === "BUY") {
          const pending = buildBuyPending(row, eo);
          stagedConsequences.push(() => {
            store.resolveDeferredConsequence({ id: deferred.id, resolutions, state: finalState, pending });
          });
        } else {
          const { cycle, pending } = buildSellConsequence(row, eo);
          stagedConsequences.push(() => {
            store.resolveDeferredConsequence({
              id: deferred.id,
              resolutions,
              state: finalState,
              cycle,
              pending,
            });
          });
        }
        stagedConsequenceSynced.push(row.clientOrderId);
        if (Number(eo.executedQty) > 0)
          stagedMissedFills.push({
            clientOrderId: row.clientOrderId,
            side: row.side,
            level: row.level,
            generation: row.generation,
            executedQty: eo.executedQty,
            cummulativeQuoteQty: eo.cummulativeQuoteQty,
            finalStatus,
          });
      }
      continue;
    }
    if (row.side === "BUY" && Number(eo.executedQty) > 0) {
      const pending = buildBuyPending(row, eo);
      stagedConsequences.push(() => {
        store.applyOrderStateWithPendingPair(finalState, pending);
      });
    } else if (row.side === "SELL" && Number(eo.executedQty) > 0) {
      const { cycle, pending } = buildSellConsequence(row, eo);
      stagedConsequences.push(() => {
        store.applyTerminalSellConsequence(finalState, cycle, pending);
      });
    } else if (row.side === "SELL") {
      const pending = row.pairClientOrderId ? buildSellRemainderPending(row, eo) : undefined;
      stagedConsequences.push(() => {
        store.applyCanceledSellConsequence(finalState, pending);
      });
    } else {
      stagedConsequences.push(() => {
        store.applyOrderState(finalState);
      });
    }
    stagedConsequenceSynced.push(row.clientOrderId);
    if (Number(eo.executedQty) > 0) {
      // Spec Section 2: on CANCELED after partial fill, pair whatever actually filled.
      stagedMissedFills.push({
        clientOrderId: row.clientOrderId,
        side: row.side,
        level: row.level,
        generation: row.generation,
        executedQty: eo.executedQty,
        cummulativeQuoteQty: eo.cummulativeQuoteQty,
        finalStatus,
      });
    }
  }

  // Disposal rows are a distinct authorized ledger with rotation semantics.
  for (const row of store.openDisposals(opts.filters.symbol)) {
    if (exchangeOpenById.has(row.clientOrderId)) continue;
    const eo = await exchange.queryOrder(row.clientOrderId);
    if (eo === null) {
      if (row.status === "PENDING_NEW") {
        stagedRepairs.push(() => store.updateDisposal(row.clientOrderId, "REJECTED", "0"));
        stagedClosedNeverPlaced.push(row.clientOrderId);
      } else {
        report.unresolved.push(
          `${row.clientOrderId}: disposal ${row.status} but the exchange has no record of it`,
        );
      }
      continue;
    }
    if (!isKnownStatus(eo.status)) {
      report.unresolved.push(
        `${row.clientOrderId}: exchange returned unknown status ${JSON.stringify(eo.status)}`,
      );
      continue;
    }
    const mismatches = disposalScopeMismatch(row, eo);
    if (mismatches.length > 0) {
      report.unresolved.push(`${row.clientOrderId}: disposal scope mismatch: ${mismatches.join("; ")}`);
      continue;
    }
    projectedAccountBaseDelta -= Number(eo.executedQty) - Number(row.executedQty);
    stagedRepairs.push(() =>
      store.updateDisposal(
        row.clientOrderId,
        eo.status,
        eo.executedQty,
        Date.now(),
        eo.orderId,
        eo.cummulativeQuoteQty,
      ),
    );
    stagedSynced.push(row.clientOrderId);
  }

  for (const gap of store.feeGaps("OPEN")) noteGap(gap);
  const blockingFatalGap = store
    .feeGaps("OPEN")
    .some((gap) => gap.severity === "fatal" && !restResolvableGapKeys.has(gap.dedupeKey));
  const blockingDeferred = store
    .deferredConsequences("PENDING")
    .some((deferred) => !stagedDeferredIds.has(deferred.id));
  const recordInventoryDiscrepancy = (discrepancy: string): void => {
    report.inventoryDiscrepancies.push(discrepancy);
    store.addEvent("reconcile", `INVENTORY DISCREPANCY: ${discrepancy}`);
    store.activateQuarantine(
      opts.filters.symbol,
      `inventory discrepancy: ${discrepancy}`,
      `inventory:${opts.filters.symbol}:${discrepancy}`,
    );
  };
  for (const discrepancy of stagedInventoryDiscrepancies) recordInventoryDiscrepancy(discrepancy);
  if (protectiveRepairRequired) {
    if (!exchange.accountBaseQty) {
      const discrepancy =
        `${opts.filters.symbol}: protective SELL disappeared, but account base balance is unavailable; ` +
        "refusing to arm an unconfirmed SELL obligation";
      recordInventoryDiscrepancy(discrepancy);
    } else {
      const expected =
        store.ledgerInventory(opts.filters.symbol, opts.environment).accountBase + projectedAccountBaseDelta;
      const balance = checkAccountBaseBalance(
        await exchange.accountBaseQty(opts.filters.baseAsset),
        expected,
        opts.filters.stepSize,
      );
      if (!balance.sufficient) {
        // A SHORTFALL is the dangerous case: the base is gone, so an obligation
        // would arm a SELL that cannot fill from inventory we do not have.
        const discrepancy =
          `${opts.filters.symbol}: ledger expects ${balance.expected} ${opts.filters.baseAsset}, ` +
          `account holds only ${balance.actual}; refusing to arm ${stagedRestoredObligations.length} ` +
          "protective SELL obligation(s)";
        recordInventoryDiscrepancy(discrepancy);
      } else if (balance.surplus > balance.tolerance) {
        // A surplus is normal — the account may hold this asset for its own
        // reasons — so it must not block protecting base we do own. It is still
        // worth stating, because on a key that is supposed to run one bot it is
        // the only sign that something else moved this asset.
        report.notes.push(
          `${opts.filters.symbol}: account holds ${balance.surplus} ${opts.filters.baseAsset} more than ` +
            "this ledger accounts for; protective obligations armed for the ledger's own base only",
        );
      }
    }
  }
  report.ok =
    report.unexplained.length === 0 &&
    report.unresolved.length === 0 &&
    report.inventoryDiscrepancies.length === 0 &&
    !blockingFatalGap &&
    !blockingDeferred;
  // Exchange-state repairs are evidence, not strategy consequences. They may
  // commit on a failed report; cycles and inventory obligations may not.
  store.transaction(() => {
    for (const apply of stagedRepairs) apply();
  });
  report.synced.push(...stagedSynced);
  report.closedNeverPlaced.push(...stagedClosedNeverPlaced);
  if (report.ok) {
    store.transaction(() => {
      for (const apply of stagedConsequences) apply();
      for (const restored of stagedRestoredObligations) {
        store.addEvent("reconcile", `INVENTORY OBLIGATION: ${restored}; account balance confirmed`);
      }
    });
    report.restoredObligations.push(...stagedRestoredObligations);
    report.missedFills.push(...stagedMissedFills);
    report.synced.push(...stagedConsequenceSynced);
  }
  return report;
}

/**
 * The subset of a failed report that means the ledger and the exchange
 * genuinely disagree — the only thing a RUNNING engine may quarantine on.
 *
 * `report.ok` is deliberately stricter: it is also false whenever any open
 * fatal fee gap or any pending deferred consequence exists anywhere in the
 * ledger. Those are survivable by design — they pause BUYs and leave
 * protective SELLs resting — so an engine that quarantined on them would let
 * one unrelated deferred consequence turn a routine reconnect into a
 * cancel-all of every open BUY. Startup is the exception and still refuses on
 * `!ok`: declining to begin trading is not the same as tearing down a book
 * that is already standing.
 *
 * Both runtime callers go through here so the two cannot drift apart again.
 */
export function reconcileDisagreements(report: ReconcileReport): string[] {
  return [...report.unexplained, ...report.unresolved, ...report.inventoryDiscrepancies];
}

/** Human-readable summary for logs/alerts (full diff on halt). */
export function formatReconcileReport(r: ReconcileReport): string {
  const lines = [
    `reconcile ${r.ok ? "OK" : "FAILED — QUARANTINE/REFUSAL REQUIRED"}:`,
    `  synced: ${r.synced.length ? r.synced.join(", ") : "none"}`,
    `  closed never-placed: ${r.closedNeverPlaced.length ? r.closedNeverPlaced.join(", ") : "none"}`,
    `  missed fills: ${r.missedFills.length ? r.missedFills.map((m) => `${m.clientOrderId} (${m.executedQty})`).join(", ") : "none"}`,
    `  restored obligations: ${r.restoredObligations.length ? r.restoredObligations.join(", ") : "none"}`,
    `  unexplained: ${r.unexplained.length ? r.unexplained.join(", ") : "none"}`,
  ];
  for (const d of r.inventoryDiscrepancies) lines.push(`  INVENTORY DISCREPANCY: ${d}`);
  for (const note of r.notes) lines.push(`  NOTE: ${note}`);
  for (const gap of r.feeGaps) lines.push(`  FEE GAP: ${gap}`);
  for (const u of r.unresolved) lines.push(`  UNRESOLVED: ${u}`);
  return lines.join("\n");
}
