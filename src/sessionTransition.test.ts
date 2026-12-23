import { test } from "node:test";
import assert from "node:assert/strict";

import { SessionTransitions } from "./sessionTransition.js";

function harness() {
  const calls: string[] = [];
  const transitions = new SessionTransitions<string>({
    installRotationShutdown: () => calls.push("safe-shutdown"),
    rotationAlert: (value) => calls.push(`alert:${value}`),
    stopAll: () => {
      calls.push("stop-all");
    },
    resolveRotation: (value) => calls.push(`resolve:${value}`),
    stop: (reason, restart) => calls.push(`${restart ? "restart" : "stop"}:${reason}`),
  });
  return { transitions, calls };
}

test("a rotation claims the session synchronously and hands off in the safe order", () => {
  const { transitions, calls } = harness();
  assert.equal(transitions.phase, "running");
  assert.equal(transitions.requestRotation("manual"), true);
  assert.equal(transitions.phase, "rotating");
  assert.deepEqual(calls, ["safe-shutdown", "alert:manual", "stop-all", "resolve:manual"]);
  assert.ok(calls.indexOf("safe-shutdown") < calls.indexOf("resolve:manual"));

  assert.equal(transitions.requestRotation("repeat"), false);
  assert.equal(transitions.requestStop("late stop"), false);
  assert.deepEqual(calls, ["safe-shutdown", "alert:manual", "stop-all", "resolve:manual"]);
});

test("rotation handoff waits for asynchronous engine drain", async () => {
  const calls: string[] = [];
  let releaseDrain!: () => void;
  const drain = new Promise<void>((resolve) => {
    releaseDrain = resolve;
  });
  const transitions = new SessionTransitions<string>({
    installRotationShutdown: () => calls.push("safe-shutdown"),
    rotationAlert: (value) => calls.push(`alert:${value}`),
    stopAll: async () => {
      calls.push("stop-all");
      await drain;
    },
    resolveRotation: (value) => calls.push(`resolve:${value}`),
    stop: (reason, restart) => calls.push(`${restart ? "restart" : "stop"}:${reason}`),
  });

  assert.equal(transitions.requestRotation("manual"), true);
  assert.deepEqual(calls, ["safe-shutdown", "alert:manual", "stop-all"]);
  releaseDrain();
  await drain;
  await Promise.resolve();
  assert.deepEqual(calls, ["safe-shutdown", "alert:manual", "stop-all", "resolve:manual"]);
});

test("a stop requested during halt cleanup runs once when cleanup completes", async () => {
  const { transitions, calls } = harness();
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  transitions.markHalting(cleanup);
  assert.equal(transitions.phase, "halting");
  assert.equal(transitions.requestRotation("manual"), false, "rotation must not race halt cleanup");
  assert.equal(transitions.requestStop("web stop"), false);
  assert.equal(transitions.stopQueued, true);
  assert.equal(transitions.phase, "halting");
  assert.deepEqual(calls, [], "stop teardown must not close resources used by halt cleanup");

  finishCleanup();
  await cleanup;
  await Promise.resolve();
  assert.equal(transitions.phase, "stopping");
  assert.deepEqual(calls, ["stop:web stop"]);
});

test("a stop requested during halt cleanup runs when cleanup rejects", async () => {
  const { transitions, calls } = harness();
  let failCleanup!: (error: Error) => void;
  const cleanup = new Promise<void>((_resolve, reject) => {
    failCleanup = reject;
  });
  transitions.markHalting(cleanup);
  assert.equal(transitions.requestStop("SIGTERM"), false);

  failCleanup(new Error("cancel-all exhausted"));
  await assert.rejects(cleanup, /cancel-all exhausted/);
  await Promise.resolve();

  assert.equal(transitions.phase, "stopping");
  assert.deepEqual(calls, ["stop:SIGTERM"]);
});

test("a stop during a halt that nobody marked still runs when its cleanup ends", async () => {
  const calls: string[] = [];
  let finishCleanup!: () => void;
  let cleanup: Promise<void> | null = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  const transitions = new SessionTransitions<string>({
    installRotationShutdown: () => {},
    rotationAlert: () => {},
    stopAll: () => {},
    resolveRotation: () => {},
    stop: (reason, restart) => calls.push(`${restart ? "restart" : "stop"}:${reason}`),
    haltCleanup: () => cleanup,
  });
  assert.equal(transitions.phase, "halting");
  assert.equal(transitions.requestStop("web restart", true), false);
  assert.equal(transitions.requestStop("SIGTERM"), false);
  assert.deepEqual(calls, []);
  const running = cleanup;
  cleanup = null; // the engine reports none as soon as it has finished
  finishCleanup();
  await running;
  await Promise.resolve();
  assert.deepEqual(calls, ["stop:SIGTERM"]);
});

test("two stops queued during halt cleanup run teardown only once", async () => {
  const { transitions, calls } = harness();
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  transitions.markHalting(cleanup);
  assert.equal(transitions.requestStop("SIGINT"), false);
  assert.equal(transitions.requestStop("SIGTERM"), false);
  assert.equal(transitions.stopQueued, true);

  finishCleanup();
  await cleanup;
  await Promise.resolve();

  assert.deepEqual(calls, ["stop:SIGINT"]);
});

test("queued stop intent may downgrade a restart but never upgrade a stop", async () => {
  const run = async (
    first: { reason: string; restart: boolean },
    second: { reason: string; restart: boolean },
  ): Promise<string[]> => {
    const { transitions, calls } = harness();
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    transitions.markHalting(cleanup);
    assert.equal(transitions.requestStop(first.reason, first.restart), false);
    assert.equal(transitions.requestStop(second.reason, second.restart), false);
    finishCleanup();
    await cleanup;
    await Promise.resolve();
    return calls;
  };

  assert.deepEqual(
    await run({ reason: "web restart", restart: true }, { reason: "operator stop", restart: false }),
    ["stop:operator stop"],
    "a later plain stop must downgrade a queued restart",
  );
  assert.deepEqual(
    await run({ reason: "operator stop", restart: false }, { reason: "web restart", restart: true }),
    ["stop:operator stop"],
    "a queued plain stop must never be upgraded to a restart",
  );
});

test("kill remains available during rotation and is reflected in status", () => {
  const { transitions, calls } = harness();
  assert.equal(transitions.requestRotation("stage-b"), true);
  transitions.markHalting();
  assert.equal(transitions.phase, "halting");
  assert.equal(transitions.requestStop("SIGINT"), false);
  assert.equal(transitions.stopQueued, false, "rotation must keep its existing stop refusal");
  assert.deepEqual(calls, ["safe-shutdown", "alert:stage-b", "stop-all", "resolve:stage-b"]);
});

test("a restart is a stop that carries its intent through the halt-cleanup queue", () => {
  const { transitions, calls } = harness();
  assert.equal(transitions.requestStop("web restart", true), true);
  assert.deepEqual(calls, ["restart:web restart"], "the restart intent reaches the hook");

  // Queued behind halt cleanup, the intent must survive the wait — otherwise a
  // restart requested during a halt would come back as a plain stop and the
  // bot would stay down.
  const queued = harness();
  let release!: () => void;
  const cleanup = new Promise<void>((r) => {
    release = r;
  });
  queued.transitions.markHalting(cleanup);
  assert.equal(queued.transitions.requestStop("web restart", true), false);
  assert.equal(queued.transitions.stopQueued, true);
  release();
  return cleanup.then(() => {
    assert.deepEqual(queued.calls, ["restart:web restart"]);
  });
});
