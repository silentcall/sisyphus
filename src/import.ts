// Explicit recovery import for exchange orders absent from every authorized
// local ledger. This is deliberately operator-driven: reconciliation never
// adopts, and this command never has an "adopt all" mode.

import { pathToFileURL } from "node:url";

import { BinanceRest } from "./binanceRest.js";
import { loadConfigFile, loadCredentials } from "./config.js";
import {
  addBaseQuantities,
  sellableBuyObligation,
  type SymbolFilters,
} from "./exchangeFilters.js";
import { FileLogger } from "./logger.js";
import type { ExchangeOrder, ExchangeTrade } from "./reconcile.js";
import {
  GridStore,
  ledgerEnvironment,
  type ActiveLedgerEnvironment,
  type OrderStatus,
} from "./state.js";
import type { FeeRateSource } from "./feeConverter.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { computeGridLevels } from "./grid.js";
import { checkAccountBaseBalance } from "./inventoryBalance.js";

export interface ImportExchange {
  allOrders(symbol: string): Promise<ExchangeOrder[]>;
  tradesForOrder(symbol: string, orderId: number): Promise<ExchangeTrade[]>;
  /** Free + locked base, as a decimal string. */
  accountBaseQty(baseAsset: string): Promise<string>;
}

export interface SellOrigin {
  origin: string;
  costBasisQuote: number;
}

export interface ImportOptions {
  store: GridStore;
  exchange: ImportExchange;
  symbol: string;
  filters: SymbolFilters;
  gridLevels: readonly string[];
  environment: ActiveLedgerEnvironment;
  ids: readonly string[];
  confirmed: boolean;
  /** In-process proof supplied by the CLI lock owner (or an injected test lock). */
  exclusiveLockHeld: boolean;
  clearQuarantine: boolean;
  sellOrigins: ReadonlyMap<string, SellOrigin>;
  manualAdjustment?: {
    kind: "MANUAL_INVENTORY" | "DUST";
    qty: string;
    costBasisQuote: number;
    note: string;
  };
  feeRates?: FeeRateSource;
  nowFn?: () => number;
  onUnexplained?: (order: ExchangeOrder) => void;
}

export interface ImportResult {
  unexplained: ExchangeOrder[];
  imported: string[];
  representedBaseQty: number;
  actualBaseQty: number;
}

function knownStatus(status: string): status is OrderStatus {
  return ["NEW", "PARTIALLY_FILLED", "FILLED", "CANCELED", "REJECTED", "EXPIRED"].includes(status);
}

interface PreparedTrade extends ExchangeTrade {
  feeQuote: number;
  feeBase: number;
  feeUnvalued: boolean;
}

export async function runImport(opts: ImportOptions): Promise<ImportResult> {
  opts.store.assertLedgerEnvironment(opts.environment);
  if (!opts.exclusiveLockHeld) {
    throw new Error("exclusive engine lock is not held — stop the bot and run npm run import");
  }
  const fallbackSellLevel = opts.gridLevels.length - 1;
  const fallbackSellPrice = opts.gridLevels[fallbackSellLevel];
  if (fallbackSellPrice === undefined) throw new Error("import requires at least one grid level");

  const all = await opts.exchange.allOrders(opts.symbol);
  const unexplained = all.filter((order) => opts.store.getAuthorizedOrder(order.clientOrderId) === undefined);
  for (const order of unexplained) opts.onUnexplained?.(order);
  if (!opts.confirmed) throw new Error("explicit confirmation is required");
  const byId = new Map(all.map((order) => [order.clientOrderId, order]));
  if (new Set(opts.ids).size !== opts.ids.length) throw new Error("duplicate --id values are not allowed");

  for (const id of opts.ids) {
    if (opts.store.getAuthorizedOrder(id)) throw new Error(`${id}: already exists locally`);
    if (!byId.has(id)) throw new Error(`${id}: not found among exchange orders for ${opts.symbol}`);
  }

  const selected = opts.ids.map((id) => byId.get(id)!);
  if (opts.clearQuarantine) {
    const selectedIds = new Set(opts.ids);
    const remainingLive = unexplained.filter(
      (order) => ["NEW", "PARTIALLY_FILLED"].includes(order.status) && !selectedIds.has(order.clientOrderId),
    );
    if (remainingLive.length > 0) {
      throw new Error(
        `cannot clear quarantine: live unexplained orders were not named: ${remainingLive.map((order) => order.clientOrderId).join(", ")}`,
      );
    }
  }
  const prepared = new Map<string, PreparedTrade[]>();
  for (const order of selected) {
    if (order.symbol !== opts.symbol) throw new Error(`${order.clientOrderId}: symbol mismatch`);
    if (!knownStatus(order.status)) throw new Error(`${order.clientOrderId}: unsupported status ${order.status}`);
    if (order.side === "SELL" && !opts.sellOrigins.has(order.clientOrderId)) {
      throw new Error(`${order.clientOrderId}: imported SELL requires an explicit inventory origin and cost basis`);
    }
    const trades = Number(order.executedQty) > 0
      ? await opts.exchange.tradesForOrder(order.symbol, order.orderId)
      : [];
    if (Number(order.executedQty) > 0 && trades.length === 0) {
      throw new Error(`${order.clientOrderId}: fee gate refused import because myTrades returned no trades`);
    }
    const normalized: PreparedTrade[] = [];
    for (const trade of trades) {
      let feeQuote = 0;
      let feeBase = 0;
      let feeUnvalued = false;
      if (trade.commissionAsset === opts.filters.quoteAsset) feeQuote = trade.commission;
      else if (trade.commissionAsset === opts.filters.baseAsset) {
        feeBase = trade.commission;
        feeQuote = trade.commission * Number(trade.price);
      } else if (trade.commission !== 0 && trade.commissionAsset === null) {
        throw new Error(`${order.clientOrderId}: fee gate refused unknown commission asset`);
      } else if (trade.commission !== 0 && trade.commissionAsset !== null) {
        const rate = opts.feeRates?.rateFor(trade.commissionAsset);
        if (rate === undefined) feeUnvalued = true;
        else feeQuote = trade.commission * rate;
      }
      normalized.push({ ...trade, feeQuote, feeBase, feeUnvalued });
    }
    prepared.set(order.clientOrderId, normalized);
  }

  const rawActualBaseQty = await opts.exchange.accountBaseQty(opts.filters.baseAsset);
  let projected = opts.store.representedBaseQty(opts.symbol, opts.environment);
  for (const order of selected) {
    const trades = prepared.get(order.clientOrderId)!;
    const feeBase = trades.reduce((sum, trade) => sum + trade.feeBase, 0);
    if (order.side === "BUY" && Number(order.executedQty) > 0) {
      projected += Number(order.executedQty) - feeBase;
    } else if (order.side === "SELL" && ["NEW", "PARTIALLY_FILLED"].includes(order.status)) {
      projected += Number(order.origQty) - Number(order.executedQty);
    }
  }
  if (opts.manualAdjustment) projected += Number(opts.manualAdjustment.qty);
  const balance = checkAccountBaseBalance(rawActualBaseQty, projected, opts.filters.stepSize);
  const actualBaseQty = balance.actual;
  if (!balance.matches) {
    throw new Error(
      `base invariant mismatch: projected representation ${projected} ${opts.filters.baseAsset}, account ${actualBaseQty}; provide an explicit manual inventory/dust adjustment`,
    );
  }

  const now = opts.nowFn ?? Date.now;
  const imported: string[] = [];
  opts.store.transaction(() => {
    for (const order of selected) {
      opts.store.adoptOrder({
        clientOrderId: order.clientOrderId,
        exchangeOrderId: order.orderId,
        symbol: order.symbol,
        side: order.side,
        generation: 0,
        level: 0,
        price: order.price,
        origQty: order.origQty,
        executedQty: order.executedQty,
        cummulativeQuoteQty: order.cummulativeQuoteQty,
        status: order.status as OrderStatus,
        pairClientOrderId: null,
        now: now(),
      });
      for (const trade of prepared.get(order.clientOrderId)!) {
        opts.store.applyTrade({
          symbol: trade.symbol,
          tradeId: trade.tradeId,
          clientOrderId: order.clientOrderId,
          feeAsset: trade.commissionAsset,
          feeRaw: trade.commission,
          feeQuote: trade.feeQuote,
          feeBase: trade.feeBase,
          feeUnvalued: trade.feeUnvalued,
          now: trade.time,
        });
        if (trade.feeUnvalued) {
          opts.store.recordFeeGap({
            dedupeKey: `import:${trade.symbol}:${order.clientOrderId}:${order.orderId}:${trade.tradeId}:unvalued`,
            symbol: trade.symbol,
            clientOrderId: order.clientOrderId,
            exchangeOrderId: order.orderId,
            tradeId: trade.tradeId,
            evidenceIdentity: `${order.orderId}:${trade.tradeId}`,
            kind: "third_asset_unvalued",
            severity: "unvalued",
            message: `${order.clientOrderId}: imported third-asset fee is unvalued`,
            rawPayload: JSON.stringify(trade),
            now: now(),
          });
        }
      }
      const row = opts.store.getOrder(order.clientOrderId)!;
      if (
        order.side === "BUY" &&
        Number(order.executedQty) > 0 &&
        !["NEW", "PARTIALLY_FILLED"].includes(order.status)
      ) {
        const obligation = sellableBuyObligation(
          order.executedQty,
          row.feeBase,
          fallbackSellPrice,
          opts.filters,
        );
        opts.store.addPendingPair({
          sourceClientOrderId: order.clientOrderId,
          originClientOrderId: order.clientOrderId,
          symbol: order.symbol,
          side: "SELL",
          level: fallbackSellLevel,
          generation: 0,
          qty: obligation.placeable ? obligation.sellableQty : "0",
          dustQty: obligation.placeable
            ? obligation.remainderQty
            : addBaseQuantities(obligation.sellableQty, obligation.remainderQty),
          costBasisQuote: Number(order.cummulativeQuoteQty) + row.feeQuote,
          createdAt: now(),
        });
      } else if (order.side === "SELL") {
        const origin = opts.sellOrigins.get(order.clientOrderId)!;
        opts.store.recordImportedSellOrigin({
          clientOrderId: order.clientOrderId,
          origin: origin.origin,
          originalQty: order.origQty,
          costBasisQuote: origin.costBasisQuote,
          now: now(),
        });
      }
      imported.push(order.clientOrderId);
    }
    if (opts.manualAdjustment) {
      opts.store.recordInventoryAdjustment({
        symbol: opts.symbol,
        ...opts.manualAdjustment,
        now: now(),
      });
    }
    if (opts.clearQuarantine && opts.store.activeQuarantine(opts.symbol)) {
      opts.store.clearQuarantineWith(opts.symbol, () => undefined, now());
    }
  });

  return {
    unexplained,
    imported,
    representedBaseQty: opts.store.representedBaseQty(opts.symbol, opts.environment),
    actualBaseQty,
  };
}

function values(args: readonly string[], flag: string): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) result.push(args[++i]!);
  return result;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfigFile();
  const dbPath = config.shadowMode ? "gridbot.shadow.db" : "gridbot.db";
  const lock = acquireDatabaseLock(dbPath);
  const creds = loadCredentials({ telegramEnabled: false });
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });
  const store = new GridStore(lock.databasePath);
  const info = (await rest.exchangeInfo(config.symbol)) as { symbols?: unknown[] };
  const { parseSymbolFilters } = await import("./exchangeFilters.js");
  const filters = parseSymbolFilters(info.symbols?.[0]);
  const gridLevels = computeGridLevels(config.lowerBound, config.upperBound, config.numGrids, filters);
  const exchange: ImportExchange = {
    allOrders: async (symbol) => {
      const result: ExchangeOrder[] = [];
      let orderId: number | undefined;
      for (;;) {
        const page = (await rest.signed("GET", "/api/v3/allOrders", {
          symbol,
          limit: 1000,
          ...(orderId === undefined ? {} : { orderId }),
        })) as ExchangeOrder[];
        result.push(...page);
        if (page.length < 1000) return result;
        orderId = page[page.length - 1]!.orderId + 1;
      }
    },
    tradesForOrder: async (symbol, orderId) => {
      const rows = (await rest.signed("GET", "/api/v3/myTrades", { symbol, orderId })) as Array<{
        id: number; orderId: number; price: string; qty: string; quoteQty: string;
        commission: string; commissionAsset: string | null; time: number;
      }>;
      return rows.map((row) => ({
        symbol,
        orderId: row.orderId,
        tradeId: row.id,
        price: row.price,
        qty: row.qty,
        quoteQty: row.quoteQty,
        commission: Number(row.commission),
        commissionAsset: row.commissionAsset,
        time: row.time,
      }));
    },
    accountBaseQty: async (baseAsset) => {
      const account = (await rest.signed("GET", "/api/v3/account")) as {
        balances: Array<{ asset: string; free: string; locked: string }>;
      };
      const balance = account.balances.find((row) => row.asset === baseAsset);
      return String(Number(balance?.free ?? 0) + Number(balance?.locked ?? 0));
    },
  };
  const sellOrigins = new Map<string, SellOrigin>();
  for (const spec of values(args, "--sell-origin")) {
    const [id, origin, cost] = spec.split(",");
    if (!id || !origin || cost === undefined || !Number.isFinite(Number(cost))) {
      throw new Error("--sell-origin must be id,origin,costBasisQuote");
    }
    sellOrigins.set(id, { origin, costBasisQuote: Number(cost) });
  }
  const manualQty = values(args, "--manual-qty")[0];
  try {
    const result = await runImport({
      store,
      exchange,
      symbol: config.symbol,
      filters,
      gridLevels,
      environment: ledgerEnvironment(config),
      ids: values(args, "--id"),
      confirmed: values(args, "--confirm")[0] === `IMPORT-${config.symbol}`,
      exclusiveLockHeld: true,
      clearQuarantine: args.includes("--clear-quarantine"),
      sellOrigins,
      onUnexplained: (order) => console.log(
        `${order.clientOrderId} ${order.side} ${order.origQty} @ ${order.price} executed=${order.executedQty} status=${order.status}`,
      ),
      ...(manualQty === undefined ? {} : {
        manualAdjustment: {
          kind: args.includes("--manual-dust") ? "DUST" as const : "MANUAL_INVENTORY" as const,
          qty: manualQty,
          costBasisQuote: Number(values(args, "--manual-cost")[0] ?? "0"),
          note: values(args, "--manual-note")[0] ?? "operator-declared pre-existing inventory",
        },
      }),
    });
    console.log(`imported: ${result.imported.length ? result.imported.join(", ") : "none"}`);
    console.log(`represented/account base: ${result.representedBaseQty}/${result.actualBaseQty}`);
    console.log("A clean reconcile checks current exchange state; it does not prove historical ledger completeness.");
  } finally {
    store.close();
    lock.release();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((error: unknown) => {
    const message = `import FAILED: ${(error as Error).message}`;
    console.error(message);
    new FileLogger().line("fatal", message);
    process.exit(1);
  });
}
