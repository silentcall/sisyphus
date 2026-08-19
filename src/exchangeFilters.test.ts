import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseSymbolFilters,
  floorToStep,
  roundPriceToTick,
  qtyForQuote,
  validateOrder,
  quoteFloorViolation,
  decimalsOf,
  FilterError,
  sellableBuyObligation,
  canonicalBaseQuantity,
} from "./exchangeFilters.js";

// Realistic BTCUSDT entry from GET /api/v3/exchangeInfo (fields we care about).
const BTCUSDT_INFO = {
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  filters: [
    {
      filterType: "PRICE_FILTER",
      minPrice: "0.01000000",
      maxPrice: "1000000.00000000",
      tickSize: "0.01000000",
    },
    { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
    {
      filterType: "NOTIONAL",
      minNotional: "5.00000000",
      applyMinToMarket: true,
      maxNotional: "9000000.00000000",
    },
  ],
};

const F = parseSymbolFilters(BTCUSDT_INFO);

test("parses a realistic exchangeInfo symbol entry", () => {
  assert.equal(F.symbol, "BTCUSDT");
  assert.equal(F.tickSize, "0.01000000");
  assert.equal(F.stepSize, "0.00001000");
  assert.equal(F.minQty, "0.00001000");
  assert.equal(F.minNotional, 5);
});

test("legacy MIN_NOTIONAL filter type is accepted", () => {
  const info = {
    ...BTCUSDT_INFO,
    filters: [
      BTCUSDT_INFO.filters[0],
      BTCUSDT_INFO.filters[1],
      { filterType: "MIN_NOTIONAL", minNotional: "10.00000000" },
    ],
  };
  assert.equal(parseSymbolFilters(info).minNotional, 10);
});

test("missing filters are named in the error", () => {
  const info = { ...BTCUSDT_INFO, filters: [BTCUSDT_INFO.filters[0]] };
  assert.throws(
    () => parseSymbolFilters(info),
    (e: unknown) => e instanceof FilterError && e.message.includes("LOT_SIZE"),
  );
});

test("canonicalBaseQuantity renders dust that String() would make unparseable", () => {
  // The hazard being closed: JS switches to exponential notation below 1e-6,
  // and every decimal helper here rejects that spelling outright.
  assert.equal(String(1e-7), "1e-7");
  assert.throws(() => floorToStep(String(1e-7), "0.00000001"), FilterError);

  assert.equal(canonicalBaseQuantity(1e-7), "0.0000001");
  assert.equal(canonicalBaseQuantity(0.00000001), "0.00000001");
  assert.equal(canonicalBaseQuantity(0), "0");
  assert.equal(canonicalBaseQuantity("12.34600000"), "12.346", "trailing zeroes are presentation");
  assert.equal(floorToStep(canonicalBaseQuantity(1e-7), "0.00000001"), "0.00000010");
  // Below the fixed-point scale there is nothing left to represent; it must
  // round to zero rather than emit a spelling nothing can read.
  assert.equal(canonicalBaseQuantity(1e-15), "0");
});

test("decimalsOf reads significant decimals from filter strings", () => {
  assert.equal(decimalsOf("0.01000000"), 2);
  assert.equal(decimalsOf("0.00001000"), 5);
  assert.equal(decimalsOf("1.00000000"), 0);
});

test("floorToStep never rounds up and formats to the step's decimals", () => {
  assert.equal(floorToStep(10 / 60000, "0.00001000"), "0.00016"); // 0.0001666...
  assert.equal(floorToStep(1.9999999, "0.00100000"), "1.999");
  assert.equal(floorToStep(0.00001, "0.00001000"), "0.00001");
});

test("floorToStep de-dusts float noise near a boundary instead of dropping a whole step", () => {
  // 0.3/0.1 = 2.9999999999999996 in floating point; the intended value is 3.
  assert.equal(floorToStep(0.3 / 0.1, "1.00000000"), "3");
  assert.equal(floorToStep(0.1 + 0.2, "0.10000000"), "0.3");
});

test("sellableBuyObligation exposes base-fee step dust and a placeable quantity", () => {
  assert.deepEqual(sellableBuyObligation("0.000169", "0.000003", "53000.00", F), {
    sellableQty: "0.00016",
    remainderQty: "0.000006",
    placeable: true,
    violations: [],
  });
});

test("sellableBuyObligation identifies a valid step quantity that is still notional dust", () => {
  const result = sellableBuyObligation("0.000099", "0.000003", "53000.00", F);
  assert.equal(result.sellableQty, "0.00009");
  assert.equal(result.remainderQty, "0.000006");
  assert.equal(result.placeable, false);
  assert.ok(result.violations.some((v) => v.includes("minNotional")));
});

test("sellableBuyObligation remainder uses a canonical storage-safe decimal", () => {
  assert.equal(sellableBuyObligation("0.00016", 0, "53000", F).remainderQty, "0");
  assert.equal(
    sellableBuyObligation("1100", 0, "1", { ...F, stepSize: "1000", minQty: "1000" }).remainderQty,
    "100",
  );
});

test("roundPriceToTick rounds to nearest tick", () => {
  assert.equal(roundPriceToTick(60000.007, F), "60000.01");
  assert.equal(roundPriceToTick(60000.002, F), "60000.00");
  assert.equal(roundPriceToTick(60000, F), "60000.00");
});

test("qtyForQuote: 10 USDT at 60000 buys 0.00016 BTC (notional 9.6)", () => {
  const { qty, notional } = qtyForQuote(10, 60000, F);
  assert.equal(qty, "0.00016");
  assert.ok(Math.abs(notional - 9.6) < 1e-9);
});

test("qtyForQuote: rounding down through minNotional is rejected with an actionable error", () => {
  // 5 USDT at 60000 -> raw 0.0000833, floors to 0.00008 -> notional 4.8 < 5.
  assert.throws(
    () => qtyForQuote(5, 60000, F),
    (e: unknown) =>
      e instanceof FilterError &&
      e.message.includes("minNotional") &&
      e.message.includes("increase quotePerOrder"),
  );
});

test("qtyForQuote: quantity flooring to zero hits the minQty error", () => {
  assert.throws(
    () => qtyForQuote(0.5, 60000, F),
    (e: unknown) => e instanceof FilterError && e.message.includes("minQty"),
  );
});

test("validateOrder: clean order has no violations", () => {
  assert.deepEqual(validateOrder(F, "60000.00", "0.00016"), []);
});

test("validateOrder: catches misalignment, bounds, and notional problems", () => {
  assert.ok(validateOrder(F, "60000.005", "0.00016").some((v) => v.includes("tickSize")));
  assert.ok(validateOrder(F, "60000.00", "0.000163").some((v) => v.includes("stepSize")));
  assert.ok(validateOrder(F, "60000.00", "0.00000").some((v) => v.includes("minQty")));
  assert.ok(validateOrder(F, "60000.00", "0.00008").some((v) => v.includes("minNotional")));
});

test("quoteFloorViolation enforces the 1.5x minNotional startup floor", () => {
  assert.equal(quoteFloorViolation(10, F), null); // 10 >= 7.5
  const msg = quoteFloorViolation(6, F);
  assert.ok(msg !== null && msg.includes("7.5"));
});
