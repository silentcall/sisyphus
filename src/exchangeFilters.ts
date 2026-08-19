// Exchange filter parsing and decimal-safe rounding (BUILD_SPEC.md Section 4).
// PRICE_FILTER / LOT_SIZE / NOTIONAL from exchangeInfo decide what the exchange
// will accept. All rounding is done in fixed-point BigInt (12 decimals) —
// binary floating point on prices/quantities is how bots get filter rejections.

export class FilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilterError";
  }
}

export interface SymbolFilters {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  /** PRICE_FILTER — decimal strings exactly as Binance sends them. */
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  /** LOT_SIZE */
  stepSize: string;
  minQty: string;
  maxQty: string;
  /** NOTIONAL (or legacy MIN_NOTIONAL), in quote currency. */
  minNotional: number;
}

const SCALE = 12;
const SCALE_FACTOR = 10n ** BigInt(SCALE);

/**
 * Parse a positive decimal (number or string) into fixed-point units at SCALE
 * decimals. Numbers are snapped via toFixed(SCALE), which de-dusts float noise
 * within 5e-13 of a decimal boundary (0.3/0.1 = 2.9999999999999996 -> 3).
 */
function toUnits(value: number | string): bigint {
  let s: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new FilterError(`not a usable decimal: ${value}`);
    s = value.toFixed(SCALE);
  } else {
    s = value.trim();
  }
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new FilterError(`not a positive decimal: ${JSON.stringify(s)}`);
  const intPart = m[1] ?? "0";
  const frac = ((m[2] ?? "") + "0".repeat(SCALE)).slice(0, SCALE);
  return BigInt(intPart) * SCALE_FACTOR + BigInt(frac);
}

/** Compare decimal values by fixed-point units, ignoring presentation-only trailing zeroes. */
export function decimalsEqual(a: number | string, b: number | string): boolean {
  return toUnits(a) === toUnits(b);
}

/** Significant decimal places of a filter step ("0.01000000" -> 2, "1.00000000" -> 0). */
export function decimalsOf(step: string): number {
  const frac = step.split(".")[1] ?? "";
  return frac.replace(/0+$/, "").length;
}

function fromUnits(u: bigint, decimals: number): string {
  const scaled = u / 10n ** BigInt(SCALE - decimals); // exact: u is a step multiple
  const base = 10n ** BigInt(decimals);
  const intPart = scaled / base;
  const fracPart = scaled % base;
  return decimals === 0 ? intPart.toString() : `${intPart}.${fracPart.toString().padStart(decimals, "0")}`;
}

function canonicalFromUnits(u: bigint): string {
  const fixed = fromUnits(u, SCALE);
  let end = fixed.length;
  while (end > 0 && fixed[end - 1] === "0") end--;
  if (end > 0 && fixed[end - 1] === ".") end--;
  return end === 0 ? "0" : fixed.slice(0, end);
}

/**
 * Canonical storage-safe decimal for a base quantity. Use this instead of
 * `String(someNumber)` anywhere the result is persisted or fed back into these
 * helpers: JavaScript renders any magnitude below 1e-6 in exponential notation
 * ("1e-7"), which `toUnits` rejects outright, so a dust-sized quantity written
 * with `String` throws the next time it is parsed.
 */
export function canonicalBaseQuantity(value: number | string): string {
  return canonicalFromUnits(toUnits(value));
}

/** Exact addition for persisted base-quantity decompositions. */
export function addBaseQuantities(a: number | string, b: number | string): string {
  return canonicalFromUnits(toUnits(a) + toUnits(b));
}

/** Exact non-negative subtraction for persisted base-quantity decompositions. */
export function subtractBaseQuantities(a: number | string, b: number | string): string {
  const aU = toUnits(a);
  const bU = toUnits(b);
  return canonicalFromUnits(aU > bU ? aU - bU : 0n);
}

/** Floor a value to a step grid; returns the API-ready decimal string. Never rounds up. */
export function floorToStep(value: number | string, step: string): string {
  const vU = toUnits(value);
  const sU = toUnits(step);
  if (sU <= 0n) throw new FilterError(`step must be positive, got ${JSON.stringify(step)}`);
  return fromUnits((vU / sU) * sU, decimalsOf(step));
}

export interface SellableBuyObligation {
  /** Base quantity representable on the symbol's LOT_SIZE grid. */
  sellableQty: string;
  /**
   * Net acquired base below one step, as a canonical storage-safe decimal:
   * plain base-10, up to 12 fractional digits, no trailing fractional zeroes
   * or decimal point, and exactly "0" for zero. Equality comparisons are
   * stable; numeric ordering must not use lexicographic string ordering.
   */
  remainderQty: string;
  /** Whether sellableQty passes the symbol filters at the supplied price. */
  placeable: boolean;
  /** Empty exactly when placeable is true. */
  violations: string[];
}

/**
 * Decompose a filled BUY into the quantity a SELL can represent and the
 * sub-step base remainder. This is the sole authority for the economic
 * `cumulative executed base - accumulated base commission` calculation.
 */
export function sellableBuyObligation(
  cumulativeExecutedBase: number | string,
  accumulatedBaseCommission: number | string,
  price: number | string,
  filters: SymbolFilters,
): SellableBuyObligation {
  const executedU = toUnits(cumulativeExecutedBase);
  const commissionU = toUnits(accumulatedBaseCommission);
  const netU = executedU > commissionU ? executedU - commissionU : 0n;
  const stepU = toUnits(filters.stepSize);
  if (stepU <= 0n) throw new FilterError(`step must be positive, got ${JSON.stringify(filters.stepSize)}`);
  const sellableU = (netU / stepU) * stepU;
  const sellableQty = fromUnits(sellableU, decimalsOf(filters.stepSize));
  const remainderQty = canonicalFromUnits(netU - sellableU);
  const violations = validateOrder(filters, String(price), sellableQty);
  return { sellableQty, remainderQty, placeable: violations.length === 0, violations };
}

/** Round a price to the nearest tick (half away from zero); API-ready string. */
export function roundPriceToTick(price: number | string, filters: Pick<SymbolFilters, "tickSize">): string {
  const vU = toUnits(price);
  const sU = toUnits(filters.tickSize);
  if (sU <= 0n) throw new FilterError(`tickSize must be positive, got ${JSON.stringify(filters.tickSize)}`);
  return fromUnits(((vU + sU / 2n) / sU) * sU, decimalsOf(filters.tickSize));
}

function findFilter(
  filters: readonly Record<string, unknown>[],
  type: string,
): Record<string, unknown> | undefined {
  return filters.find((f) => f["filterType"] === type);
}

function str(obj: Record<string, unknown>, key: string, ctx: string): string {
  const v = obj[key];
  if (typeof v !== "string" || !/^\d+(\.\d+)?$/.test(v)) {
    throw new FilterError(`${ctx}.${key} missing or not a decimal string: ${JSON.stringify(v)}`);
  }
  return v;
}

/** Parse one symbol object from GET /api/v3/exchangeInfo. Throws naming whatever is missing. */
export function parseSymbolFilters(symbolInfo: unknown): SymbolFilters {
  if (typeof symbolInfo !== "object" || symbolInfo === null) {
    throw new FilterError("exchangeInfo symbol entry is not an object");
  }
  const info = symbolInfo as Record<string, unknown>;
  const symbol = typeof info["symbol"] === "string" ? info["symbol"] : "";
  if (!symbol) throw new FilterError("exchangeInfo symbol entry has no symbol field");
  if (!Array.isArray(info["filters"])) throw new FilterError(`${symbol}: exchangeInfo has no filters array`);
  const filters = info["filters"] as Record<string, unknown>[];

  const price = findFilter(filters, "PRICE_FILTER");
  if (!price) throw new FilterError(`${symbol}: PRICE_FILTER missing from exchangeInfo`);
  const lot = findFilter(filters, "LOT_SIZE");
  if (!lot) throw new FilterError(`${symbol}: LOT_SIZE missing from exchangeInfo`);
  const notional = findFilter(filters, "NOTIONAL") ?? findFilter(filters, "MIN_NOTIONAL");
  if (!notional) throw new FilterError(`${symbol}: NOTIONAL / MIN_NOTIONAL missing from exchangeInfo`);

  const minNotional = Number(str(notional, "minNotional", `${symbol}.NOTIONAL`));

  return Object.freeze({
    symbol,
    baseAsset: typeof info["baseAsset"] === "string" ? info["baseAsset"] : "",
    quoteAsset: typeof info["quoteAsset"] === "string" ? info["quoteAsset"] : "",
    tickSize: str(price, "tickSize", `${symbol}.PRICE_FILTER`),
    minPrice: str(price, "minPrice", `${symbol}.PRICE_FILTER`),
    maxPrice: str(price, "maxPrice", `${symbol}.PRICE_FILTER`),
    stepSize: str(lot, "stepSize", `${symbol}.LOT_SIZE`),
    minQty: str(lot, "minQty", `${symbol}.LOT_SIZE`),
    maxQty: str(lot, "maxQty", `${symbol}.LOT_SIZE`),
    minNotional,
  });
}

/**
 * Quantity for spending ~quoteAmount at price: floored to LOT_SIZE stepSize
 * (never round up — never spend more than budgeted), then validated against
 * minQty and minNotional. Throws with an actionable message on violation.
 */
export function qtyForQuote(
  quoteAmount: number,
  price: number,
  f: SymbolFilters,
): { qty: string; notional: number } {
  if (!(quoteAmount > 0) || !(price > 0)) {
    throw new FilterError(`qtyForQuote needs positive inputs, got quote=${quoteAmount} price=${price}`);
  }
  const qty = floorToStep(quoteAmount / price, f.stepSize);
  const qtyU = toUnits(qty);
  if (qtyU < toUnits(f.minQty)) {
    throw new FilterError(
      `${f.symbol}: quantity ${qty} (from ${quoteAmount} quote at price ${price}) is below LOT_SIZE minQty ${f.minQty} — increase quotePerOrder`,
    );
  }
  if (qtyU > toUnits(f.maxQty)) {
    throw new FilterError(`${f.symbol}: quantity ${qty} exceeds LOT_SIZE maxQty ${f.maxQty}`);
  }
  const notional = Number(qty) * price;
  if (notional < f.minNotional) {
    throw new FilterError(
      `${f.symbol}: notional ${notional.toFixed(2)} after rounding down to stepSize ${f.stepSize} is below minNotional ${f.minNotional} — increase quotePerOrder`,
    );
  }
  return { qty, notional };
}

/**
 * Final pre-placement check: every violation the exchange would reject,
 * as human-readable strings. Empty array = order is placeable.
 */
export function validateOrder(f: SymbolFilters, priceStr: string, qtyStr: string): string[] {
  const violations: string[] = [];
  const pU = toUnits(priceStr);
  const qU = toUnits(qtyStr);
  const tickU = toUnits(f.tickSize);
  const stepU = toUnits(f.stepSize);
  const minPriceU = toUnits(f.minPrice);
  const maxPriceU = toUnits(f.maxPrice);
  const minQtyU = toUnits(f.minQty);
  const maxQtyU = toUnits(f.maxQty);

  if (tickU > 0n && pU % tickU !== 0n)
    violations.push(`price ${priceStr} not aligned to tickSize ${f.tickSize}`);
  if (minPriceU > 0n && pU < minPriceU) violations.push(`price ${priceStr} below minPrice ${f.minPrice}`);
  if (maxPriceU > 0n && pU > maxPriceU) violations.push(`price ${priceStr} above maxPrice ${f.maxPrice}`);
  if (stepU > 0n && qU % stepU !== 0n)
    violations.push(`quantity ${qtyStr} not aligned to stepSize ${f.stepSize}`);
  if (qU < minQtyU) violations.push(`quantity ${qtyStr} below minQty ${f.minQty}`);
  if (maxQtyU > 0n && qU > maxQtyU) violations.push(`quantity ${qtyStr} above maxQty ${f.maxQty}`);
  if (Number(priceStr) * Number(qtyStr) < f.minNotional) {
    violations.push(
      `notional ${(Number(priceStr) * Number(qtyStr)).toFixed(2)} below minNotional ${f.minNotional}`,
    );
  }
  return violations;
}

/**
 * Startup check (spec Section 4, startup step 3): quotePerOrder must be at
 * least `multiple` x the symbol's minNotional. Returns a violation message or null.
 */
export function quoteFloorViolation(quotePerOrder: number, f: SymbolFilters, multiple = 1.5): string | null {
  const floor = multiple * f.minNotional;
  if (quotePerOrder < floor) {
    return (
      `${f.symbol}: quotePerOrder ${quotePerOrder} is below ${floor} ` +
      `(${multiple} x minNotional ${f.minNotional}) — orders would sit too close to the rejection threshold`
    );
  }
  return null;
}
