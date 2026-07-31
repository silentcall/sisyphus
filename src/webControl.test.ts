import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ActionLimiter,
  ConfirmStore,
  runControlAction,
  validateConfigPatch,
  ACTION_WINDOW_MS,
  CONFIG_EDITABLE_KEYS,
  CONFIRM_TTL_MS,
  MAX_ACTIONS,
  type ControlDeps,
} from "./webControl.js";
import { buildConfig } from "./config.js";
import { GridStore } from "./state.js";

const NOW = Date.UTC(2026, 7, 1, 9, 0, 0);
const SESSION = "session-hash-a";

const BASE_RAW: Record<string, unknown> = {
  symbol: "LINKUSDT",
  useTestnet: true,
  // BNB discount: at the default 0.1%/side this range would fail startup's own
  // 4x-fee spacing rule, and a fixture that cannot load proves nothing.
  feePctPerSide: 0.00075,
  lowerBound: 8.045,
  upperBound: 8.673,
  numGrids: 10,
  quotePerOrder: 12,
  totalQuoteCapital: 120,
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
};

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-webctl-")), "test.db"));
}

interface Harness {
  deps: ControlDeps;
  store: GridStore;
  written: string[];
  alerts: string[];
  killed: string[];
  stopped: string[];
  rotations: { kind: string; toSymbol: string }[];
}

function harness(over: Partial<ControlDeps> = {}): Harness {
  const store = (over.store as GridStore | undefined) ?? freshStore();
  const written: string[] = [];
  const alerts: string[] = [];
  const killed: string[] = [];
  const stopped: string[] = [];
  const rotations: { kind: string; toSymbol: string }[] = [];
  const deps: ControlDeps = {
    store,
    readRawConfig: () => ({ ...BASE_RAW }),
    writeConfig: (json) => written.push(json),
    config: { symbol: "LINKUSDT", useTestnet: true },
    kill: async (r) => {
      killed.push(r);
    },
    stop: (r) => stopped.push(r),
    requestRotation: (r) => rotations.push(r),
    alert: async (t) => {
      alerts.push(t);
      return true;
    },
    now: () => NOW,
    limiter: new ActionLimiter(),
    confirms: new ConfirmStore(),
    ...over,
  };
  return { deps, store, written, alerts, killed, stopped, rotations };
}

/** Run an action twice: once to collect the confirm token, once to execute. */
async function confirmed(
  h: Harness,
  action: Parameters<typeof runControlAction>[1]["action"],
  payload: Record<string, unknown> = {},
) {
  const first = await runControlAction(h.deps, { action, payload, sessionId: SESSION });
  assert.equal(first.status, 409, "the first attempt must never act");
  const token = first.body["confirmToken"] as string;
  return runControlAction(h.deps, { action, payload, sessionId: SESSION, confirmToken: token });
}

// ---- config patch validation (21.4: reuse, don't reimplement) ----

test("only the allowlisted keys are remotely editable", () => {
  for (const key of CONFIG_EDITABLE_KEYS) {
    const r = validateConfigPatch(BASE_RAW, { [key]: BASE_RAW[key] });
    assert.ok(r.ok, `${key} should be editable: ${r.errors.join(", ")}`);
  }
  assert.deepEqual(validateConfigPatch(BASE_RAW, { feePctPerSide: 0 }).errors, [
    "feePctPerSide is not remotely editable",
  ]);
  assert.deepEqual(validateConfigPatch(BASE_RAW, {}).errors, ["no changes supplied"]);
});

test("useTestnet and shadowMode can never be flipped from the web", () => {
  const live = validateConfigPatch(BASE_RAW, { useTestnet: false });
  assert.equal(live.ok, false);
  assert.match(live.errors[0]!, /never settable remotely — going live is a deliberate local edit/);
  assert.match(validateConfigPatch(BASE_RAW, { shadowMode: true }).errors[0]!, /never settable remotely/);
});

test("changing the symbol is refused and points at the rotation procedure", () => {
  const r = validateConfigPatch(BASE_RAW, { symbol: "ADAUSDT" });
  assert.equal(r.ok, false);
  assert.match(r.errors[0]!, /flatten-then-reconcile rotation procedure \(11\.7\)/);
});

test("validation errors come from config.ts verbatim, not from a second copy", () => {
  // numGrids x quotePerOrder > totalQuoteCapital is startup's own rule.
  const r = validateConfigPatch(BASE_RAW, { quotePerOrder: 500 });
  assert.equal(r.ok, false);
  let expected: string[] = [];
  try {
    buildConfig({ ...BASE_RAW, quotePerOrder: 500 });
  } catch (e) {
    expected = [...(e as { errors: string[] }).errors];
  }
  assert.deepEqual(r.errors, expected, "the endpoint must not reword or filter startup's errors");
  assert.ok(expected.length > 0, "this patch is supposed to be invalid");
});

test("an inverted range is refused by the same rule startup uses", () => {
  const r = validateConfigPatch(BASE_RAW, { lowerBound: 9, upperBound: 8 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
});

test("a valid patch reports what would change and that a restart is needed", () => {
  const r = validateConfigPatch(BASE_RAW, { lowerBound: 7.8, upperBound: 8.5 });
  assert.ok(r.ok);
  assert.deepEqual(r.changes, ["lowerBound: 8.045 -> 7.8", "upperBound: 8.673 -> 8.5"]);
  assert.equal(r.restartRequired, true, "21.4: grid shape is staged, never applied live");
});

// ---- double confirm (21.6) ----

test("a single-click destructive request never acts", async () => {
  const h = harness();
  for (const action of ["kill", "stop", "rotate", "config"] as const) {
    const payload =
      action === "rotate"
        ? { toSymbol: "ADAUSDT" }
        : action === "config"
          ? { numGrids: 12, quotePerOrder: 10 }
          : {};
    const r = await runControlAction(h.deps, { action, payload, sessionId: SESSION });
    assert.equal(r.status, 409, action);
    assert.equal(r.body["error"], "confirmation required");
    assert.ok(typeof r.body["confirmToken"] === "string");
    assert.ok(Array.isArray(r.body["summary"]), "the operator is told exactly what they are confirming");
  }
  assert.deepEqual(h.killed, [], "nothing ran");
  assert.deepEqual(h.stopped, []);
  assert.deepEqual(h.rotations, []);
  assert.deepEqual(h.written, []);
});

test("a confirmed action runs exactly once — the token is single-use", async () => {
  const h = harness();
  const first = await runControlAction(h.deps, { action: "kill", payload: {}, sessionId: SESSION });
  const token = first.body["confirmToken"] as string;
  const run = await runControlAction(h.deps, {
    action: "kill",
    payload: {},
    sessionId: SESSION,
    confirmToken: token,
  });
  assert.equal(run.status, 200);
  assert.equal(h.killed.length, 1);

  const replay = await runControlAction(h.deps, {
    action: "kill",
    payload: {},
    sessionId: SESSION,
    confirmToken: token,
  });
  assert.equal(replay.status, 409, "a spent token cannot fire the kill switch again");
  assert.equal(h.killed.length, 1);
});

test("a confirmation cannot be moved to a different action or payload", () => {
  const c = new ConfirmStore();
  const t1 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(c.consume(t1, "kill", { numGrids: 12 }, SESSION, NOW), false, "action must match");

  const t2 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(
    c.consume(t2, "config", { numGrids: 400 }, SESSION, NOW),
    false,
    "a confirmation is bound to the exact change the operator was shown",
  );

  const t3 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(c.consume(t3, "config", { numGrids: 12 }, "other-session", NOW), false, "session-bound");

  const t4 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(c.consume(t4, "config", { numGrids: 12 }, SESSION, NOW + CONFIRM_TTL_MS), false, "expired");

  const good = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.ok(c.consume(good, "config", { numGrids: 12 }, SESSION, NOW + 1000));
});

test("a wrong token is spent, not retried", () => {
  const c = new ConfirmStore();
  const real = c.issue("kill", {}, SESSION, NOW);
  assert.equal(c.consume("deadbeef", "kill", {}, SESSION, NOW), false);
  assert.ok(c.consume(real, "kill", {}, SESSION, NOW), "the real token still works");
  assert.equal(c.size, 0);
});

test("an invalid config is rejected before any confirmation token exists", async () => {
  const h = harness();
  const r = await runControlAction(h.deps, {
    action: "config",
    payload: { quotePerOrder: 500 },
    sessionId: SESSION,
  });
  assert.equal(r.status, 400);
  assert.equal(r.body["confirmToken"], undefined, "nothing invalid is ever confirmable");
  assert.ok((r.body["errors"] as string[]).length > 0);
});

test("a no-op config patch is refused rather than staged", async () => {
  const h = harness();
  const r = await runControlAction(h.deps, {
    action: "config",
    payload: { numGrids: 10 },
    sessionId: SESSION,
  });
  assert.equal(r.status, 400);
  assert.equal(r.body["error"], "no effective change");
});

// ---- the actions themselves ----

test("a confirmed config edit is staged atomically and announced", async () => {
  const h = harness();
  const r = await confirmed(h, "config", { lowerBound: 7.8, upperBound: 8.5 });
  assert.equal(r.status, 200);
  assert.equal(r.body["restartRequired"], true);
  assert.equal(h.written.length, 1);
  const merged = JSON.parse(h.written[0]!) as Record<string, unknown>;
  assert.equal(merged["lowerBound"], 7.8);
  assert.equal(merged["symbol"], "LINKUSDT", "untouched keys survive the merge");
  assert.match(h.written[0]!, /\n$/, "trailing newline, like every other config write");

  assert.match(h.alerts[0]!, /\[TESTNET LINKUSDT\] web UI: config changed/);
  assert.match(h.alerts[0]!, /lowerBound: 8\.045 -> 7\.8/);
  assert.match(h.alerts[0]!, /restart required/);
  assert.match(h.store.recentEvents(5)[0]!.message, /config changed/);
});

test("the staged file is one config.ts can actually load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-cfgwrite-"));
  const path = join(dir, "gridbot.config.json");
  writeFileSync(path, JSON.stringify(BASE_RAW, null, 2) + "\n");
  const h = harness({
    readRawConfig: () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
    writeConfig: undefined,
    configPath: path,
  });
  const r = await confirmed(h, "config", { numGrids: 12, quotePerOrder: 10 });
  assert.equal(r.status, 200);
  const reloaded = buildConfig(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(reloaded.numGrids, 12);
  assert.equal(reloaded.quotePerOrder, 10);
});

test("kill calls the engine's own halt, the same one the TTY kill switch uses", async () => {
  const h = harness();
  const r = await confirmed(h, "kill");
  assert.equal(r.status, 200);
  assert.deepEqual(h.killed, ["kill switch (web UI)"]);
  assert.match(h.alerts[0]!, /kill switch fired/);
});

test("stop is announced as leaving resting orders on the exchange", async () => {
  const h = harness();
  const r = await confirmed(h, "stop");
  assert.equal(r.status, 200);
  assert.equal(h.stopped.length, 1);
  assert.match(h.alerts[0]!, /resting orders left on the exchange/);
});

test("rotate raises the same request Stage B does", async () => {
  const h = harness();
  const r = await confirmed(h, "rotate", { toSymbol: "ADAUSDT" });
  assert.equal(r.status, 200);
  assert.deepEqual(h.rotations, [{ kind: "rotate", toSymbol: "ADAUSDT" }]);
  assert.match(h.alerts[0]!, /rotate LINKUSDT -> ADAUSDT \(flatten, reconcile/);
});

test("rerange keeps the symbol", async () => {
  const h = harness();
  await confirmed(h, "rotate", { kind: "rerange" });
  assert.deepEqual(h.rotations, [{ kind: "rerange", toSymbol: "LINKUSDT" }]);
});

test("a malformed rotation target is refused before confirmation", async () => {
  const h = harness();
  for (const bad of ["", "lowercase", "A", "../../etc", "ADAUSDT; DROP"]) {
    const r = await runControlAction(h.deps, {
      action: "rotate",
      payload: { toSymbol: bad },
      sessionId: SESSION,
    });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.body["confirmToken"], undefined);
  }
});

test("an alert failure never stops the action or escapes as a rejection", async () => {
  const h = harness({ alert: () => Promise.reject(new Error("telegram down")) });
  const r = await confirmed(h, "kill");
  assert.equal(r.status, 200, "the kill switch must work when Telegram does not");
  assert.equal(h.killed.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    h.store.recentEvents(10).some((e) => e.message.includes("alert delivery failed")),
    "and the missing notification is recorded",
  );
});

// ---- action rate limiting (21.6) ----

test("a valid session is still capped on control-action frequency", () => {
  const l = new ActionLimiter();
  for (let i = 0; i < MAX_ACTIONS; i++) assert.ok(l.allow(SESSION, NOW), `attempt ${i}`);
  assert.equal(l.allow(SESSION, NOW), false, "a leaked cookie has a bounded blast radius");
  assert.ok(l.allow("other-session", NOW), "the cap is per session");
  assert.ok(l.allow(SESSION, NOW + ACTION_WINDOW_MS + 1), "and it is a window, not a ban");
});

test("rapid repeated actions are throttled end to end", async () => {
  const h = harness();
  let last = { status: 0, body: {} as Record<string, unknown> };
  for (let i = 0; i < MAX_ACTIONS + 2; i++) {
    last = await runControlAction(h.deps, { action: "kill", payload: {}, sessionId: SESSION });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body["error"], "too many actions");
  assert.deepEqual(h.killed, [], "throttled attempts never reached the engine");
  assert.ok(
    h.store.recentEvents(20).some((e) => e.message.includes("refused: rate limit")),
    "the refusal is on the record",
  );
});

test("the limiter prunes idle sessions", () => {
  const l = new ActionLimiter();
  l.allow(SESSION, NOW);
  l.prune(NOW + ACTION_WINDOW_MS + 1);
  for (let i = 0; i < MAX_ACTIONS; i++) assert.ok(l.allow(SESSION, NOW + ACTION_WINDOW_MS + 2));
});
