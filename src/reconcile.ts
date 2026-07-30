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
import { GridStore, isOpenStatus, type OrderRow, type OrderStatus } from "./state.js";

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

/** Injected exchange access — real REST adapter in production, fixtures in tests. */
export interface ExchangeView {
  openOrders(): Promise<ExchangeOrder[]>;
  /** Query one order by clientOrderId; null when the exchange has no record of it. */
  queryOrder(clientOrderId: string): Promise<ExchangeOrder | null>;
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
  unresolved: string[];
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

export async function reconcile(store: GridStore, exchange: ExchangeView): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    ok: false,
    adopted: [],
    synced: [],
    closedNeverPlaced: [],
    missedFills: [],
    ignoredForeign: [],
    unresolved: [],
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
      report.adopted.push(eo.clientOrderId);
    } else if (isOpenStatus(local.status)) {
      if (
        local.status !== eo.status ||
        local.executedQty !== eo.executedQty ||
        local.exchangeOrderId === null
      ) {
        store.applyExecution({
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
      store.applyExecution({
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
    store.applyExecution({
      clientOrderId: row.clientOrderId,
      status: finalStatus,
      executedQty: eo.executedQty,
      cummulativeQuoteQty: eo.cummulativeQuoteQty,
      exchangeOrderId: eo.orderId,
    });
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
  for (const u of r.unresolved) lines.push(`  UNRESOLVED: ${u}`);
  return lines.join("\n");
}
