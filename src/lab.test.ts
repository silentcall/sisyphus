import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseMatrix, variantConfig, createInstances, fanOut, shadowDbPath, type LabInstance } from "./lab.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { ConfigError } from "./config.js";
import type { GateLike } from "./engine.js";

const BASE_RAW = {
  useTestnet: true,
  shadowMode: false,
  symbol: "BTCUSDT",
  lowerBound: 50_000,
  upperBound: 60_000,
  numGrids: 10,
  quotePerOrder: 10,
  totalQuoteCapital: 120,
  feePctPerSide: 0.001,
  telegramEnabled: false,
};

const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT",
  filters: [
    { filterType: "PRICE_FILTER", minPrice: "0.01000000", maxPrice: "1000000.00000000", tickSize: "0.01000000" },
    { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
    { filterType: "NOTIONAL", minNotional: "5.00000000" },
  ],
});

test("parseMatrix: labels are validated, unique, and shaped for DB filenames", () => {
  const ok = parseMatrix(JSON.stringify([{ label: "base", overrides: {} }, { label: "tight-6", overrides: { numGrids: 6 } }]));
  assert.deepEqual(ok.map((v) => v.label), ["base", "tight-6"]);
  assert.equal(shadowDbPath("tight-6"), "gridbot.shadow.tight-6.db");

  assert.throws(() => parseMatrix("[]"), /non-empty/);
  assert.throws(() => parseMatrix(JSON.stringify([{ label: "Bad Label", overrides: {} }])), /kebab-case/);
  assert.throws(() => parseMatrix(JSON.stringify([{ label: "a", overrides: {} }, { label: "a", overrides: {} }])), /duplicate/);
  assert.throws(() => parseMatrix(JSON.stringify([{ label: "a", overrides: [] }])), /object/);
});

test("variantConfig: applies overrides, forces shadow, and pins symbol/testnet/autopilot", () => {
  const c = variantConfig(BASE_RAW, { label: "tight", overrides: { lowerBound: 54_000, upperBound: 56_000, numGrids: 4 } });
  assert.equal(c.shadowMode, true, "the lab NEVER places real orders");
  assert.equal(c.autopilotEnabled, false, "Stage B never runs inside a variant");
  assert.equal(c.numGrids, 4);
  assert.throws(() => variantConfig(BASE_RAW, { label: "x", overrides: { symbol: "ETHUSDT" } }), /ONE market stream/);
  assert.throws(() => variantConfig(BASE_RAW, { label: "x", overrides: { useTestnet: false } }), /fixed by the base/);
  assert.throws(() => variantConfig(BASE_RAW, { label: "x", overrides: { numGrids: 0 } }), ConfigError, "variant configs pass the bot's own validation");
});

// ---------------------------------------------------------------------------
// Integration: two variants, one tick stream, isolated DBs
// ---------------------------------------------------------------------------

function greenGate(): GateLike {
  return { onCandleClose() {}, onBookTicker() {}, evaluate: () => ({ green: true, reasons: [] }) };
}

async function tick(instances: readonly LabInstance[], bid: number, ask: number): Promise<void> {
  // Same order as the real fanOut, but awaited so the test sees settled state.
  for (const i of instances) {
    i.gateway.onBookTicker(bid, ask);
    await i.engine.onBookTicker(bid, ask);
  }
}

test("lab integration: variants trade the same ticks into separate DBs; tighter grid cycles first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-"));
  const events: string[] = [];
  const instances = createInstances({
    variants: [
      { label: "tight", overrides: { lowerBound: 54_000, upperBound: 56_000, numGrids: 4 } }, // 500-step
      { label: "wide", overrides: { lowerBound: 30_000, upperBound: 80_000, numGrids: 5 } }, // 10000-step
    ],
    baseRaw: BASE_RAW,
    filters: FILTERS,
    seedCandles: [],
    onEvent: (label, kind, m) => events.push(`${label}|${kind}: ${m}`),
    gateFactory: greenGate,
    dbPathFor: (label) => join(dir, `${label}.db`),
  });
  const [tight, wide] = instances as [LabInstance, LabInstance];

  for (const i of instances) await i.engine.start(55_499, 55_501);
  assert.ok(tight.store.openOrders().length > 0, "tight grid arms buys below price");
  assert.ok(wide.store.openOrders().length > 0, "wide grid arms buys below price");

  // Price dips through 55000: tight's L2 buy fills; wide's nearest buy (50000) doesn't.
  // The paired SELL processes against the pre-dip book (report enqueues before the
  // book update — same ordering as the real shadow path), so it reprices to L4 56000.
  await tick(instances, 54_988, 54_990);
  // Price recovers through the paired sell.
  await tick(instances, 56_100, 56_102);

  const tightCycles = tight.store.realizedSince(0);
  const wideCycles = wide.store.realizedSince(0);
  assert.equal(tightCycles.cycles, 1, "tight variant completed a full buy->sell cycle");
  assert.equal(wideCycles.cycles, 0, "wide variant saw the same ticks and caught nothing");
  assert.ok(tightCycles.pnlQuote > 0);

  // Isolation: each store only knows its own generation-1 orders.
  assert.ok(tight.store.filledOrders().length >= 2);
  assert.equal(wide.store.filledOrders().length, 0);

  for (const i of instances) i.store.close();
});

test("lab fanOut: haltAll halts every variant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-"));
  const instances = createInstances({
    variants: [{ label: "a", overrides: {} }, { label: "b", overrides: {} }],
    baseRaw: BASE_RAW,
    filters: FILTERS,
    seedCandles: [],
    onEvent: () => {},
    gateFactory: greenGate,
    dbPathFor: (label) => join(dir, `${label}.db`),
  });
  for (const i of instances) await i.engine.start(55_499, 55_501);
  fanOut(instances).haltAll("stale feed");
  await new Promise((r) => setTimeout(r, 10));
  for (const i of instances) assert.equal(i.engine.halted, true);
  for (const i of instances) i.store.close();
});
