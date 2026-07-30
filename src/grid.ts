// Grid geometry and deterministic client order IDs (BUILD_SPEC.md Sections 2 and 4).
//
// Client order IDs are self-describing: g<generation>_<B|S>_L<level>_<suffix>.
// After a crash, any order found on the exchange is instantly attributable to a
// grid level — reconciliation never guesses ownership.

import type { SymbolFilters } from "./exchangeFilters.js";
import { roundPriceToTick } from "./exchangeFilters.js";

export class GridError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GridError";
  }
}

/**
 * The ladder: numGrids + 1 tick-rounded prices, evenly spaced between
 * lowerBound and upperBound, strictly ascending. Throws if tick rounding
 * makes two levels collide (grid too tight for the symbol's tickSize).
 */
export function computeGridLevels(
  lowerBound: number,
  upperBound: number,
  numGrids: number,
  filters: Pick<SymbolFilters, "tickSize">,
): string[] {
  if (!(lowerBound > 0) || !(upperBound > lowerBound) || !Number.isInteger(numGrids) || numGrids < 2) {
    throw new GridError(`invalid grid geometry: [${lowerBound}, ${upperBound}] x ${numGrids}`);
  }
  const step = (upperBound - lowerBound) / numGrids;
  const prices: string[] = [];
  for (let i = 0; i <= numGrids; i++) {
    const price = roundPriceToTick(lowerBound + i * step, filters);
    const prev = prices[prices.length - 1];
    if (prev !== undefined && Number(price) <= Number(prev)) {
      throw new GridError(
        `grid levels collide after tick rounding: level ${i} (${price}) <= level ${i - 1} (${prev}) ` +
          `with tickSize ${filters.tickSize} — widen the range or reduce numGrids`,
      );
    }
    prices.push(price);
  }
  return prices;
}

/** Cold start (spec Section 2): buy at every level strictly below current price. Never sells at start. */
export function initialBuyLevelIndices(levelPrices: readonly string[], currentPrice: number): number[] {
  const indices: number[] = [];
  for (let i = 0; i < levelPrices.length; i++) {
    if (Number(levelPrices[i]) < currentPrice) indices.push(i);
  }
  return indices;
}

export type OrderSide = "BUY" | "SELL";

export interface ParsedClientOrderId {
  generation: number;
  side: OrderSide;
  level: number;
  suffix: string;
}

// Binance allows /^[\.A-Z:/a-z0-9_-]{1,36}$/ for clientOrderId.
const CLIENT_ORDER_ID_MAX = 36;
const CLIENT_ORDER_ID_RE = /^g(\d{1,6})_([BS])_L(\d{1,4})_([A-Za-z0-9]{1,20})$/;

export function buildClientOrderId(
  generation: number,
  side: OrderSide,
  level: number,
  suffix: string,
): string {
  if (!Number.isInteger(generation) || generation < 0 || generation > 999999) {
    throw new GridError(`bad generation for clientOrderId: ${generation}`);
  }
  if (!Number.isInteger(level) || level < 0 || level > 9999) {
    throw new GridError(`bad level for clientOrderId: ${level}`);
  }
  if (!/^[A-Za-z0-9]{1,20}$/.test(suffix)) {
    throw new GridError(`bad suffix for clientOrderId: ${JSON.stringify(suffix)}`);
  }
  const id = `g${generation}_${side === "BUY" ? "B" : "S"}_L${level}_${suffix}`;
  if (id.length > CLIENT_ORDER_ID_MAX) {
    throw new GridError(`clientOrderId too long (${id.length} > ${CLIENT_ORDER_ID_MAX}): ${id}`);
  }
  return id;
}

/** Returns null for any ID not produced by this bot (reconciliation must never guess). */
export function parseClientOrderId(id: string): ParsedClientOrderId | null {
  if (id.length > CLIENT_ORDER_ID_MAX) return null;
  const m = CLIENT_ORDER_ID_RE.exec(id);
  if (!m) return null;
  return {
    generation: Number(m[1]),
    side: m[2] === "B" ? "BUY" : "SELL",
    level: Number(m[3]),
    suffix: m[4]!,
  };
}

let suffixCounter = 0;

/** Unique-enough suffix: base36 timestamp + monotonic counter (unique within a process). */
export function makeOrderIdSuffix(nowMs = Date.now()): string {
  suffixCounter = (suffixCounter + 1) % 1296; // two base36 chars
  return nowMs.toString(36) + suffixCounter.toString(36).padStart(2, "0");
}
