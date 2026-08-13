// Layer-2 hard halts (BUILD_SPEC.md Section 3): deterministic, engine-stopping
// conditions. This module only DETECTS — the engine latches the halt, cancels
// all orders, and alerts. Staleness / HTTP 418 / WS retry-budget halts are
// event-driven and reach the engine directly from their sources.

import type { Candle } from "./regime.js";
import { ledgerEnvironment, type GridStore } from "./state.js";

export interface RiskConfig {
  symbol: string;
  lowerBound: number;
  upperBound: number;
  maxDailyLossQuote: number;
  maxUnrealizedLossQuote: number;
  pauseBuysOnRangeExit: boolean;
  useTestnet: boolean;
  shadowMode: boolean;
}

export interface RiskVerdict {
  /** Non-empty -> hard halt (cancel-all + stop + alert; manual restart). */
  halts: string[];
  /** Non-empty -> stop placing NEW BUY orders, sells continue. */
  pauseBuys: string[];
}

export interface UnrealizedSnapshot {
  /** Mark-to-market PnL (quote) on bot-held inventory awaiting its paired sell. */
  pnlQuote: number;
  /** Base quantity the bot bought and still holds (open SELL orders). */
  inventoryBase: number;
  /** Cost basis of that inventory in quote, from actual buy fills + fees. */
  costQuote: number;
  /** Open sells whose cost basis had to be approximated (adopted orders). */
  approximated: number;
}

export function utcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export class RiskMonitor {
  readonly #cfg: RiskConfig;
  readonly #store: GridStore;

  constructor(cfg: RiskConfig, store: GridStore) {
    this.#cfg = cfg;
    this.#store = store;
  }

  /** Realized PnL since UTC midnight (actual fees, from cycles). */
  dailyRealizedPnl(nowMs: number): number {
    return this.#store.realizedSince(utcMidnight(nowMs), {
      environment: ledgerEnvironment(this.#cfg),
      includeUnknownEnvironment: true,
    }).pnlQuote;
  }

  /**
   * Inventory = every open SELL order's remaining quantity: base the bot bought
   * and hasn't sold back yet. Cost basis comes from the paired BUY's actual
   * cummulativeQuoteQty + fees; adopted sells without a known pair fall back to
   * the sell's own limit price (a conservative under-estimate of the loss,
   * counted in `approximated`).
   */
  unrealized(currentPrice: number): UnrealizedSnapshot {
    let inventoryBase = 0;
    let costQuote = 0;
    let approximated = 0;
    const pendingSources = new Set(
      this.#store.pendingPairs(this.#cfg.symbol).map((pending) => pending.sourceClientOrderId),
    );
    for (const row of this.#store.openOrders()) {
      if (row.side === "BUY") {
        if (Number(row.executedQty) > 0 && !pendingSources.has(row.clientOrderId)) {
          inventoryBase += Number(row.executedQty) - row.feeBase;
          costQuote += Number(row.cummulativeQuoteQty) + row.feeQuote;
        }
        continue;
      }
      const remainingQty = Number(row.origQty) - Number(row.executedQty);
      if (!(remainingQty > 0)) continue;
      inventoryBase += remainingQty;

      const buy = row.pairClientOrderId ? this.#store.getOrder(row.pairClientOrderId) : undefined;
      if (buy && Number(buy.executedQty) > 0) {
        const unitCost = (Number(buy.cummulativeQuoteQty) + buy.feeQuote) / Number(buy.executedQty);
        costQuote += unitCost * remainingQty;
      } else {
        costQuote += Number(row.price) * remainingQty;
        approximated++;
      }
    }
    // A BUY that filled but couldn't place its paired SELL yet is held as a
    // PENDING_PAIR row, not an open order — it is real inventory (bought,
    // unsold) and must count here or the unrealized-loss halt can never fire
    // on it (correctness review, 2026-07-18).
    for (const p of this.#store.pendingPairs(this.#cfg.symbol)) {
      if (p.side !== "SELL") continue;
      const replacement = p.replacementClientOrderId
        ? this.#store.getOrder(p.replacementClientOrderId)
        : undefined;
      const qtyStillObligated = replacement?.status === "NEW" || replacement?.status === "PARTIALLY_FILLED"
        ? 0
        : Number(p.qty);
      inventoryBase += qtyStillObligated + Number(p.dustQty);
      const totalQty = Number(p.qty) + Number(p.dustQty);
      const representedHere = qtyStillObligated + Number(p.dustQty);
      costQuote += totalQty > 0 ? p.costBasisQuote * representedHere / totalQty : 0;
    }
    return {
      pnlQuote: inventoryBase * currentPrice - costQuote,
      inventoryBase,
      costQuote,
      approximated,
    };
  }

  /** Evaluate the deterministic Layer-2 rules. Call on every candle close. */
  evaluate(input: { nowMs: number; currentPrice: number; lastClosedCandle?: Candle | null }): RiskVerdict {
    const verdict: RiskVerdict = { halts: [], pauseBuys: [] };
    const cfg = this.#cfg;

    const daily = this.dailyRealizedPnl(input.nowMs);
    if (daily <= -cfg.maxDailyLossQuote) {
      verdict.halts.push(
        `daily realized loss ${daily.toFixed(2)} breaches maxDailyLossQuote ${cfg.maxDailyLossQuote}`,
      );
    } else if (this.#store.hasFeeIntegrityIssues()) {
      // Known losses may already prove a breach, but an incomplete fee figure
      // can never prove safety below the threshold.
      verdict.pauseBuys.push("fee integrity: realized loss is incomplete while a fee gap is open");
    }

    const u = this.unrealized(input.currentPrice);
    if (u.pnlQuote <= -cfg.maxUnrealizedLossQuote) {
      verdict.halts.push(
        `unrealized loss ${u.pnlQuote.toFixed(2)} on ${u.inventoryBase.toFixed(8)} base inventory ` +
          `breaches maxUnrealizedLossQuote ${cfg.maxUnrealizedLossQuote}`,
      );
    }

    const close = input.lastClosedCandle?.close;
    if (close !== undefined && (close < cfg.lowerBound || close > cfg.upperBound)) {
      const msg = `price closed at ${close}, outside grid range [${cfg.lowerBound}, ${cfg.upperBound}]`;
      if (cfg.pauseBuysOnRangeExit) verdict.pauseBuys.push(msg);
      else verdict.halts.push(msg);
    }

    return verdict;
  }
}
