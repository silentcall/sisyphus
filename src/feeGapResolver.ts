import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { loadConfigFile } from "./config.js";
import {
  addBaseQuantities,
  floorToStep,
  sellableBuyObligation,
  subtractBaseQuantities,
  validateOrder,
  type SymbolFilters,
} from "./exchangeFilters.js";
import {
  GridStore,
  ledgerDatabasePath,
  type CycleRow,
  type DeferredConsequenceRow,
  type FeeGapResolution,
  type LedgerEnvironment,
  type OrderRow,
  type PendingPairInput,
} from "./state.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";

export interface ManualFeeGapInput {
  dedupeKey: string;
  feeQuote: number;
  feeBase: number;
  unvalued?: boolean;
}

export interface ManualFeeGapDeps {
  store: GridStore;
  engineMayBeRunning: () => boolean;
  confirm: (prompt: string) => Promise<string>;
  out: (line: string) => void;
  nowFn?: () => number;
}

interface ConsequencePayload {
  order: OrderRow;
  buy?: OrderRow;
  filters: SymbolFilters;
  gridLevels: readonly string[];
  environment: LedgerEnvironment;
}

function effectiveFeeDelta(
  store: GridStore,
  gap: ReturnType<GridStore["feeGaps"]>[number],
  input: ManualFeeGapInput,
): { quote: number; base: number } {
  if (gap.tradeId === null) return { quote: input.feeQuote, base: input.feeBase };
  const fill = store.fillsForOrder(gap.clientOrderId).find((candidate) => candidate.tradeId === gap.tradeId);
  if (!fill) throw new Error(`fee gap ${gap.dedupeKey} names missing trade ${gap.tradeId}`);
  return { quote: input.feeQuote - fill.feeQuote, base: input.feeBase - fill.feeBase };
}

function consequenceFor(
  store: GridStore,
  deferred: DeferredConsequenceRow,
  input: ManualFeeGapInput,
  now: number,
): {
  state: Parameters<GridStore["applyOrderState"]>[0];
  pending?: PendingPairInput;
  cycle?: Omit<CycleRow, "id">;
} {
  const payload = JSON.parse(deferred.consequencePayload) as ConsequencePayload;
  const state = JSON.parse(deferred.terminalState) as Parameters<GridStore["applyOrderState"]>[0];
  const row = store.getOrder(deferred.clientOrderId) ?? payload.order;
  const gap = store.feeGaps().find((candidate) => candidate.dedupeKey === input.dedupeKey)!;
  const delta = effectiveFeeDelta(store, gap, input);
  const effectiveFeeQuote = row.feeQuote + delta.quote;
  const effectiveFeeBase = row.feeBase + delta.base;
  if (deferred.consequenceKind === "BUY_PAIR") {
    const pairLevel = Math.min(row.level + 1, payload.gridLevels.length - 1);
    const sellPrice = payload.gridLevels[pairLevel];
    if (sellPrice === undefined) throw new Error("deferred BUY consequence has no grid levels");
    const obligation = sellableBuyObligation(state.executedQty, effectiveFeeBase, sellPrice, payload.filters);
    return {
      state,
      pending: {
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
        costBasisQuote: Number(state.cummulativeQuoteQty) + effectiveFeeQuote,
        createdAt: now,
      },
    };
  }

  const buy = payload.buy ?? (row.pairClientOrderId ? store.getOrder(row.pairClientOrderId) : undefined);
  const importedOrigin = store.getImportedSellOrigin(row.clientOrderId);
  const hasBuy = buy !== undefined && Number(buy.executedQty) > 0;
  const unitNotional = importedOrigin
    ? importedOrigin.costBasisQuote / Number(importedOrigin.originalQty)
    : hasBuy
      ? Number(buy.cummulativeQuoteQty) / Number(buy.executedQty)
      : Number(row.price);
  const unitFee = hasBuy ? buy.feeQuote / Number(buy.executedQty) : 0;
  const executedQty = Number(state.executedQty);
  const buyQuote = unitNotional * executedQty;
  const fees = unitFee * executedQty + effectiveFeeQuote;
  const sellQuote = Number(state.cummulativeQuoteQty);
  const remainder = subtractBaseQuantities(row.origQty, state.executedQty);
  const sellableRemainder = floorToStep(remainder, payload.filters.stepSize);
  const stepDust = subtractBaseQuantities(remainder, sellableRemainder);
  const violations =
    Number(sellableRemainder) > 0 ? validateOrder(payload.filters, row.price, sellableRemainder) : [];
  return {
    state,
    cycle: {
      symbol: row.symbol,
      environment: payload.environment,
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
      unvalued: input.unvalued || row.feeUnvalued || buy?.feeUnvalued ? 1 : 0,
      closedAt: state.now ?? now,
    },
    pending:
      Number(remainder) > 0
        ? {
            sourceClientOrderId: row.clientOrderId,
            originClientOrderId: row.pairClientOrderId ?? row.clientOrderId,
            symbol: row.symbol,
            side: "SELL",
            level: row.level,
            generation: row.generation,
            qty: violations.length === 0 ? sellableRemainder : "0",
            dustQty: violations.length === 0 ? stepDust : remainder,
            costBasisQuote: (unitNotional + unitFee) * Number(remainder),
            createdAt: now,
          }
        : undefined,
  };
}

/** Operator-only resolution boundary. It never mutates while the engine may
 * be live, and the exact durable gap key must be typed back before mutation. */
export async function runManualFeeGapResolution(
  deps: ManualFeeGapDeps,
  input: ManualFeeGapInput,
): Promise<boolean> {
  if (deps.engineMayBeRunning()) {
    throw new Error("the engine may be running — stop it before resolving fee evidence");
  }
  if (
    !Number.isFinite(input.feeQuote) ||
    input.feeQuote < 0 ||
    !Number.isFinite(input.feeBase) ||
    input.feeBase < 0
  ) {
    throw new Error("feeQuote and feeBase must be finite non-negative numbers");
  }
  const gap = deps.store.feeGaps().find((candidate) => candidate.dedupeKey === input.dedupeKey);
  if (!gap) throw new Error(`fee gap ${input.dedupeKey} does not exist`);
  if (gap.status === "RESOLVED") throw new Error(`fee gap ${input.dedupeKey} is already resolved`);
  deps.out(`${gap.severity.toUpperCase()} ${gap.kind}: ${gap.message}`);
  deps.out(
    `resolution: feeQuote=${input.feeQuote}, feeBase=${input.feeBase}, unvalued=${input.unvalued ? 1 : 0}`,
  );
  const answer = (await deps.confirm(`type the exact gap key (${input.dedupeKey}) to confirm: `)).trim();
  if (answer !== input.dedupeKey) {
    deps.out("aborted — nothing was changed");
    return false;
  }

  const now = deps.nowFn?.() ?? Date.now();
  const resolution: FeeGapResolution = {
    feeQuote: input.feeQuote,
    feeBase: input.feeBase,
    unvalued: input.unvalued,
  };
  const payload = JSON.stringify(resolution);
  const deferred = deps.store
    .deferredConsequences("PENDING")
    .find((candidate) => (JSON.parse(candidate.gapKeys) as string[]).includes(input.dedupeKey));
  if (!deferred) {
    deps.store.resolveFeeGap(input.dedupeKey, payload, now);
    deps.out(`resolved ${input.dedupeKey}`);
    return true;
  }

  const otherOpen = (JSON.parse(deferred.gapKeys) as string[]).some(
    (key) =>
      key !== input.dedupeKey &&
      deps.store.feeGaps().some((candidate) => candidate.dedupeKey === key && candidate.status === "OPEN"),
  );
  if (otherOpen) {
    deps.store.resolveFeeGap(input.dedupeKey, payload, now);
    deps.out(`resolved ${input.dedupeKey}; deferred consequence ${deferred.id} still waits on other gaps`);
    return true;
  }
  const consequence = consequenceFor(deps.store, deferred, input, now);
  deps.store.resolveDeferredConsequence({
    id: deferred.id,
    resolutions: [{ dedupeKey: input.dedupeKey, payload }],
    state: consequence.state,
    pending: consequence.pending,
    cycle: consequence.cycle,
    now,
  });
  deps.out(`resolved ${input.dedupeKey} and applied deferred consequence ${deferred.id}`);
  return true;
}

function numberArg(args: readonly string[], name: string): number {
  const index = args.indexOf(name);
  const raw = index >= 0 ? args[index + 1] : undefined;
  if (raw === undefined || raw.trim() === "" || !Number.isFinite(Number(raw))) {
    throw new Error(`${name} requires a finite number`);
  }
  return Number(raw);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dedupeKey = args.find((arg) => !arg.startsWith("--"));
  if (!dedupeKey) {
    throw new Error("usage: npm run resolve-fee-gap -- <gap-key> --fee-quote N --fee-base N");
  }
  const config = loadConfigFile();
  const dbPath = ledgerDatabasePath(config);
  const lock = acquireDatabaseLock(dbPath);
  let store: GridStore | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    store = new GridStore(lock.databasePath);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    rl = prompt;
    await runManualFeeGapResolution(
      {
        store,
        engineMayBeRunning: () => false,
        confirm: (question) => prompt.question(question),
        out: (line) => console.log(line),
      },
      {
        dedupeKey,
        feeQuote: numberArg(args, "--fee-quote"),
        feeBase: numberArg(args, "--fee-base"),
        unvalued: args.includes("--unvalued"),
      },
    );
  } finally {
    rl?.close();
    store?.close();
    lock.release();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((error: unknown) => {
    console.error(`resolve-fee-gap FAILED: ${(error as Error).message}`);
    process.exit(1);
  });
}
