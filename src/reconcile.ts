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
  const backfillTrades = async (order: ExchangeOrder, clientOrderId: string): Promise<void> => {
    const trades = await exchange.tradesForOrder(order.symbol, order.orderId);
    if (trades.length === 0) {
      report.feeGaps.push(
        `${clientOrderId}: executed quantity increased to ${order.executedQty}, but myTrades returned no identified trades (fee amount unknown)`,
      );
      return;
    }
    const baseAsset = order.symbol.endsWith(quoteAsset) ? order.symbol.slice(0, -quoteAsset.length) : "";
    for (const trade of trades) {
      let feeQuote = 0;
      let feeBase = 0;
      if (trade.commissionAsset === quoteAsset) feeQuote = trade.commission;
      else if (trade.commissionAsset === baseAsset) {
        feeQuote = trade.commission * Number(trade.price);
        feeBase = trade.commission;
      } else if (trade.commissionAsset !== null && trade.commission !== 0) {
        const rate = opts.feeRates?.rateFor(trade.commissionAsset);
        if (rate !== undefined) feeQuote = trade.commission * rate;
        else {
          report.feeGaps.push(
            `${clientOrderId}: unconverted fee ${trade.commission} ${trade.commissionAsset} (trade ${trade.tradeId})`,
          );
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
        now: trade.time,
      });
    }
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
      if (Number(eo.executedQty) > 0) await backfillTrades(eo, eo.clientOrderId);
      report.adopted.push(eo.clientOrderId);
    } else if (isOpenStatus(local.status)) {
      if (
        local.status !== eo.status ||
        local.executedQty !== eo.executedQty ||
        local.exchangeOrderId === null
      ) {
        if (Number(eo.executedQty) > Number(local.executedQty)) {
          await backfillTrades(eo, eo.clientOrderId);
        }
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
      if (Number(eo.executedQty) > Number(row.executedQty)) {
        await backfillTrades(eo, row.clientOrderId);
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
    if (Number(eo.executedQty) > Number(row.executedQty)) {
      await backfillTrades(eo, row.clientOrderId);
    }
    const finalState = {
      clientOrderId: row.clientOrderId,
      status: finalStatus,
      executedQty: eo.executedQty,
      cummulativeQuoteQty: eo.cummulativeQuoteQty,
      exchangeOrderId: eo.orderId,
    };
    if (row.side === "BUY" && Number(eo.executedQty) > 0) {
      const withFees = store.getOrder(row.clientOrderId)!;
      const obligation = sellableBuyObligation(eo.executedQty, withFees.feeBase, eo.price, opts.filters);
      store.applyOrderStateWithPendingPair(finalState, {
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
      });
    } else if (row.side === "SELL" && Number(eo.executedQty) > 0) {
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
      store.applyTerminalSellConsequence(
        finalState,
        {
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
          closedAt: Date.now(),
        },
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
              createdAt: Date.now(),
            }
          : undefined,
      );
    } else {
      store.applyOrderState(finalState);
    }
    report.synced.push(row.clientOrderId);
    if (Number(eo.executedQty) > 0) {
      // Spec Section 2: on CANCELED after partial fill, pair whatever actually filled.
      report.missedFills.push({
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

  report.ok = report.unresolved.length === 0;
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
