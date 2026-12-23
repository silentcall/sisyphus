import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  executeRotation,
  readRotation,
  RotationStop,
  recordMissedSellCycles,
  inventoryQtyFromOpenSells,
  planFromScan,
  rerangeFromScan,
  rotateRefusalInShadow,
  disposeInventoryCore,
  DisposalPartial,
  WouldMatchDisposal,
  type RotateDeps,
  type RotationPlan,
  type DisposalOps,
} from "./rotate.js";
import { GridStore, type OrderRow } from "./state.js";
import type { ExchangeOrder, ReconcileReport } from "./reconcile.js";
import { parseSymbolFilters, subtractBaseQuantities, type SymbolFilters } from "./exchangeFilters.js";

const HOUR = 3_600_000;

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "rotate-")), "t.db"));
}

function persistOrder(
  store: GridStore,
  row: Omit<OrderRow, "feeQuote" | "feeBase" | "createdAt" | "updatedAt" | "feeUnvalued">,
): void {
  store.recordPendingNew({
    clientOrderId: row.clientOrderId,
    symbol: row.symbol,
    side: row.side,
    generation: row.generation,
    level: row.level,
    price: row.price,
    origQty: row.origQty,
    pairClientOrderId: row.pairClientOrderId,
  });
  if (row.exchangeOrderId !== null) store.ackOrder(row.clientOrderId, row.exchangeOrderId);
  store.applyOrderState({
    clientOrderId: row.clientOrderId,
    exchangeOrderId: row.exchangeOrderId ?? undefined,
    status: row.status,
    executedQty: row.executedQty,
    cummulativeQuoteQty: row.cummulativeQuoteQty,
  });
}

function cleanReport(over: Partial<ReconcileReport> = {}): ReconcileReport {
  return {
    ok: true,
    adopted: [],
    synced: [],
    closedNeverPlaced: [],
    missedFills: [],
    unexplained: [],
    feeGaps: [],
    restoredObligations: [],
    inventoryDiscrepancies: [],
    notes: [],
    unresolved: [],
    ...over,
  };
}

function plan(over: Partial<RotationPlan> = {}): RotationPlan {
  return {
    kind: "rotate",
    origin: "manual",
    fromSymbol: "AVAXUSDT",
    toSymbol: "SOLUSDT",
    lowerBound: 72.6,
    upperBound: 78.98,
    disposeQty: "0",
    disposeAuthorized: false,
    scanTs: 1000,
    createdAt: 2000,
    ...over,
  };
}

function ownershipOrder(over: Partial<ExchangeOrder> & { clientOrderId: string }): ExchangeOrder {
  return {
    orderId: 900,
    symbol: "AVAXUSDT",
    side: "BUY",
    price: "35",
    origQty: "1",
    executedQty: "0",
    cummulativeQuoteQty: "0",
    status: "NEW",
    ...over,
    clientOrderId: over.clientOrderId,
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
    environment: "testnet",
    heartbeatFresh: () => false,
    inventoryBeforeFlatten: () => ({ openSellQty: 0, costQuote: 0 }),
    maxRotateInventoryQuote: 100,
    openOrdersForOwnership: async () => [],
    cancelAllOpen: async (s) => {
      calls.push(`cancel:${s}`);
      return 3;
    },
    reconcileOldSymbol: async (s) => {
      calls.push(`reconcile:${s}`);
      return cleanReport();
    },
    disposeInventory: async (s, q) => {
      calls.push(`dispose:${s}:${q}`);
    },
    writeConfigPatch: (p) => {
      calls.push(`config:${p.symbol}:${p.lowerBound}:${p.upperBound}`);
    },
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
      cancelAllOpen: async (_s) => {
        if (failAt === "cancel") throw boom;
        return 1;
      },
      reconcileOldSymbol: async (_s) => {
        if (failAt === "reconcile") throw boom;
        return cleanReport();
      },
      writeConfigPatch: () => {
        if (failAt === "config") throw boom;
      },
    });
    await assert.rejects(executeRotation(failing, plan()), boom, `must throw at ${failAt}`);
    const mid = readRotation(store);
    assert.ok(mid !== null, `state preserved after crash at ${failAt}`);

    // Second run with healthy deps must finish from where it stopped.
    const healthy = fakeDeps(store);
    await executeRotation(healthy);
    assert.equal(readRotation(store), null, `cleared after resume from ${failAt}`);
    // Steps completed before the crash are NOT repeated on resume.
    if (failAt === "reconcile")
      assert.deepEqual(
        healthy.calls.filter((c) => c.startsWith("cancel")),
        [],
      );
    if (failAt === "config")
      assert.deepEqual(
        healthy.calls.filter((c) => c.startsWith("reconcile")),
        [],
      );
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

test("rotation refuses a foreign open order before cancel-all", async () => {
  const store = freshStore();
  const d = fakeDeps(store, {
    openOrdersForOwnership: async () => [ownershipOrder({ clientOrderId: "g99_B_L2_looks-owned" })],
  });

  await assert.rejects(
    executeRotation(d, plan()),
    (e: unknown) => e instanceof RotationStop && /unexplained.*g99_B_L2_looks-owned/i.test(e.message),
  );
  assert.deepEqual(d.calls, [], "foreign orders are detected before any cancel or reconcile mutation");
  assert.equal(readRotation(store)?.state, "ENGINE_STOPPED");
  store.close();
});

test("an authorized live rotation disposal does not trip the foreign-order refusal", async () => {
  const store = freshStore();
  store.recordPendingDisposal({
    clientOrderId: "arbitrary-live-disposal-id",
    planId: "2000:AVAXUSDT:SOLUSDT",
    symbol: "AVAXUSDT",
    qty: "1",
    price: "35",
  });
  const d = fakeDeps(store, {
    openOrdersForOwnership: async () => [
      ownershipOrder({
        clientOrderId: "arbitrary-live-disposal-id",
        side: "SELL",
      }),
    ],
  });

  await executeRotation(d, plan());
  assert.equal(store.getAuthorizedOrder("arbitrary-live-disposal-id")?.kind, "disposal");
  assert.deepEqual(d.calls.slice(0, 2), ["cancel:AVAXUSDT", "reconcile:AVAXUSDT"]);
  store.close();
});

test("regression: a reused clientOrderId from a settled local order is unexplained before rotate cancel-all", async () => {
  const store = freshStore();
  persistOrder(store, {
    clientOrderId: "g1_B_L2_reusable",
    exchangeOrderId: 44,
    symbol: "AVAXUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "35",
    origQty: "1",
    executedQty: "1",
    cummulativeQuoteQty: "35",
    status: "FILLED",
    pairClientOrderId: "g1_S_L3_settled",
  });
  const d = fakeDeps(store, {
    openOrdersForOwnership: async () => [
      ownershipOrder({
        clientOrderId: "g1_B_L2_reusable",
        orderId: 99,
      }),
    ],
  });

  await assert.rejects(
    executeRotation(d, plan()),
    (error: unknown) =>
      error instanceof RotationStop &&
      /g1_B_L2_reusable.*terminal.*orderId local=44 exchange=99/i.test(error.message),
  );
  assert.deepEqual(d.calls, [], "the symbol-wide cancel must not run for a reused historical id");
  store.close();
});

test("rotation-created missed SELL cycles inherit unvalued fees", () => {
  const store = freshStore();
  store.recordPendingNew({
    clientOrderId: "g1_B_L3_unvalued_rotate",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 3,
    price: "53000.00",
    origQty: "0.00020",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L3_unvalued_rotate",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.60",
  });
  store.recordPendingNew({
    clientOrderId: "g1_S_L4_unvalued_rotate",
    symbol: "BTCUSDT",
    side: "SELL",
    generation: 1,
    level: 4,
    price: "54000.00",
    origQty: "0.00020",
    pairClientOrderId: "g1_B_L3_unvalued_rotate",
  });
  store.applyTrade({
    symbol: "BTCUSDT",
    tradeId: 881,
    clientOrderId: "g1_S_L4_unvalued_rotate",
    feeAsset: "BNB",
    feeRaw: 0.00001,
    feeQuote: 0,
    feeBase: 0,
    feeUnvalued: true,
    now: 2,
  });
  store.applyOrderState({
    clientOrderId: "g1_S_L4_unvalued_rotate",
    status: "FILLED",
    executedQty: "0.00020",
    cummulativeQuoteQty: "10.80",
  });

  recordMissedSellCycles(store, ["g1_S_L4_unvalued_rotate"], 3, "testnet");

  assert.equal(store.allCycles()[0]!.unvalued, 1);
  assert.deepEqual(store.realizedSince(0), { pnlQuote: 0, cycles: 0 });
  store.close();
});

test("rotation refuses before flatten when held inventory exceeds the cap without disposal authorization", async () => {
  const store = freshStore();
  const d = Object.assign(fakeDeps(store), {
    maxRotateInventoryQuote: 10,
    inventoryBeforeFlatten: () => ({ openSellQty: 2, costQuote: 25 }),
  });

  await assert.rejects(
    executeRotation(d, plan()),
    (e: unknown) => e instanceof RotationStop && e.message.includes("npm run rotate -- --dispose"),
  );
  assert.equal(readRotation(store)?.state, "ENGINE_STOPPED");
  assert.deepEqual(d.calls, [], "protective SELLs must remain open");
  store.close();
});

test("authorized resume captures protective SELL inventory before flatten and disposes it", async () => {
  const store = freshStore();
  const d = Object.assign(fakeDeps(store), {
    maxRotateInventoryQuote: 10,
    inventoryBeforeFlatten: () => ({ openSellQty: 2, costQuote: 25 }),
  });

  await executeRotation(d, plan({ disposeAuthorized: true }));
  assert.deepEqual(d.calls, [
    "cancel:AVAXUSDT",
    "reconcile:AVAXUSDT",
    "dispose:AVAXUSDT:2",
    "config:SOLUSDT:72.6:78.98",
  ]);
  store.close();
});

test("an open imported SELL stops every plan kind before cancel-all; one gone from the exchange does not", async () => {
  for (const over of [
    { kind: "rerange", toSymbol: "AVAXUSDT" },
    { kind: "rotate" },
    { disposeAuthorized: true },
  ] as const) {
    const store = freshStore();
    persistOrder(store, {
      clientOrderId: "manual-sell-1",
      exchangeOrderId: 900,
      symbol: "AVAXUSDT",
      side: "SELL",
      generation: 0,
      level: 0,
      price: "35",
      origQty: "1",
      executedQty: "0",
      cummulativeQuoteQty: "0",
      status: "NEW",
      pairClientOrderId: null,
    });
    const open = [ownershipOrder({ clientOrderId: "manual-sell-1", side: "SELL" })];
    const d = fakeDeps(store, { openOrdersForOwnership: async () => open });
    await assert.rejects(
      executeRotation(d, plan(over)),
      (e: unknown) => e instanceof RotationStop && /imported sell.*manual-sell-1/.test(e.message),
    );
    assert.deepEqual(d.calls, [], "the imported SELL must stay open");
    open.length = 0;
    await executeRotation(d);
    assert.equal(d.calls[0], "cancel:AVAXUSDT", "once it filled, the plan resumes");
    store.close();
  }
});

test("reconcile mismatch is a hard stop at FLATTENED — never proceeds to config", async () => {
  const store = freshStore();
  const d = fakeDeps(store, {
    reconcileOldSymbol: async () => cleanReport({ ok: false, unresolved: ["ghost order"] }),
  });
  await assert.rejects(executeRotation(d, plan()), /unrepairable/);
  assert.equal(readRotation(store)?.state, "FLATTENED");
  assert.deepEqual(
    d.calls.filter((c) => c.startsWith("config")),
    [],
  );
  store.close();
});

test("RERANGE (13.3): same machine, same symbol, new bounds; its own dwell clock and event kind", async () => {
  const store = freshStore();
  const d = fakeDeps(store);
  await executeRotation(d, plan({ kind: "rerange", toSymbol: "AVAXUSDT", lowerBound: 6.1, upperBound: 6.9 }));
  assert.deepEqual(d.calls, ["cancel:AVAXUSDT", "reconcile:AVAXUSDT", "config:AVAXUSDT:6.1:6.9"]);
  assert.equal(readRotation(store), null, "state cleared");
  assert.equal(store.getMeta("lastRerangeAt"), "5000", "re-range stamps ITS OWN dwell clock");
  assert.equal(store.getMeta("lastRotationAt"), undefined, "the rotation dwell clock is untouched");
  const ev = store.recentEvents(1)[0]!;
  assert.equal(ev.kind, "rerange", "its own event kind — never consumes the R4 rotation budget");
  assert.ok(ev.message.startsWith("[manual]"), ev.message);
  store.close();
});

test("rotation events are origin-tagged (issue #4): stage_b consumes budget, manual does not", async () => {
  const store = freshStore();
  await executeRotation(fakeDeps(store), plan({ origin: "stage_b" }));
  const ev = store.recentEvents(1)[0]!;
  assert.equal(ev.kind, "rotation");
  assert.ok(ev.message.startsWith("[stage_b]"), ev.message);
  store.close();
});

test("a plan persisted before kind/origin existed resumes as a manual full rotation", async () => {
  const store = freshStore();
  // Simulate a mid-flight plan written by the previous version (no kind/origin).
  const legacy = { ...plan() } as Record<string, unknown>;
  delete legacy["kind"];
  delete legacy["origin"];
  store.setMeta("rotationState", "FLATTENED");
  store.setMeta("rotationPlan", JSON.stringify(legacy));

  const resumed = readRotation(store);
  assert.equal(resumed?.plan.kind, "rotate");
  assert.equal(resumed?.plan.origin, "manual");

  const d = fakeDeps(store);
  await executeRotation(d);
  assert.equal(store.getMeta("lastRotationAt"), "5000");
  assert.ok(store.recentEvents(1)[0]!.message.startsWith("[manual]"));
  store.close();
});

test("missed BUY fill joins the disposal; unauthorized disposal stops resumably", async () => {
  const store = freshStore();
  const withBuy = fakeDeps(store, {
    reconcileOldSymbol: async () =>
      cleanReport({
        missedFills: [
          {
            clientOrderId: "g2_B_L5_x",
            side: "BUY",
            level: 5,
            generation: 2,
            executedQty: "1.55",
            cummulativeQuoteQty: "9.9",
            finalStatus: "FILLED",
          },
        ],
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

test("bug fix: a DisposalPartial persists the TRUE remainder — resume never resubmits the original amount", async () => {
  const store = freshStore();
  const withBuy = fakeDeps(store, {
    reconcileOldSymbol: async () =>
      cleanReport({
        missedFills: [
          {
            clientOrderId: "g2_B_L5_x",
            side: "BUY",
            level: 5,
            generation: 2,
            executedQty: "2.00",
            cummulativeQuoteQty: "12.7",
            finalStatus: "FILLED",
          },
        ],
      }),
  });
  await assert.rejects(executeRotation(withBuy, plan()), RotationStop);
  const afterReconcile = readRotation(store);
  assert.equal(afterReconcile?.plan.disposeQty, "2");

  // Authorize; disposal itself only manages to sell part of it before exhausting its attempts.
  const partial = fakeDeps(store, {
    disposeInventory: async (s, q) => {
      partial.calls.push(`dispose:${s}:${q}`);
      throw new DisposalPartial(
        "0.8",
        "disposal incomplete after 4 maker attempts: sold 1.2, 0.8 still held",
      );
    },
  });
  store.setMeta("rotationPlan", JSON.stringify({ ...afterReconcile!.plan, disposeAuthorized: true }));
  await assert.rejects(executeRotation(partial), RotationStop);
  assert.deepEqual(partial.calls, ["dispose:AVAXUSDT:2"]);
  const afterPartial = readRotation(store);
  assert.equal(afterPartial?.state, "RECONCILED", "not yet DISPOSED");
  assert.equal(
    afterPartial?.plan.disposeQty,
    "0.8",
    "the plan now holds the TRUE remainder, not the original 2.00",
  );

  // Resume: must submit only the remainder.
  const finishing = fakeDeps(store);
  await executeRotation(finishing);
  assert.deepEqual(finishing.calls, ["dispose:AVAXUSDT:0.8", "config:SOLUSDT:72.6:78.98"]);
  store.close();
});

test("investigation: a crash after disposal placement must not resubmit the original quantity", async () => {
  const store = freshStore();
  let placements = 0;
  const exchange = new Map<string, { status: string; executedQty: string }>();
  const crashing = fakeOps(20);
  crashing.placeMakerSell = async (_symbol, qty, _price, clientOrderId) => {
    placements++;
    exchange.set(clientOrderId, { status: "FILLED", executedQty: qty });
    throw new Error("simulated SIGKILL after maker disposal placement");
  };
  crashing.queryOrder = async (_symbol, clientOrderId) => exchange.get(clientOrderId) ?? null;

  await assert.rejects(
    disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, crashing, () => {}, {
      store,
      planId: "plan-1",
    }),
    /simulated SIGKILL/,
  );
  assert.equal(store.disposalsForPlan("plan-1")[0]!.status, "PENDING_NEW");

  const resumed = fakeOps(20);
  resumed.placeMakerSell = async () => {
    placements++;
  };
  resumed.queryOrder = async (_symbol, clientOrderId) => exchange.get(clientOrderId) ?? null;
  await disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, resumed, () => {}, {
    store,
    planId: "plan-1",
  });

  assert.equal(
    placements,
    1,
    "resume must reconcile the durable maker disposal instead of placing the original quantity again",
  );
  assert.equal(store.disposalsForPlan("plan-1")[0]!.status, "FILLED");
  store.close();
});

test("bug fix: an outstanding PENDING_PAIR is folded into disposal, never carried to the new symbol", async () => {
  const store = freshStore();
  // Inventory bought (10 quote) whose paired SELL never placed — before this
  // fix, this row would sit in pending_pairs forever with no symbol tag, and
  // the NEXT engine session (now on SOLUSDT) would retry it there.
  store.addPendingPair({
    originClientOrderId: "g2_B_L5_ghost",
    symbol: "AVAXUSDT",
    side: "SELL",
    level: 6,
    generation: 2,
    qty: "1.55",
    dustQty: "0.005",
    costBasisQuote: 10,
    createdAt: 1000,
  });
  const d = fakeDeps(store);
  await assert.rejects(
    executeRotation(d, plan()),
    RotationStop,
    "unauthorized disposal must stop the machine",
  );
  const mid = readRotation(store);
  assert.equal(mid?.state, "RECONCILED");
  assert.equal(mid?.plan.disposeQty, "1.55", "the pending pair's qty joined disposal");
  assert.equal(store.pendingPairs("AVAXUSDT").length, 0, "cleared — never left to leak into the next symbol");
  const dust = store.inventoryAdjustments("AVAXUSDT")[0]!;
  assert.equal(dust.kind, "DUST");
  assert.equal(dust.qty, "0.005");
  assert.ok(dust.costBasisQuote > 0, "the dust keeps its prorated cost basis");

  const authorized = fakeDeps(store);
  store.setMeta("rotationPlan", JSON.stringify({ ...mid!.plan, disposeAuthorized: true }));
  await executeRotation(authorized);
  assert.deepEqual(authorized.calls, ["dispose:AVAXUSDT:1.55", "config:SOLUSDT:72.6:78.98"]);
  store.close();
});

test("bug fix: a partially-filled SELL canceled by flatten prorates its cycle and joins the remainder to disposal", async () => {
  const store = freshStore();
  const buy: Omit<OrderRow, "feeQuote" | "feeBase" | "createdAt" | "updatedAt"> = {
    clientOrderId: "g2_B_L5_b",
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
    pairClientOrderId: "g2_S_L6_s",
  };
  // Only half of the resting sell filled before flatten canceled the rest.
  const sell = {
    ...buy,
    clientOrderId: "g2_S_L6_s",
    side: "SELL" as const,
    level: 6,
    price: "6.436",
    origQty: "1.56",
    executedQty: "0.78",
    cummulativeQuoteQty: "5.02",
    status: "CANCELED" as const,
    pairClientOrderId: "g2_B_L5_b",
  };
  persistOrder(store, buy);
  persistOrder(store, sell);

  const d = fakeDeps(store, {
    reconcileOldSymbol: async () =>
      cleanReport({
        missedFills: [
          {
            clientOrderId: "g2_S_L6_s",
            side: "SELL",
            level: 6,
            generation: 2,
            executedQty: "0.78",
            cummulativeQuoteQty: "5.02",
            finalStatus: "CANCELED",
          },
        ],
      }),
  });
  await assert.rejects(executeRotation(d, plan()), RotationStop);
  const mid = readRotation(store);
  assert.equal(mid?.plan.disposeQty, "0.78", "the unsold half joins disposal, not lost");

  const { pnlQuote, cycles } = store.realizedSince(0);
  assert.equal(cycles, 1, "a cycle was recorded for the executed half");
  const expectedCost = 9.95 * (0.78 / 1.56); // proportional, NOT the full buy cost
  assert.ok(Math.abs(pnlQuote - (5.02 - expectedCost)) < 1e-9, `pnl was ${pnlQuote}`);
  store.close();
});

test("missed SELL fill records its cycle exactly once (duplicate-guarded)", () => {
  const store = freshStore();
  const buy: Omit<OrderRow, "feeQuote" | "feeBase" | "createdAt" | "updatedAt"> = {
    clientOrderId: "g2_B_L5_b",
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
    pairClientOrderId: "g2_S_L6_s",
  };
  const sell = {
    ...buy,
    clientOrderId: "g2_S_L6_s",
    side: "SELL" as const,
    level: 6,
    price: "6.436",
    cummulativeQuoteQty: "10.04",
    pairClientOrderId: "g2_B_L5_b",
  };
  persistOrder(store, buy);
  persistOrder(store, sell);
  assert.deepEqual(recordMissedSellCycles(store, ["g2_S_L6_s"], 9000, "testnet"), {
    recorded: 1,
    strandedQty: 0,
  });
  assert.deepEqual(
    recordMissedSellCycles(store, ["g2_S_L6_s"], 9001, "testnet"),
    { recorded: 0, strandedQty: 0 },
    "second pass records nothing",
  );
  const c = store.allCycles()[0]!;
  assert.ok(Math.abs(c.pnlQuote - (10.04 - 9.95)) < 1e-9);
  store.close();
});

test("inventoryQtyFromOpenSells sums remaining sell qty only", () => {
  const row = (side: "BUY" | "SELL", orig: string, exec: string): OrderRow => ({
    clientOrderId: "x",
    exchangeOrderId: 1,
    symbol: "A",
    side,
    generation: 1,
    level: 0,
    price: "1",
    origQty: orig,
    executedQty: exec,
    cummulativeQuoteQty: "0",
    status: "NEW",
    pairClientOrderId: null,
    feeQuote: 0,
    feeBase: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  assert.equal(
    inventoryQtyFromOpenSells([row("SELL", "1.5", "0.5"), row("SELL", "2", "0"), row("BUY", "9", "0")]),
    3,
  );
});

// ---------------------------------------------------------------------------
// disposeInventoryCore (bug fix #4: cumulative-executed tracking, never
// trusting a cancel race's -2011 as proof of a fill)
// ---------------------------------------------------------------------------

const DISPOSAL_FILTERS: SymbolFilters = parseSymbolFilters({
  symbol: "AVAXUSDT",
  baseAsset: "AVAX",
  quoteAsset: "USDT",
  filters: [
    { filterType: "PRICE_FILTER", minPrice: "0.001", maxPrice: "1000000", tickSize: "0.001" },
    { filterType: "LOT_SIZE", minQty: "0.01", maxQty: "9000", stepSize: "0.01" },
    { filterType: "NOTIONAL", minNotional: "5.00" },
  ],
});

/** Minimal DisposalOps with instant sleep and deterministic client order IDs;
 *  each test overrides queryOrder/cancelOrder/placeMakerSell as needed. */
function fakeOps(bid = 20): DisposalOps {
  let n = 0;
  return {
    bidPrice: async () => bid,
    placeMakerSell: async () => {},
    queryOrder: async () => ({ status: "FILLED", executedQty: "0" }),
    cancelOrder: async () => {},
    sleep: async () => {}, // instant in tests
    nowFn: () => n++,
  };
}

/** queryOrder that stays "resting" (null → poll continues) for the first
 *  `pollsBeforeAnswer` calls within EACH attempt, then answers from `answers`
 *  (one entry per attempt, in order) as the post-cancel verification. */
function pollThenAnswer(answers: readonly { status: string; executedQty: string }[], pollsBeforeAnswer = 10) {
  let pollsThisAttempt = 0;
  let attemptIdx = 0;
  return async (): Promise<{ status: string; executedQty: string } | null> => {
    if (pollsThisAttempt < pollsBeforeAnswer) {
      pollsThisAttempt++;
      return null;
    }
    pollsThisAttempt = 0;
    return answers[attemptIdx++] ?? { status: "CANCELED", executedQty: "0" };
  };
}

test("bug fix: disposal tracks CUMULATIVE executed qty — a partial fill is never resold on the next attempt", async () => {
  const ops = fakeOps(20); // bid high enough that the 0.4 remainder clears minNotional
  ops.queryOrder = pollThenAnswer([
    { status: "CANCELED", executedQty: "0.60" }, // attempt 1: 0.60 of 1.00 filled before cancel
    { status: "CANCELED", executedQty: "0.00" }, // attempt 2 (target now 0.40): nothing fills
    { status: "CANCELED", executedQty: "0.00" }, // attempt 3
    { status: "CANCELED", executedQty: "0.00" }, // attempt 4 — exhausted
  ]);
  const out: string[] = [];
  await assert.rejects(
    disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, ops, (l) => out.push(l)),
    (e: unknown) => {
      assert.ok(e instanceof DisposalPartial);
      assert.equal(
        (e as DisposalPartial).remainingQty,
        "0.40",
        `expected 0.40 remaining, got ${(e as DisposalPartial).remainingQty}`,
      );
      return true;
    },
  );
  // Attempt 1 legitimately offers the full 1.00 (nothing executed yet); every
  // attempt AFTER that must submit only the REMAINDER (0.40), never resubmit
  // the original 1.00 again — the exact defect finding #4 describes.
  assert.equal(
    out.filter((l) => l.includes("SELL 1.00 @")).length,
    1,
    "the full amount is offered exactly once",
  );
  assert.equal(
    out.filter((l) => l.includes("SELL 0.40 @")).length,
    3,
    "every subsequent attempt targets the remainder",
  );
});

test("maker disposal converts an unsellable sub-step remainder into tracked DUST", async () => {
  const store = freshStore();
  const ops = fakeOps(20);
  ops.queryOrder = async (_symbol, clientOrderId) => ({
    status: "FILLED",
    executedQty: store.getDisposal(clientOrderId)?.qty ?? "0",
  });
  await disposeInventoryCore("AVAXUSDT", "1.005", DISPOSAL_FILTERS, ops, () => {}, {
    store,
    planId: "dust-plan",
  });
  const dust = store.inventoryAdjustments("AVAXUSDT");
  assert.equal(dust.length, 1);
  assert.equal(dust[0]!.kind, "DUST");
  assert.equal(Number(dust[0]!.qty), 0.005);
  store.close();
});

test('sub-step dust below 1e-6 is persisted as a parseable decimal, not "1e-7"', async () => {
  // A step this fine makes the sub-step remainder small enough that
  // String(number) switches to exponential notation — which toUnits rejects,
  // so the row would throw on every later read.
  const fine: SymbolFilters = parseSymbolFilters({
    symbol: "AVAXUSDT",
    baseAsset: "AVAX",
    quoteAsset: "USDT",
    filters: [
      { filterType: "PRICE_FILTER", minPrice: "0.001", maxPrice: "1000000", tickSize: "0.001" },
      { filterType: "LOT_SIZE", minQty: "0.000001", maxQty: "9000", stepSize: "0.000001" },
      { filterType: "NOTIONAL", minNotional: "5.00" },
    ],
  });
  const store = freshStore();
  const ops = fakeOps(20);
  ops.queryOrder = async (_symbol, clientOrderId) => ({
    status: "FILLED",
    executedQty: store.getDisposal(clientOrderId)?.qty ?? "0",
  });

  await disposeInventoryCore("AVAXUSDT", "1.0000001", fine, ops, () => {}, {
    store,
    planId: "fine-dust-plan",
  });

  const dust = store.inventoryAdjustments("AVAXUSDT");
  assert.equal(dust.length, 1);
  assert.equal(dust[0]!.qty, "0.0000001");
  assert.ok(!dust[0]!.qty.includes("e"), "exponential notation would be unparseable on read back");
  // The stored value must survive a round trip through the decimal helpers.
  assert.equal(subtractBaseQuantities(dust[0]!.qty, "0"), "0.0000001");
  store.close();
});

test("bug fix: a cancel race is always re-verified via queryOrder, never assumed filled from the cancel response alone", async () => {
  const ops = fakeOps(50); // bid high enough that the 0.20 remainder is never dust
  const answer = pollThenAnswer([{ status: "CANCELED", executedQty: "0.30" }]);
  let verified = false;
  ops.queryOrder = async () => {
    const a = await answer();
    if (a !== null) verified = true;
    return a;
  };
  ops.cancelOrder = async () => {}; // Binance -2011 equivalent: the cancel itself proves nothing
  const out: string[] = [];
  await assert.rejects(
    disposeInventoryCore("AVAXUSDT", "0.50", DISPOSAL_FILTERS, ops, (l) => out.push(l)),
    (e: unknown) => {
      assert.ok(e instanceof DisposalPartial);
      assert.equal(
        (e as DisposalPartial).remainingQty,
        "0.20",
        "reflects the QUERIED truth, not an assumption",
      );
      return true;
    },
  );
  assert.ok(verified, "queryOrder must be consulted after every cancel, never skipped");
});

test("disposal: a fully successful attempt returns cleanly with no DisposalPartial", async () => {
  const ops = fakeOps(20);
  ops.queryOrder = async () => ({ status: "FILLED", executedQty: "1.00" }); // fills on the very first poll
  const out: string[] = [];
  await disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, ops, (l) => out.push(l));
  assert.ok(
    out.some((l) => l.includes("SELL 1.00 @")),
    out.join("|"),
  );
});

test("disposal: a would-match reprice on one attempt does not lose the target quantity", async () => {
  const ops = fakeOps(20);
  let placements = 0;
  ops.placeMakerSell = async () => {
    placements++;
    if (placements === 1) throw new WouldMatchDisposal(); // book moved; must retry, not give up
  };
  ops.queryOrder = async () => ({ status: "FILLED", executedQty: "1.00" });
  const out: string[] = [];
  await disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, ops, (l) => out.push(l));
  assert.ok(
    out.some((l) => l.includes("SELL 1.00 @")),
    out.join("|"),
  );
  assert.ok(placements >= 2, "a would-match reprice must retry, not abandon disposal");
});

test("disposal: a dust remainder stops cleanly instead of retrying forever", async () => {
  const ops = fakeOps(6.5); // 0.30 * 6.5 = 1.95, below minNotional 5.00 — dust
  ops.queryOrder = async () => ({ status: "FILLED", executedQty: "0.70" });
  const out: string[] = [];
  await disposeInventoryCore("AVAXUSDT", "1.00", DISPOSAL_FILTERS, ops, (l) => out.push(l));
  assert.ok(
    out.some((l) => l.includes("dust")),
    out.join("|"),
  );
});

test("rerangeFromScan (13.3): incumbent's fresh range, rejects stale/missing/underivable", () => {
  const now = 100 * HOUR;
  const range = { lowerBound: 8.05, upperBound: 8.67, stepPctAtTop: 0.72 };
  const rows = [
    { ts: now - HOUR, symbol: "LINKUSDT", role: "incumbent", inputs: JSON.stringify({ range }) },
    {
      ts: now - HOUR,
      symbol: "SOLUSDT",
      role: "candidate",
      inputs: JSON.stringify({ range: { lowerBound: 1, upperBound: 2, stepPctAtTop: 1 } }),
    },
  ];
  const cfg = { symbol: "LINKUSDT", scanIntervalHours: 6 };
  assert.deepEqual(rerangeFromScan(rows, cfg, now), range);
  assert.throws(() => rerangeFromScan(rows, cfg, now + 7 * HOUR), /run npm run scan/);
  assert.throws(() => rerangeFromScan(rows, { ...cfg, symbol: "ETHUSDT" }, now), /no incumbent row/);
  assert.throws(
    () =>
      rerangeFromScan(
        [{ ts: now, symbol: "LINKUSDT", role: "incumbent", inputs: JSON.stringify({ range: null }) }],
        cfg,
        now,
      ),
    /no target/,
  );
  assert.throws(() => rerangeFromScan([], cfg, now), /no scan snapshot/);
});

test("planFromScan: picks best eligible, honors --to, rejects stale scans", () => {
  const now = 100 * HOUR;
  const rows = [
    {
      ts: now - HOUR,
      symbol: "SOLUSDT",
      role: "candidate",
      eligible: true,
      score: 4.3,
      inputs: JSON.stringify({ range: { lowerBound: 72.6, upperBound: 78.98, stepPctAtTop: 0.81 } }),
    },
    {
      ts: now - HOUR,
      symbol: "ETHUSDT",
      role: "candidate",
      eligible: true,
      score: 6.8,
      inputs: JSON.stringify({ range: { lowerBound: 1625.4, upperBound: 1914.5, stepPctAtTop: 1.51 } }),
    },
    {
      ts: now - HOUR,
      symbol: "PEPEUSDT",
      role: "candidate",
      eligible: false,
      score: 23,
      inputs: JSON.stringify({ range: null }),
    },
    {
      ts: now - HOUR,
      symbol: "AVAXUSDT",
      role: "incumbent",
      eligible: true,
      score: 6.3,
      inputs: JSON.stringify({ range: null }),
    },
  ];
  const cfg = { symbol: "AVAXUSDT", scanIntervalHours: 6 };
  assert.equal(planFromScan(rows, cfg, now, null).symbol, "ETHUSDT", "best eligible wins");
  assert.equal(planFromScan(rows, cfg, now, "SOLUSDT").symbol, "SOLUSDT", "--to override");
  assert.throws(() => planFromScan(rows, cfg, now, "PEPEUSDT"), /not an eligible/);
  assert.throws(() => planFromScan(rows, cfg, now + 7 * HOUR, null), /run npm run scan/);
  assert.throws(() => planFromScan([], cfg, now, null), /no scan snapshot/);
});

test("the rotate CLI refuses in shadow mode before loading a key or resuming a plan, as the engine does", () => {
  assert.equal(rotateRefusalInShadow({ shadowMode: false }), null);
  assert.match(rotateRefusalInShadow({ shadowMode: true }) ?? "", /shadow mode cannot rotate/);
  const src = readFileSync("src/rotate.ts", "utf8");
  const main = src.slice(src.indexOf("async function main(): Promise<void> {"));
  const refuseAt = main.indexOf("rotateRefusalInShadow(config)");
  assert.ok(refuseAt !== -1, "main checks shadow mode");
  for (const later of ["loadCredentials(", "acquireDatabaseLock(", "readRotation(store)"]) {
    const at = main.indexOf(later);
    assert.ok(at !== -1 && refuseAt < at, `the refusal precedes ${later}`);
  }
});

test("a re-range keeps held coin: no cap, no disposal, and every obligation crosses (Amendment 2026-12-23)", async () => {
  const lot = {
    originClientOrderId: "g2_B_L5_held",
    symbol: "AVAXUSDT",
    side: "SELL" as const,
    level: 6,
    generation: 2,
    qty: "1.55",
    dustQty: "0.005",
    costBasisQuote: 10,
    createdAt: 1000,
  };
  const target = { kind: "rerange" as const, toSymbol: "AVAXUSDT", lowerBound: 6.1, upperBound: 6.9 };
  const store = freshStore();
  store.addPendingPair(lot);
  const d = fakeDeps(store, {
    maxRotateInventoryQuote: 5,
    inventoryBeforeFlatten: () => ({ openSellQty: 1.55, costQuote: 10 }),
  });
  await executeRotation(d, plan({ ...target, disposeQty: "1.55" }));
  assert.deepEqual(d.calls, ["cancel:AVAXUSDT", "reconcile:AVAXUSDT", "config:AVAXUSDT:6.1:6.9"]);
  assert.equal(readRotation(store), null);
  assert.deepEqual(
    store.pendingPairs("AVAXUSDT").map((p) => [p.qty, p.dustQty, p.costBasisQuote]),
    [["1.55", "0.005", 10]],
  );
  store.close();

  const sold = freshStore();
  sold.addPendingPair(lot);
  const authorized = fakeDeps(sold);
  await executeRotation(authorized, plan({ ...target, disposeAuthorized: true }));
  assert.ok(authorized.calls.includes("dispose:AVAXUSDT:1.55"), "authorized disposal still sells");
  sold.close();
});
