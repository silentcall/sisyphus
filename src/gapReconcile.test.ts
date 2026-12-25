import { test } from "node:test";
import assert from "node:assert/strict";

import { BinanceHaltError } from "./binanceRest.js";
import { GapReconciler } from "./gapReconcile.js";
import type { ReconcileReport } from "./reconcile.js";

const CLEAN: ReconcileReport = {
  ok: true,
  synced: [],
  closedNeverPlaced: [],
  missedFills: [],
  restoredObligations: [],
  unexplained: [],
  unresolved: [],
  inventoryDiscrepancies: [],
  feeGaps: [],
  notes: [],
} as unknown as ReconcileReport;

function setup(outcomes: (Error | ReconcileReport)[]) {
  const calls: string[] = [];
  const alerts: string[] = [];
  const engine = {
    halted: false,
    quarantined: false,
    userStreamGapEpoch: 1 as number | null,
    runExclusive: async <T>(work: () => Promise<T>): Promise<T | undefined> => work(),
    quarantineNow: async () => void calls.push("quarantine"),
    haltNow: async () => void calls.push("halt"),
    processMissedFills: async () => void calls.push("fills"),
    resumeAfterStreamGap: async (epoch: number) => void calls.push(`resume:${epoch}`),
  };
  const gap = new GapReconciler({
    engine,
    reconcile: async () => {
      calls.push("reconcile");
      const next = outcomes.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
    alert: (t) => alerts.push(t),
    onEvent: () => {},
    log: () => {},
  });
  return { gap, engine, calls, alerts };
}

const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

test("a failed reconnect reconcile retries every minute, alerts once, then resumes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gap, calls, alerts } = setup([new Error("timeout"), new Error("timeout"), CLEAN]);
  await gap.run(1);
  t.mock.timers.tick(59_999);
  await settle();
  assert.deepEqual(calls, ["reconcile"]);
  t.mock.timers.tick(1);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(calls, ["reconcile", "reconcile", "reconcile", "resume:1"]);
  assert.equal(alerts.length, 1);
});

test("a retry is dropped once the engine halts, a newer gap opens, or the session stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const change of ["halted", "epoch", "stop"] as const) {
    const { gap, engine, calls } = setup([new Error("timeout"), CLEAN]);
    await gap.run(1);
    if (change === "halted") engine.halted = true;
    if (change === "epoch") engine.userStreamGapEpoch = 2;
    if (change === "stop") gap.stop();
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(calls, ["reconcile"], change);
  }
});

test("an IP ban during the reconnect reconcile hard-halts instead of retrying", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gap, calls } = setup([new BinanceHaltError("418")]);
  await gap.run(1);
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(calls, ["reconcile", "halt"]);
});
