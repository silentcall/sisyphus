// Startup reconciliation (BUILD_SPEC.md Section 4): diff local DB against the
// exchange and repair mechanically — or refuse to trade.
//
// Rules:
// - Exchange open orders matching our clientOrderId scheme but unknown locally -> ADOPT.
// - Local open rows the exchange shows differently -> sync (exchange is truth).
// - Local open rows the exchange has no record of: PENDING_NEW means the crash
//   happened before placement succeeded -> close as never-placed. Anything else
//   is unexplainable -> UNRESOLVED, and the caller MUST hard-halt.
// - Fills we missed while down are returned as missedFills so the engine can run
//   replace-on-fill retroactively. Never guess, never continue past a mismatch.

import { parseClientOrderId } from "./grid.js";
import {
  GridStore,
  isOpenStatus,
  type LedgerEnvironment,
  type FeeGapRow,
  type PendingPairInput,
  type CycleRow,
  type OrderRow,
  type OrderStatus,
} from "./state.js";
import type { FeeRateSource } from "./feeConverter.js";
import {
  addBaseQuantities,
  floorToStep,
  sellableBuyObligation,
  subtractBaseQuantities,
  validateOrder,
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
  /** false -> caller must hard-halt with this report in the alert. */
  ok: boolean;
  adopted: string[];
  synced: string[];
  closedNeverPlaced: string[];
  /** Orders that (partially) filled while we were down; engine pairs them retroactively. */
  missedFills: MissedFill[];
  ignoredForeign: string[];
  /** Explicit raw figures that could not be converted/recovered; never a silent zero. */
  feeGaps: string[];
  unresolved: string[];
}

export interface ReconcileOptions {
  filters: SymbolFilters;
  environment: LedgerEnvironment;
  quoteAsset?: string;
  feeRates?: FeeRateSource;
  /** Eventual-consistency retry schedule for myTrades after an executed order. */
  tradeBackfillRetryDelaysMs?: readonly number[];
  sleepFn?: (ms: number) => Promise<void>;
}

function isKnownStatus(s: string): s is OrderStatus {
  return (
    s === "NEW" ||
    s === "PARTIALLY_FILLED" ||
    s === "FILLED" ||
    s === "CANCELED" ||
    s === "REJECTED" ||
    s === "EXPIRED"
  );
}

function toRowStatus(s: OrderStatus): OrderStatus {
  return s;
}

export async function reconcile(
  store: GridStore,
  exchange: ExchangeView,
  opts: ReconcileOptions,
): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    ok: false,
    adopted: [],
    synced: [],
    closedNeverPlaced: [],
    missedFills: [],
    ignoredForeign: [],
    feeGaps: [],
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
    let trades = await exchange.tradesForOrder(order.symbol, order.orderId);
    for (const delay of retryDelays) {
      if (trades.length > 0) break;
      await sleep(delay);
      trades = await exchange.tradesForOrder(order.symbol, order.orderId);
    }
    if (trades.length === 0) {
      const message = `${clientOrderId}: executed quantity increased to ${order.executedQty}, but myTrades returned no identified trades (fee amount unknown)`;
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
          if (gap.tradeId === trade.tradeId && gap.kind === "third_asset_unvalued") {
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
  const stagedSynced: string[] = [];
  const stagedMissedFills: MissedFill[] = [];
  const stagedDeferredIds = new Set<number>();
  const resolveEvidenceOnly = (clientOrderId: string, result: BackfillResult): void => {
    if (!result.identified) return;
    if (store.deferredConsequences("PENDING").some((d) => d.clientOrderId === clientOrderId)) return;
    for (const resolution of result.resolutions) {
      store.resolveFeeGap(resolution.dedupeKey, resolution.payload);
    }
  };
  const buildBuyPending = (row: OrderRow, eo: ExchangeOrder): PendingPairInput => {
    const withFees = store.getOrder(row.clientOrderId)!;
    const obligation = sellableBuyObligation(eo.executedQty, withFees.feeBase, eo.price, opts.filters);
    return {
      sourceClientOrderId: row.clientOrderId,
      originClientOrderId: row.clientOrderId,
      symbol: row.symbol,
      side: "SELL",
      level: row.level + 1,
      generation: row.generation,
      qty: obligation.placeable ? obligation.sellableQty : "0",
      dustQty: obligation.placeable
        ? obligation.remainderQty
        : addBaseQuantities(obligation.sellableQty, obligation.remainderQty),
      costBasisQuote: Number(eo.cummulativeQuoteQty) + withFees.feeQuote,
      createdAt: Date.now(),
    };
  };
  const buildSellConsequence = (row: OrderRow, eo: ExchangeOrder): {
    cycle: Omit<CycleRow, "id">;
    pending?: PendingPairInput;
  } => {
    const withFees = store.getOrder(row.clientOrderId)!;
    const buy = row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined;
    const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
    const unitNotional = hasBuy
      ? Number(buy.cummulativeQuoteQty) / Number(buy.executedQty)
      : Number(row.price);
    const unitFee = hasBuy ? buy.feeQuote / Number(buy.executedQty) : 0;
    const executedQty = Number(eo.executedQty);
    const buyQuote = unitNotional * executedQty;
    const fees = unitFee * executedQty + withFees.feeQuote;
    const sellQuote = Number(eo.cummulativeQuoteQty);
    const remainder = subtractBaseQuantities(row.origQty, eo.executedQty);
    const sellableRemainder = floorToStep(remainder, opts.filters.stepSize);
    const stepDust = subtractBaseQuantities(remainder, sellableRemainder);
    const violations = Number(sellableRemainder) > 0
      ? validateOrder(opts.filters, row.price, sellableRemainder)
      : [];
    return {
      cycle: {
        symbol: row.symbol,
        environment: opts.environment,
        generation: row.generation,
        level: row.level,
        qty: eo.executedQty,
        buyClientOrderId: row.pairClientOrderId ?? "unknown",
        sellClientOrderId: row.clientOrderId,
        buyQuote,
        sellQuote,
        feeQuote: fees,
        pnlQuote: sellQuote - buyQuote - fees,
        unvalued: withFees.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
        closedAt: Date.now(),
      },
      pending: Number(remainder) > 0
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
            createdAt: Date.now(),
          }
        : undefined,
    };
  };

  const exchangeOpen = await exchange.openOrders();
  const exchangeOpenById = new Map(exchangeOpen.map((o) => [o.clientOrderId, o]));

  // Pass 1: exchange -> local. Adopt ours, ignore foreign, sync differences.
  for (const eo of exchangeOpen) {
    const parsed = parseClientOrderId(eo.clientOrderId);
    if (!parsed) {
      report.ignoredForeign.push(eo.clientOrderId);
      continue;
    }
    if (!isKnownStatus(eo.status)) {
      report.unresolved.push(
        `${eo.clientOrderId}: exchange returned unknown status ${JSON.stringify(eo.status)}`,
      );
      continue;
    }
    const local = store.getOrder(eo.clientOrderId);
    if (!local) {
      store.adoptOrder({
        clientOrderId: eo.clientOrderId,
        exchangeOrderId: eo.orderId,
        symbol: eo.symbol,
        side: parsed.side,
        generation: parsed.generation,
        level: parsed.level,
        price: eo.price,
        origQty: eo.origQty,
        executedQty: eo.executedQty,
        cummulativeQuoteQty: eo.cummulativeQuoteQty,
        status: toRowStatus(eo.status),
        pairClientOrderId: null,
      });
      if (Number(eo.executedQty) > 0) {
        resolveEvidenceOnly(eo.clientOrderId, await backfillTrades(eo, eo.clientOrderId));
      }
      report.adopted.push(eo.clientOrderId);
    } else if (isOpenStatus(local.status)) {
      const stateDrift =
        local.status !== eo.status ||
        local.executedQty !== eo.executedQty ||
        local.exchangeOrderId === null;
      const retriableGaps = store.openFeeGapsForOrder(eo.clientOrderId)
        .some((gap) => gap.kind === "missing_trades" || gap.kind === "invalid_trade_id" || gap.kind === "third_asset_unvalued");
      if (Number(eo.executedQty) > Number(local.executedQty) || retriableGaps) {
        resolveEvidenceOnly(eo.clientOrderId, await backfillTrades(eo, eo.clientOrderId));
      }
      if (stateDrift) {
        store.applyOrderState({
          clientOrderId: eo.clientOrderId,
          status: toRowStatus(eo.status),
          executedQty: eo.executedQty,
          cummulativeQuoteQty: eo.cummulativeQuoteQty,
          exchangeOrderId: eo.orderId,
        });
        report.synced.push(eo.clientOrderId);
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
        store.closeOrder(row.clientOrderId, "REJECTED");
        report.closedNeverPlaced.push(row.clientOrderId);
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

    if (isOpenStatus(eo.status)) {
      // Race between the openOrders snapshot and now: sync it.
      const retriableGaps = store.openFeeGapsForOrder(row.clientOrderId)
        .some((gap) => gap.kind === "missing_trades" || gap.kind === "invalid_trade_id" || gap.kind === "third_asset_unvalued");
      if (Number(eo.executedQty) > Number(row.executedQty) || retriableGaps) {
        resolveEvidenceOnly(row.clientOrderId, await backfillTrades(eo, row.clientOrderId));
      }
      store.applyOrderState({
        clientOrderId: row.clientOrderId,
        status: toRowStatus(eo.status),
        executedQty: eo.executedQty,
        cummulativeQuoteQty: eo.cummulativeQuoteQty,
        exchangeOrderId: eo.orderId,
      });
      report.synced.push(row.clientOrderId);
      continue;
    }

    // Terminal on the exchange while we thought it was open: apply the truth.
    const finalStatus = toRowStatus(eo.status);
    const existingDeferred = store.deferredConsequences("PENDING")
      .find((candidate) => candidate.clientOrderId === row.clientOrderId);
    let backfill: BackfillResult = { identified: false, resolutions: [] };
    const retriableGaps = store.openFeeGapsForOrder(row.clientOrderId)
      .some((gap) => gap.kind === "missing_trades" || gap.kind === "invalid_trade_id" || gap.kind === "third_asset_unvalued");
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
      const deferred = existingDeferred ?? store.deferConsequence({
        dedupeKey: `terminal:${row.clientOrderId}:${eo.orderId}:${eo.status}:${eo.executedQty}:${eo.cummulativeQuoteQty}`,
        clientOrderId: row.clientOrderId,
        consequenceKind: row.side === "BUY" ? "BUY_PAIR" : "SELL_CYCLE",
        terminalState: JSON.stringify(finalState),
        executedQty: eo.executedQty,
        cummulativeQuoteQty: eo.cummulativeQuoteQty,
        buyClientOrderId: row.side === "BUY" ? row.clientOrderId : row.pairClientOrderId,
        buyCostSnapshot: JSON.stringify(buy ?? (row.side === "BUY" ? withFees : null)),
        gapKeys: fatalGaps.map((g) => g.dedupeKey),
        consequencePayload: JSON.stringify({ order: row, orderWithKnownFees: withFees, buy, filters: opts.filters, environment: opts.environment }),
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
            store.resolveDeferredConsequence({ id: deferred.id, resolutions, state: finalState, cycle, pending });
          });
        }
        stagedSynced.push(row.clientOrderId);
        if (Number(eo.executedQty) > 0) stagedMissedFills.push({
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
      stagedConsequences.push(() => { store.applyOrderStateWithPendingPair(finalState, pending); });
    } else if (row.side === "SELL" && Number(eo.executedQty) > 0) {
      const { cycle, pending } = buildSellConsequence(row, eo);
      stagedConsequences.push(() => { store.applyTerminalSellConsequence(finalState, cycle, pending); });
    } else {
      stagedConsequences.push(() => { store.applyOrderState(finalState); });
    }
    stagedSynced.push(row.clientOrderId);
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

  for (const gap of store.feeGaps("OPEN")) noteGap(gap);
  const blockingFatalGap = store.feeGaps("OPEN").some(
    (gap) => gap.severity === "fatal" && !restResolvableGapKeys.has(gap.dedupeKey),
  );
  const blockingDeferred = store.deferredConsequences("PENDING")
    .some((deferred) => !stagedDeferredIds.has(deferred.id));
  report.ok = report.unresolved.length === 0 && !blockingFatalGap && !blockingDeferred;
  if (report.ok) {
    store.transaction(() => { for (const apply of stagedConsequences) apply(); });
    report.synced.push(...stagedSynced);
    report.missedFills.push(...stagedMissedFills);
  }
  return report;
}

/** Human-readable summary for logs/alerts (full diff on halt). */
export function formatReconcileReport(r: ReconcileReport): string {
  const lines = [
    `reconcile ${r.ok ? "OK" : "FAILED — HARD HALT REQUIRED"}:`,
    `  adopted: ${r.adopted.length ? r.adopted.join(", ") : "none"}`,
    `  synced: ${r.synced.length ? r.synced.join(", ") : "none"}`,
    `  closed never-placed: ${r.closedNeverPlaced.length ? r.closedNeverPlaced.join(", ") : "none"}`,
    `  missed fills: ${r.missedFills.length ? r.missedFills.map((m) => `${m.clientOrderId} (${m.executedQty})`).join(", ") : "none"}`,
    `  foreign ignored: ${r.ignoredForeign.length}`,
  ];
  for (const gap of r.feeGaps) lines.push(`  FEE GAP: ${gap}`);
  for (const u of r.unresolved) lines.push(`  UNRESOLVED: ${u}`);
  return lines.join("\n");
}
