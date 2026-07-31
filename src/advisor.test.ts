import { test } from "node:test";
import assert from "node:assert/strict";

import { adviseSizing, formatSizingAdvice, isGate, CAPITAL_SCHEDULE, type SizingInput } from "./advisor.js";
import type { SymbolFilters } from "./exchangeFilters.js";

function filters(over: Partial<SymbolFilters> = {}): SymbolFilters {
  return {
    symbol: "LINKUSDT",
    baseAsset: "LINK",
    quoteAsset: "USDT",
    tickSize: "0.001",
    minPrice: "0.001",
    maxPrice: "1000",
    stepSize: "0.01",
    minQty: "0.01",
    maxQty: "100000",
    minNotional: 5,
    ...over,
  };
}

function input(over: Partial<SizingInput> = {}): SizingInput {
  return { balanceQuote: 1000, riskPct: 12, numGrids: 10, filters: filters(), ...over };
}

// ---- the formula ----

test("sizing is balance x riskPct, split evenly across the grids", () => {
  const a = adviseSizing(input({ balanceQuote: 1000, riskPct: 12, numGrids: 10 }));
  assert.equal(a.totalQuoteCapital, 120);
  assert.equal(a.quotePerOrder, 12);
  assert.deepEqual(a.warnings, []);
});

test("nonsense inputs are rejected rather than sized", () => {
  assert.throws(() => adviseSizing(input({ balanceQuote: 0 })), /--balance must be a positive number/);
  assert.throws(() => adviseSizing(input({ balanceQuote: -5 })), /--balance/);
  assert.throws(() => adviseSizing(input({ riskPct: 0 })), /--riskPct must be in \(0, 100\]/);
  assert.throws(() => adviseSizing(input({ riskPct: 101 })), /--riskPct/);
  assert.throws(() => adviseSizing(input({ numGrids: 1 })), /numGrids must be an integer >= 2/);
  assert.throws(() => adviseSizing(input({ numGrids: 6.5 })), /integer/);
});

// ---- the 1.5x minNotional floor ----

test("a per-order size under 1.5x minNotional warns with the real floor", () => {
  // 1000 x 5% = 50 over 20 grids = 2.50/order; the floor is 7.50.
  const a = adviseSizing(input({ balanceQuote: 1000, riskPct: 5, numGrids: 20 }));
  assert.equal(a.quotePerOrder, 2.5);
  assert.equal(a.perOrderFloor, 7.5);
  assert.match(a.warnings[0]!, /quotePerOrder 2\.5 is below 7\.5 \(1\.5 x minNotional 5\)/);
});

test("the warning says how to fix it — fewer grids, or how much more balance", () => {
  const a = adviseSizing(input({ balanceQuote: 1000, riskPct: 5, numGrids: 20 }));
  assert.equal(a.maxGrids, 6, "50 quote at a 7.50 floor funds 6 grids");
  assert.equal(a.minBalanceForRequestedGrids, 3000, "20 grids x 7.50 = 150 = 5% of 3000");
  assert.match(a.warnings[1]!, /drop numGrids to 6, or raise the balance to 3000/);
});

test("capital too small for even two grids says so instead of suggesting numGrids 1", () => {
  const a = adviseSizing(input({ balanceQuote: 100, riskPct: 10, numGrids: 10 }));
  assert.equal(a.maxGrids, 1);
  assert.match(a.warnings[1]!, /cannot fund even 2 grids on LINKUSDT/);
  assert.match(a.warnings[1]!, /at least 150 of balance at 10% risk/);
});

test("a symbol with a large minNotional moves the floor, not the formula", () => {
  const a = adviseSizing(input({ balanceQuote: 1000, riskPct: 12, filters: filters({ minNotional: 20 }) }));
  assert.equal(a.quotePerOrder, 12, "the suggestion is unchanged");
  assert.equal(a.perOrderFloor, 30);
  assert.ok(a.warnings.length > 0, "but 12 is now below the floor");
});

test("exactly at the floor is legal — the check is a floor, not a margin", () => {
  // 750 x 10% = 75 over 10 grids = 7.50 = 1.5 x 5 exactly.
  const a = adviseSizing(input({ balanceQuote: 750, riskPct: 10, numGrids: 10 }));
  assert.equal(a.quotePerOrder, 7.5);
  assert.deepEqual(a.warnings, []);
});

// ---- Section 14 gate ceilings ----

test("the schedule matches Section 14's stated capital per gate", () => {
  assert.equal(CAPITAL_SCHEDULE.G1.ceilingQuote, 0);
  assert.equal(CAPITAL_SCHEDULE.G2.ceilingQuote, 120);
  assert.equal(CAPITAL_SCHEDULE.G3.ceilingQuote, 500);
  assert.equal(CAPITAL_SCHEDULE.G4.ceilingQuote, 2000);
  assert.equal(CAPITAL_SCHEDULE.G5.ceilingQuote, null, "G5 is unspecified on purpose");
  assert.ok(isGate("G3"));
  assert.ok(!isGate("G9"));
});

test("exceeding the stated gate's ceiling warns and still returns the sizing", () => {
  const a = adviseSizing(input({ balanceQuote: 5000, riskPct: 10, gate: "G2" }));
  assert.equal(a.totalQuoteCapital, 500);
  assert.equal(a.quotePerOrder, 50, "the suggestion is still produced — this warns, never blocks");
  assert.match(a.warnings.at(-1)!, /500 quote exceeds G2's ceiling of 120/);
  assert.match(a.warnings.at(-1)!, /one gate at a time/);
});

test("at or under the ceiling is silent, and G1 permits no live capital at all", () => {
  assert.deepEqual(adviseSizing(input({ balanceQuote: 1000, riskPct: 12, gate: "G2" })).warnings, []);
  const g1 = adviseSizing(input({ gate: "G1" }));
  assert.match(g1.warnings.at(-1)!, /exceeds G1's ceiling of 0/);
  assert.match(g1.warnings.at(-1)!, /no live capital at this gate/);
});

test("G5 has no ceiling to breach, and omitting the gate skips the check entirely", () => {
  assert.deepEqual(adviseSizing(input({ balanceQuote: 100_000, riskPct: 50, gate: "G5" })).warnings, []);
  const noGate = adviseSizing(input({ balanceQuote: 100_000, riskPct: 50 }));
  assert.equal(noGate.gate, null);
  assert.deepEqual(noGate.warnings, []);
});

test("floor and gate warnings accumulate — the first problem does not mask the second", () => {
  const a = adviseSizing(input({ balanceQuote: 20_000, riskPct: 10, numGrids: 400, gate: "G3" }));
  assert.equal(a.warnings.length, 3);
  assert.match(a.warnings.join("\n"), /below 7\.5/);
  assert.match(a.warnings.join("\n"), /exceeds G3's ceiling/);
});

// ---- output ----

test("the report shows the arithmetic, so the operator can check it", () => {
  const text = formatSizingAdvice(adviseSizing(input({ gate: "G2" })), "LINKUSDT").join("\n");
  assert.match(text, /balance 1000 x 12% risk = totalQuoteCapital 120/);
  assert.match(text, /120 \/ 10 grids = quotePerOrder 12/);
  assert.match(text, /LINKUSDT floor: 7\.5 per order .* funds up to 16 grids/);
  assert.match(text, /gate G2: ceiling 120 quote/);
  assert.match(text, /OK — set quotePerOrder 12, totalQuoteCapital 120/);
});

test("warnings are labelled advisory, because nothing here is enforced", () => {
  const text = formatSizingAdvice(
    adviseSizing(input({ balanceQuote: 1000, riskPct: 5, numGrids: 20 })),
    "LINKUSDT",
  ).join("\n");
  assert.match(text, /2 warning\(s\) — advisory only, nothing here is enforced/);
  assert.doesNotMatch(text, /OK — set/);
});
