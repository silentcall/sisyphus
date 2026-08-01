import { test } from "node:test";
import assert from "node:assert/strict";

import { SessionTransitions } from "./sessionTransition.js";

function harness() {
  const calls: string[] = [];
  const transitions = new SessionTransitions<string>({
    installRotationShutdown: () => calls.push("safe-shutdown"),
    rotationAlert: (value) => calls.push(`alert:${value}`),
    stopAll: () => calls.push("stop-all"),
    resolveRotation: (value) => calls.push(`resolve:${value}`),
    stop: (reason) => calls.push(`stop:${reason}`),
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

test("halting never takes the latch, blocks a later rotation, and still permits stop", () => {
  const { transitions, calls } = harness();
  transitions.markHalting();
  assert.equal(transitions.phase, "halting");
  assert.equal(transitions.requestRotation("manual"), false, "rotation must not race halt cleanup");
  transitions.markHalting();
  assert.equal(transitions.requestStop("web stop"), true);
  assert.equal(transitions.phase, "stopping");
  assert.deepEqual(calls, ["stop:web stop"]);
});

test("kill remains available during rotation and is reflected in status", () => {
  const { transitions, calls } = harness();
  assert.equal(transitions.requestRotation("stage-b"), true);
  transitions.markHalting();
  assert.equal(transitions.phase, "halting");
  assert.deepEqual(calls, ["safe-shutdown", "alert:stage-b", "stop-all", "resolve:stage-b"]);
});
