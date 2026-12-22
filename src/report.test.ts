import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cycleTotals,
  cyclesByDay,
  cyclesByLevel,
  holdMinutes,
  openInventory,
  utcDay,
  formatReport,
  cyclesByLedgerBucket,
  buildWebReportText,
} from "./report.js";
import { buildConfig } from "./config.js";
import { GridStore, type CycleRow, type OrderRow } from "./state.js";

function cycle(over: Partial<CycleRow>): CycleRow {
  return {
    id: 1,
    symbol: "AVAXUSDT",
    environment: "testnet",
    generation: 2,
    level: 6,
    qty: "1.56",
    buyClientOrderId: "b1",
    sellClientOrderId: "s1",
    buyQuote: 9.95,
    sellQuote: 10.04,
    feeQuote: 0,
    pnlQuote: 0.09,
    closedAt: Date.UTC(2026, 6, 12, 8, 0, 0),
    ...over,
  };
}

function order(over: Partial<OrderRow>): OrderRow {
  return {
    clientOrderId: "b1",
    exchangeOrderId: 1,
    symbol: "AVAXUSDT",
    side: "BUY",
    generation: 2,
    level: 5,
    price: "6.38",
    origQty: "1.56",
    executedQty: "1.56",
    cummulativeQuoteQty: "9.95",
    status: "FILLED",
    pairClientOrderId: null,
    feeQuote: 0,
    feeBase: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

test("cycleTotals: gross = pnl + fees, net = gross - fees", () => {
  const t = cycleTotals([
    cycle({ pnlQuote: 0.08, feeQuote: 0.02 }),
    cycle({ pnlQuote: -0.01, feeQuote: 0.02 }),
  ]);
  assert.equal(t.cycles, 2);
  assert.ok(Math.abs(t.grossQuote - 0.11) < 1e-9);
  assert.ok(Math.abs(t.feeQuote - 0.04) < 1e-9);
  assert.ok(Math.abs(t.netQuote - 0.07) < 1e-9);
});

test("cyclesByDay groups on UTC boundaries, oldest first", () => {
  const a = cycle({ closedAt: Date.UTC(2026, 6, 11, 23, 59, 59) });
  const b = cycle({ closedAt: Date.UTC(2026, 6, 12, 0, 0, 1) });
  const days = cyclesByDay([b, a]);
  assert.deepEqual(
    days.map((d) => d.day),
    ["2026-07-11", "2026-07-12"],
  );
  assert.equal(utcDay(a.closedAt), "2026-07-11");
});

test("cyclesByLevel keys by generation and level, most active first", () => {
  const rows = cyclesByLevel([cycle({ level: 6 }), cycle({ level: 6 }), cycle({ generation: 1, level: 3 })]);
  assert.deepEqual(
    rows.map((r) => r.key),
    ["g2 L6", "g1 L3"],
  );
  assert.equal(rows[0]!.totals.cycles, 2);
});

test("offline cycle reporting keeps every symbol/environment bucket distinct", () => {
  const buckets = cyclesByLedgerBucket([
    cycle({ symbol: "BTCUSDT", environment: "testnet" }),
    cycle({ symbol: "ETHUSDT", environment: "testnet" }),
    cycle({ symbol: "BTCUSDT", environment: "live" }),
    cycle({ symbol: "unknown", environment: "unknown" }),
  ]);
  assert.deepEqual(
    buckets.map((b) => b.key),
    ["live/BTCUSDT", "testnet/BTCUSDT", "testnet/ETHUSDT", "unknown/unknown"],
  );
});

test("holdMinutes: buy fill -> close; missing or inconsistent buys skipped", () => {
  const close = Date.UTC(2026, 6, 12, 9, 0, 0);
  const cycles = [
    cycle({ buyClientOrderId: "b1", closedAt: close }),
    cycle({ buyClientOrderId: "missing", closedAt: close }),
    cycle({ buyClientOrderId: "b2", closedAt: close }),
  ];
  const orders = new Map([
    ["b1", order({ updatedAt: close - 30 * 60_000 })],
    ["b2", order({ clientOrderId: "b2", updatedAt: close + 60_000 })], // closed before "fill": skip
  ]);
  assert.deepEqual(
    holdMinutes(cycles, (id) => orders.get(id)),
    [30],
  );
});

test("openInventory: remaining sell qty at the paired buy's actual unit cost", () => {
  const buy = order({ executedQty: "1.56", cummulativeQuoteQty: "9.95", feeQuote: 0.01 });
  const sell = order({
    clientOrderId: "s2",
    side: "SELL",
    status: "NEW",
    origQty: "1.56",
    executedQty: "0",
    price: "6.44",
    pairClientOrderId: "b1",
  });
  const inv = openInventory([sell, buy], (id) => (id === "b1" ? buy : undefined));
  assert.equal(inv.sells, 1);
  assert.equal(inv.base, 1.56);
  assert.ok(Math.abs(inv.costQuote - 9.96) < 1e-9, "cost basis includes buy fees");
  // Unpaired sell falls back to its own limit price.
  const orphan = openInventory([{ ...sell, pairClientOrderId: null }], () => undefined);
  assert.ok(Math.abs(orphan.costQuote - 1.56 * 6.44) < 1e-9);
});

test("formatReport: run rate, per-day rows, and the zero-fee warning", () => {
  const closedAt = Date.UTC(2026, 6, 12, 8, 0, 0);
  const text = formatReport({
    mode: "TESTNET",
    symbol: "AVAXUSDT",
    dbPath: "gridbot.db",
    nowMs: closedAt + 12 * 3_600_000,
    firstActivityMs: closedAt - 12 * 3_600_000,
    cycles: [cycle({ closedAt })],
    holds: [30],
    inventory: { base: 1.55, costQuote: 9.98, sells: 1 },
    orderCounts: [{ symbol: "AVAXUSDT", side: "BUY", status: "FILLED", n: 2 }],
    totalQuoteCapital: 120,
    feesRecordedZero: true,
    feePctPerSide: 0.00075,
  });
  assert.match(text, /all-time: 1 cycle\(s\), net \+0\.0900/);
  assert.match(text, /2026-07-12: 1 cycle\(s\)/);
  assert.match(text, /g2 L6: 1 cycle\(s\)/);
  assert.match(text, /median 30 min/);
  assert.match(text, /1\.55000000 base across 1 resting sell\(s\)/);
  assert.match(text, /%\/month on 120 capital/);
  assert.match(text, /testnet charges no commission/);
  assert.match(text, /GridBot report — TESTNET AVAXUSDT \(gridbot\.db\)/, "the CLI keeps DB provenance");
});

test("formatReport omits the database path when the HTTP caller does not supply it", () => {
  const text = formatReport({
    mode: "TESTNET",
    symbol: "AVAXUSDT",
    nowMs: 0,
    firstActivityMs: null,
    cycles: [],
    holds: [],
    inventory: { base: 0, costQuote: 0, sells: 0 },
    orderCounts: [],
    totalQuoteCapital: 120,
    feesRecordedZero: false,
    feePctPerSide: 0.00075,
  });
  assert.match(text, /^GridBot report — TESTNET AVAXUSDT$/m);
  assert.doesNotMatch(text, /gridbot\.db|\/home\/|\\Users\\/, "a served report carries no filesystem path");
});

test("regression: the live web report snapshot reads only a capped tail of cycle history", () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-report-")), "report.db"));
  const config = buildConfig({ symbol: "AVAXUSDT", lowerBound: 5, upperBound: 7 });
  for (let id = 1; id <= 4; id++) {
    store.recordCycle(
      cycle({
        id,
        sellClientOrderId: `s${id}`,
        pnlQuote: id,
        closedAt: Date.UTC(2026, 6, 12, id),
      }),
    );
  }

  const text = buildWebReportText(store, config, Date.UTC(2026, 6, 13), 2);
  assert.match(text, /latest 2 cycle\(s\), capped at 2: 2 cycle\(s\)/);
  assert.match(text, /net \+7\.0000/, "only the newest two cycles belong to the snapshot");
  assert.doesNotMatch(text, /all-time:/, "a bounded tail must not claim to be complete history");
  store.close();
});
