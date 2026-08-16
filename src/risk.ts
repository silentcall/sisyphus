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
  /** Base quantity the ledger proves the bot bought and has not sold. */
  inventoryBase: number;
  /** Held base not covered by a resting SELL or pending SELL obligation. */
  unrepresentedBase: number;
  /** Held base covered by a resting SELL or pending SELL obligation. */
  representedBase: number;
  /** Cost basis of that inventory in quote, from actual buy fills + fees. */
  costQuote: number;
  /** Ledger reductions whose source lot had to be approximated. */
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
    store.assertLedgerEnvironment(ledgerEnvironment(cfg));
  }

  /**
   * Realized PnL since UTC midnight, as the LOSS BRAKE must see it.
   *
   * Unvalued cycles are counted here even though reporting excludes them. A
   * commission paid in an asset with no cached rate marks the cycle unvalued;
   * its recorded pnlQuote then understates the loss, because the missing fee
   * can only make it worse. Excluding those cycles let a whole session of real
   * losses read as 0.00 and the hard halt never fire — pausing buys on fee
   * integrity does not stop resting SELLs from completing into the loss.
   */
  dailyRealizedPnl(nowMs: number): number {
    return this.#store.realizedSince(utcMidnight(nowMs), {
      environment: ledgerEnvironment(this.#cfg),
      includeUnknownEnvironment: true,
      includeUnvalued: true,
    }).pnlQuote;
  }

  /** Ownership is derived from fills; open orders are protection, not proof of ownership. */
  unrealized(currentPrice: number): UnrealizedSnapshot {
    const ledger = this.#store.ledgerInventory(this.#cfg.symbol, ledgerEnvironment(this.#cfg));
    return {
      pnlQuote: ledger.inventoryBase * currentPrice - ledger.costQuote,
      inventoryBase: ledger.inventoryBase,
      unrepresentedBase: ledger.unrepresentedBase,
      representedBase: ledger.representedBase,
      costQuote: ledger.costQuote,
      approximated: ledger.approximated,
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
