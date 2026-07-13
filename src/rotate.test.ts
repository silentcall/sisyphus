import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  executeRotation, readRotation, RotationStop, recordMissedSellCycles,
  inventoryQtyFromOpenSells, planFromScan, type RotateDeps, type RotationPlan,
} from "./rotate.js";
import { GridStore, type OrderRow } from "./state.js";
import type { ReconcileReport } from "./reconcile.js";

const HOUR = 3_600_000;

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "rotate-")), "t.db"));
}

function cleanReport(over: Partial<ReconcileReport> = {}): ReconcileReport {
  return { ok: true, adopted: [], synced: [], closedNeverPlaced: [], missedFills: [], ignoredForeign: [], unresolved: [], ...over };
}

function plan(over: Partial<RotationPlan> = {}): RotationPlan {
  return {
    fromSymbol: "AVAXUSDT", toSymbol: "SOLUSDT", lowerBound: 72.6, upperBound: 78.98,
    disposeQty: "0", disposeAuthorized: false, scanTs: 1000, createdAt: 2000, ...over,
  };
}

interface FakeDeps extends RotateDeps {
  calls: string[];
}

function fakeDeps(store: GridStore, over: Partial<RotateDeps> = {}): FakeDeps {
  const calls: string[] = [];
  return {
    calls,
    store,
    heartbeatFresh: () => false,
    cancelAllOpen: async (s) => { calls.push(`cancel:${s}`); return 3; },
    reconcileOldSymbol: async (s) => { calls.push(`reconcile:${s}`); return cleanReport(); },
    disposeInventory: async (s, q) => { calls.push(`dispose:${s}:${q}`); },
    writeConfigPatch: (p) => { calls.push(`config:${p.symbol}:${p.lowerBound}:${p.upperBound}`); },
    out: () => {},
    nowFn: () => 5000,
    ...over,
  };
}

test("happy path: every step runs once in order, state cleared, ledger written", async () => {
  const store = freshStore();
  const d = fakeDeps(store);
  await executeRotation(d, plan());
  assert.deepEqual(d.calls, ["cancel:AVAXUSDT", "reconcile:AVAXUSDT", "config:SOLUSDT:72.6:78.98"]);
  assert.equal(readRotation(store), null, "state cleared");
  assert.equal(store.getMeta("lastRotationAt"), "5000");
  const ev = store.recentEvents(1)[0]!;
  assert.equal(ev.kind, "rotation");
  assert.match(ev.message, /AVAXUSDT -> SOLUSDT/);
  store.close();
});

test("chaos: a crash at EVERY step resumes without repeating completed steps", async () => {
  const steps = ["cancel", "reconcile", "config"] as const;
  for (const failAt of steps) {
    const store = freshStore();
    const boom = new Error(`kill at ${failAt}`);
    const failing = fakeDeps(store, {
      cancelAllOpen: async (s) => { if (failAt === "cancel") throw boom; return 1; },
      reconcileOldSymbol: async (s) => { if (failAt === "reconcile") throw boom; return cleanReport(); },
      writeConfigPatch: () => { if (failAt === "config") throw boom; },
    });
    await assert.rejects(executeRotation(failing, plan()), boom, `must throw at ${failAt}`);
    const mid = readRotation(store);
    assert.ok(mid !== null, `state preserved after crash at ${failAt}`);

    // Second run with healthy deps must finish from where it stopped.
    const healthy = fakeDeps(store);
    await executeRotation(healthy);
    assert.equal(readRotation(store), null, `cleared after resume from ${failAt}`);
    // Steps completed before the crash are NOT repeated on resume.
    if (failAt === "reconcile") assert.deepEqual(healthy.calls.filter((c) => c.startsWith("cancel")), []);
    if (failAt === "config") assert.deepEqual(healthy.calls.filter((c) => c.startsWith("reconcile")), []);
    assert.equal(store.getMeta("lastRotationAt"), "5000");
    store.close();
  }
});

test("fresh heartbeat stops the machine resumably before any mutation", async () => {
  const store = freshStore();
  const d = fakeDeps(store, { heartbeatFresh: () => true });
  await assert.rejects(executeRotation(d, plan()), RotationStop);
  assert.equal(readRotation(store)?.state, "PLANNED");
  assert.deepEqual(d.calls, [], "nothing mutated");
  // Engine gone -> resume completes.
  const healthy = fakeDeps(store);
  await executeRotation(healthy);
  assert.equal(readRotation(store), null);
  store.close();
});

test("reconcile mismatch is a hard stop at FLATTENED — never proceeds to config", async () => {
  const store = freshStore();
  const d = fakeDeps(store, {
    reconcileOldSymbol: async () => cleanReport({ ok: false, unresolved: ["ghost order"] }),
  });
  await assert.rejects(executeRotation(d, plan()), /unrepairable/);
  assert.equal(readRotation(store)?.state, "FLATTENED");
  assert.deepEqual(d.calls.filter((c) => c.startsWith("config")), []);
  store.close();
});

test("missed BUY fill joins the disposal; unauthorized disposal stops resumably", async () => {
  const store = freshStore();
  const withBuy = fakeDeps(store, {
    reconcileOldSymbol: async () =>
      cleanReport({
        missedFills: [{ clientOrderId: "g2_B_L5_x", side: "BUY", level: 5, generation: 2, executedQty: "1.55", cummulativeQuoteQty: "9.9", finalStatus: "FILLED" }],
      }),
  });
  await assert.rejects(executeRotation(withBuy, plan()), RotationStop);
  const mid = readRotation(store);
  assert.equal(mid?.state, "RECONCILED");
  assert.equal(mid?.plan.disposeQty, "1.55");

  // Authorize disposal (what `--dispose` does on resume) and finish.
  const authorized = fakeDeps(store);
  store.setMeta("rotationPlan", JSON.stringify({ ...mid!.plan, disposeAuthorized: true }));
  await executeRotation(authorized);
  assert.deepEqual(authorized.calls, ["dispose:AVAXUSDT:1.55", "config:SOLUSDT:72.6:78.98"]);
  assert.equal(readRotation(store), null);
  store.close();
});

test("missed SELL fill records its cycle exactly once (duplicate-guarded)", () => {
  const store = freshStore();
  const buy: Omit<OrderRow, "feeQuote" | "feeBase" | "createdAt" | "updatedAt"> = {
    clientOrderId: "g2_B_L5_b", exchangeOrderId: 1, symbol: "AVAXUSDT", side: "BUY", generation: 2,
    level: 5, price: "6.38", origQty: "1.56", executedQty: "1.56", cummulativeQuoteQty: "9.95", status: "FILLED", pairClientOrderId: "g2_S_L6_s",
  };
  const sell = { ...buy, clientOrderId: "g2_S_L6_s", side: "SELL" as const, level: 6, price: "6.436", cummulativeQuoteQty: "10.04", pairClientOrderId: "g2_B_L5_b" };
  store.adoptOrder(buy);
  store.adoptOrder(sell);
  assert.equal(recordMissedSellCycles(store, ["g2_S_L6_s"], 9000), 1);
  assert.equal(recordMissedSellCycles(store, ["g2_S_L6_s"], 9001), 0, "second pass records nothing");
  const c = store.allCycles()[0]!;
  assert.ok(Math.abs(c.pnlQuote - (10.04 - 9.95)) < 1e-9);
  store.close();
});

test("inventoryQtyFromOpenSells sums remaining sell qty only", () => {
  const row = (side: "BUY" | "SELL", orig: string, exec: string): OrderRow => ({
    clientOrderId: "x", exchangeOrderId: 1, symbol: "A", side, generation: 1, level: 0,
    price: "1", origQty: orig, executedQty: exec, cummulativeQuoteQty: "0", status: "NEW",
    pairClientOrderId: null, feeQuote: 0, feeBase: 0, createdAt: 0, updatedAt: 0,
  });
  assert.equal(inventoryQtyFromOpenSells([row("SELL", "1.5", "0.5"), row("SELL", "2", "0"), row("BUY", "9", "0")]), 3);
});

test("planFromScan: picks best eligible, honors --to, rejects stale scans", () => {
  const now = 100 * HOUR;
  const rows = [
    { ts: now - HOUR, symbol: "SOLUSDT", role: "candidate", eligible: true, score: 4.3, inputs: JSON.stringify({ range: { lowerBound: 72.6, upperBound: 78.98, stepPctAtTop: 0.81 } }) },
    { ts: now - HOUR, symbol: "ETHUSDT", role: "candidate", eligible: true, score: 6.8, inputs: JSON.stringify({ range: { lowerBound: 1625.4, upperBound: 1914.5, stepPctAtTop: 1.51 } }) },
    { ts: now - HOUR, symbol: "PEPEUSDT", role: "candidate", eligible: false, score: 23, inputs: JSON.stringify({ range: null }) },
    { ts: now - HOUR, symbol: "AVAXUSDT", role: "incumbent", eligible: true, score: 6.3, inputs: JSON.stringify({ range: null }) },
  ];
  const cfg = { symbol: "AVAXUSDT", scanIntervalHours: 6 };
  assert.equal(planFromScan(rows, cfg, now, null).symbol, "ETHUSDT", "best eligible wins");
  assert.equal(planFromScan(rows, cfg, now, "SOLUSDT").symbol, "SOLUSDT", "--to override");
  assert.throws(() => planFromScan(rows, cfg, now, "PEPEUSDT"), /not an eligible/);
  assert.throws(() => planFromScan(rows, cfg, now + 7 * HOUR, null), /run npm run scan/);
  assert.throws(() => planFromScan([], cfg, now, null), /no scan snapshot/);
});
