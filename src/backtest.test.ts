import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { candleTicks, replay, type BacktestKline } from "./backtest.js";
import { createInstances, type LabInstance } from "./lab.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import type { GateLike } from "./engine.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 1);

test("candleTicks: open first, close last, nearer extreme first, all four prices", () => {
  assert.deepEqual(
    candleTicks({ openTime: 0, open: 100, high: 110, low: 95, close: 105 }),
    [100, 95, 110, 105],
  );
  assert.deepEqual(
    candleTicks({ openTime: 0, open: 105, high: 110, low: 95, close: 100 }),
    [105, 110, 95, 100],
  );
});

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
    { filterType: "NOTIONAL", minNotional: "5.00000000" },
  ],
});

function greenGate(): GateLike {
  return { onCandleClose() {}, onBookTicker() {}, evaluate: () => ({ green: true, reasons: [] }) };
}

/** One candle that dips through a grid level and one that recovers above it. */
function oscillation(): BacktestKline[] {
  return [
    { openTime: T0, open: 55_400, high: 55_450, low: 54_900, close: 55_100 },
    { openTime: T0 + MIN, open: 55_100, high: 56_200, low: 55_050, close: 56_100 },
  ];
}

test("replay: an oscillating candle pair produces a cycle, stamped in VIRTUAL time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-bt-"));
  let virtualNow = T0;
  const instances = createInstances({
    variants: [{ label: "bt", overrides: {} }],
    baseRaw: BASE_RAW,
    filters: FILTERS,
    seedCandles: [],
    onEvent: () => {},
    gateFactory: greenGate,
    dbPathFor: (label) => join(dir, `${label}.db`),
    nowFn: () => virtualNow,
  });
  const [bt] = instances as [LabInstance];
  await bt.engine.start(55_400, 55_400);

  await replay(instances, oscillation(), (ms) => {
    virtualNow = ms;
  });

  const all = bt.store.realizedSince(0);
  assert.equal(all.cycles, 1, "dip through 55000 then recovery through the paired sell = one cycle");
  assert.ok(all.pnlQuote > 0);

  // Virtual-clock discipline: every order and cycle timestamp lies inside the
  // replayed window, not at wall-clock now.
  const windowEnd = T0 + 2 * MIN;
  for (const o of bt.store.filledOrders()) {
    assert.ok(o.createdAt >= T0 && o.createdAt <= windowEnd, `createdAt ${o.createdAt} inside replay window`);
    assert.ok(o.updatedAt >= T0 && o.updatedAt <= windowEnd, `updatedAt ${o.updatedAt} inside replay window`);
  }
  const cycleRows = bt.store.allCycles();
  assert.equal(cycleRows.length, 1);
  assert.ok(cycleRows[0]!.closedAt >= T0 && cycleRows[0]!.closedAt <= windowEnd, "cycle closedAt is virtual");

  bt.store.close();
});
