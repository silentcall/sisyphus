import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ActionLimiter,
  ConfirmStore,
  runControlAction,
  chosenBounds,
  pendingSavedChanges,
  resetScreeningCooldown,
  resetBacktestCooldown,
  validateConfigPatch,
  ACTION_WINDOW_MS,
  CONFIG_EDITABLE_KEYS,
  CONFIRM_TTL_MS,
  GEOMETRY_RESTART_SUMMARY,
  MAX_ACTIONS,
  STALE_GEOMETRY_REFUSAL,
  type ConfigPatchContext,
  type ControlDeps,
} from "./webControl.js";
import { buildConfig } from "./config.js";
import { GridStore } from "./state.js";
import { chosenRangeErrors, manualRotationPlan, rangeMarginViolation } from "./index.js";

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

function patchContext(over: Partial<ConfigPatchContext> = {}): ConfigPatchContext {
  return {
    store: {
      openOrders: () => [],
      pendingPairs: () => [],
    },
    currentPrice: 8.3,
    rangeMarginViolation,
    ...over,
  };
}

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
  restarted: string[];
  rotations: { kind: string; toSymbol: string }[];
}

function harness(over: Partial<ControlDeps> = {}): Harness {
  const store = (over.store as GridStore | undefined) ?? freshStore();
  const written: string[] = [];
  const alerts: string[] = [];
  const killed: string[] = [];
  const stopped: string[] = [];
  const restarted: string[] = [];
  const rotations: { kind: string; toSymbol: string }[] = [];
  const deps: ControlDeps = {
    store,
    readRawConfig: () => ({ ...BASE_RAW }),
    writeConfig: (json) => written.push(json),
    config: { symbol: "LINKUSDT", useTestnet: true },
    phase: () => "running",
    currentPrice: () => 8.3,
    rangeMarginViolation,
    kill: async (r) => {
      killed.push(r);
    },
    stop: (r) => stopped.push(r),
    restart: (r) => restarted.push(r),
    requestRotation: (r) => ({ ok: true, handoff: () => rotations.push(r) }),
    alert: async (t) => {
      alerts.push(t);
      return true;
    },
    now: () => NOW,
    limiter: new ActionLimiter(),
    confirms: new ConfirmStore(),
    ...over,
  };
  return { deps, store, written, alerts, killed, stopped, restarted, rotations };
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
    const r = validateConfigPatch(BASE_RAW, { [key]: BASE_RAW[key] }, patchContext());
    assert.ok(r.ok, `${key} should be editable: ${r.errors.join(", ")}`);
  }
  assert.deepEqual(validateConfigPatch(BASE_RAW, { feePctPerSide: 0 }, patchContext()).errors, [
    "feePctPerSide is not remotely editable",
  ]);
  assert.deepEqual(validateConfigPatch(BASE_RAW, {}, patchContext()).errors, ["no changes supplied"]);
});

test("useTestnet and shadowMode can never be flipped from the web", () => {
  const live = validateConfigPatch(BASE_RAW, { useTestnet: false }, patchContext());
  assert.equal(live.ok, false);
  assert.match(live.errors[0]!, /never settable remotely — going live is a deliberate local edit/);
  assert.match(
    validateConfigPatch(BASE_RAW, { shadowMode: true }, patchContext()).errors[0]!,
    /never settable remotely/,
  );
});

test("changing the symbol is refused and points at the rotation procedure", () => {
  const r = validateConfigPatch(BASE_RAW, { symbol: "ADAUSDT" }, patchContext());
  assert.equal(r.ok, false);
  assert.match(r.errors[0]!, /flatten-then-reconcile rotation procedure \(11\.7\)/);
});

test("validation errors come from config.ts verbatim, not from a second copy", () => {
  // numGrids x quotePerOrder > totalQuoteCapital is startup's own rule.
  const r = validateConfigPatch(BASE_RAW, { quotePerOrder: 500 }, patchContext());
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
  const r = validateConfigPatch(BASE_RAW, { lowerBound: 9, upperBound: 8 }, patchContext());
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
});

test("a valid patch reports what would change and that a restart is needed", () => {
  const r = validateConfigPatch(BASE_RAW, { lowerBound: 7.8, upperBound: 8.5 }, patchContext());
  assert.ok(r.ok);
  assert.deepEqual(r.changes, [
    "lowerBound: 8.045 -> 7.8",
    "upperBound: 8.673 -> 8.5",
    GEOMETRY_RESTART_SUMMARY,
  ]);
  assert.equal(r.restartRequired, true, "21.4: grid shape is staged, never applied live");
});

test("a geometry patch that would fail startup's live-price margin check is refused", () => {
  const r = validateConfigPatch(
    BASE_RAW,
    { lowerBound: 8.25, upperBound: 8.9 },
    patchContext({ currentPrice: 8.3 }),
  );
  assert.equal(r.ok, false);
  assert.match(r.errors[0]!, /current price 8\.3 is not inside/);
  assert.match(r.errors[0]!, /one grid step/);
});

test("geometry cannot be staged across old SELL inventory or any pending pair", () => {
  const store = freshStore();
  store.setMeta("generation", "2");
  store.recordPendingNew({
    clientOrderId: "g1_S_L3_old",
    symbol: "LINKUSDT",
    side: "SELL",
    generation: 1,
    level: 3,
    price: "8.40",
    origQty: "1",
    pairClientOrderId: null,
  });
  store.ackOrder("g1_S_L3_old", 42);
  let r = validateConfigPatch(BASE_RAW, { upperBound: 8.8 }, patchContext({ store }));
  assert.deepEqual(r.errors, [STALE_GEOMETRY_REFUSAL]);

  store.closeOrder("g1_S_L3_old", "FILLED");
  store.addPendingPair({
    originClientOrderId: "buy-1",
    symbol: "LINKUSDT",
    side: "SELL",
    level: 3,
    generation: 2,
    qty: "1",
    costBasisQuote: 8.3,
    createdAt: NOW,
  });
  r = validateConfigPatch(BASE_RAW, { upperBound: 8.8 }, patchContext({ store }));
  assert.deepEqual(r.errors, [STALE_GEOMETRY_REFUSAL]);
  store.close();
});

test("geometry cannot be staged while a current-generation SELL is resting", () => {
  const store = freshStore();
  store.setMeta("generation", "2");
  store.recordPendingNew({
    clientOrderId: "g2_S_L3_current",
    symbol: "LINKUSDT",
    side: "SELL",
    generation: 2,
    level: 3,
    price: "8.40",
    origQty: "1",
    pairClientOrderId: null,
  });
  store.ackOrder("g2_S_L3_current", 43);

  const r = validateConfigPatch(BASE_RAW, { upperBound: 8.8 }, patchContext({ store }));
  assert.deepEqual(r.errors, [STALE_GEOMETRY_REFUSAL]);
  store.close();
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

test("restart confirmation warns that a halted engine resumes trading", async () => {
  const h = harness();
  const result = await runControlAction(h.deps, {
    action: "restart",
    payload: {},
    sessionId: SESSION,
  });
  const summary = result.body["summary"] as string[];
  assert.equal(result.status, 409);
  assert.ok(
    summary.some((line) => /halted.*resumes trading/i.test(line)),
    "restart must plainly disclose that it overrides a prior halt",
  );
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
  assert.equal(c.consume(t1, "kill", { numGrids: 12 }, SESSION, NOW), "invalid", "action must match");

  const t2 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(
    c.consume(t2, "config", { numGrids: 400 }, SESSION, NOW),
    "invalid",
    "a confirmation is bound to the exact change the operator was shown",
  );

  const t3 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(c.consume(t3, "config", { numGrids: 12 }, "other-session", NOW), "invalid", "session-bound");

  const t4 = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(
    c.consume(t4, "config", { numGrids: 12 }, SESSION, NOW + CONFIRM_TTL_MS),
    "invalid",
    "expired",
  );

  const good = c.issue("config", { numGrids: 12 }, SESSION, NOW);
  assert.equal(c.consume(good, "config", { numGrids: 12 }, SESSION, NOW + 1000), "accepted");
});

test("a wrong token is spent, not retried", () => {
  const c = new ConfirmStore();
  const real = c.issue("kill", {}, SESSION, NOW);
  assert.equal(c.consume("deadbeef", "kill", {}, SESSION, NOW), "invalid");
  assert.equal(c.consume(real, "kill", {}, SESSION, NOW), "accepted", "the real token still works");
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

test("config writes are server-side refused during every lifecycle transition while kill remains available", async () => {
  for (const phase of ["halting", "stopping", "rotating"] as const) {
    const h = harness({ phase: () => phase });
    const configResult = await runControlAction(h.deps, {
      action: "config",
      payload: { maxDailyLossQuote: 20 },
      sessionId: SESSION,
    });
    assert.equal(configResult.status, 409, phase);
    assert.match(String(configResult.body["error"]), new RegExp(phase));
    assert.equal(configResult.body["confirmToken"], undefined);
    assert.deepEqual(h.written, []);

    const killResult = await confirmed(h, "kill");
    assert.equal(killResult.status, 200, `kill remains available while ${phase}`);
    h.store.close();
  }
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

test("a successful config write refreshes the staged snapshot from the value already written", async () => {
  let snapshotted: Record<string, unknown> | null = null;
  const h = harness({ onConfigWritten: (raw) => (snapshotted = raw) });
  const result = await confirmed(h, "config", { maxDailyLossQuote: 20 });
  assert.equal(result.status, 200);
  assert.equal(snapshotted?.["maxDailyLossQuote"], 20);
  assert.equal(snapshotted?.["symbol"], "LINKUSDT");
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

test("a config confirmation is void when the on-disk base changes", async () => {
  let raw = { ...BASE_RAW };
  const h = harness({ readRawConfig: () => ({ ...raw }) });
  const payload = { maxDailyLossQuote: 20 };
  const first = await runControlAction(h.deps, {
    action: "config",
    payload,
    sessionId: SESSION,
  });
  const token = first.body["confirmToken"] as string;
  raw = { ...raw, maxUnrealizedLossQuote: 29 };
  const result = await runControlAction(h.deps, {
    action: "config",
    payload,
    sessionId: SESSION,
    confirmToken: token,
  });
  assert.equal(result.status, 409);
  assert.equal(result.body["error"], "the config changed since you were shown this");
  assert.deepEqual(h.written, []);
});

test("a confirmed config write recomputes its summary from the commit-time raw file", async () => {
  const initial = { ...BASE_RAW };
  delete initial["maxDailyLossQuote"]; // startup's effective default is still 25
  let raw = initial;
  const h = harness({ readRawConfig: () => ({ ...raw }) });
  const payload = { maxDailyLossQuote: 20 };
  const first = await runControlAction(h.deps, {
    action: "config",
    payload,
    sessionId: SESSION,
  });
  assert.deepEqual(first.body["summary"], ["maxDailyLossQuote: null -> 20"]);

  // A hand edit that merely spells out the existing default leaves the
  // effective fingerprint unchanged, so the confirmation remains valid.
  raw = { ...raw, maxDailyLossQuote: 25 };
  const result = await runControlAction(h.deps, {
    action: "config",
    payload,
    sessionId: SESSION,
    confirmToken: first.body["confirmToken"] as string,
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body["changes"], ["maxDailyLossQuote: 25 -> 20"]);
  assert.equal((JSON.parse(h.written[0]!) as Record<string, unknown>)["maxDailyLossQuote"], 20);
});

test("a confirmed config write validates the second file snapshot before writing", async () => {
  let reads = 0;
  const h = harness({
    readRawConfig: () => {
      reads += 1;
      return reads < 3 ? { ...BASE_RAW } : { ...BASE_RAW, numGrids: 1 };
    },
  });
  const result = await confirmed(h, "config", { maxDailyLossQuote: 20 });
  assert.equal(result.status, 409);
  assert.equal(result.body["error"], "the config changed while applying; no changes were written");
  assert.ok((result.body["errors"] as string[]).some((error) => /numGrids/.test(error)));
  assert.deepEqual(h.written, []);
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
  assert.equal(h.stopped.length, 0, "shutdown must wait until the HTTP response is flushed");
  r.afterResponse?.();
  assert.equal(h.stopped.length, 1);
  assert.match(h.alerts[0]!, /resting orders left on the exchange/);
});

test("rotate raises the same request Stage B does", async () => {
  const h = harness();
  const r = await confirmed(h, "rotate", { toSymbol: "ADAUSDT" });
  assert.equal(r.status, 200);
  assert.deepEqual(h.rotations, [], "rotation handoff must wait until the HTTP response is flushed");
  assert.ok(
    h.store.recentEvents(10).some((event) => event.message.includes("rotate LINKUSDT -> ADAUSDT")),
    "the rotation must be announced before teardown",
  );
  assert.match(h.alerts[0]!, /rotate LINKUSDT -> ADAUSDT \(flatten, reconcile/);
  r.afterResponse?.();
  r.afterResponse?.();
  assert.deepEqual(h.rotations, [{ kind: "rotate", toSymbol: "ADAUSDT" }]);
});

test("rerange keeps the symbol", async () => {
  const h = harness();
  const r = await confirmed(h, "rotate", { kind: "rerange" });
  r.afterResponse?.();
  assert.deepEqual(h.rotations, [{ kind: "rerange", toSymbol: "LINKUSDT" }]);
});

test("rotation failures use the closed reason set and transition conflicts are 409", async () => {
  for (const [reason, status] of [
    ["shadow mode cannot rotate", 400],
    ["the latest scan is stale", 400],
    ["held inventory exceeds the rotation cap; use npm run rotate -- --dispose", 400],
    ["a transition is already in flight", 409],
  ] as const) {
    const h = harness({ requestRotation: () => ({ ok: false, reason }) });
    const r = await confirmed(h, "rotate", { toSymbol: "ADAUSDT" });
    assert.equal(r.status, status, reason);
    assert.equal(r.body["error"], reason);
    assert.deepEqual(h.rotations, []);
    h.store.close();
  }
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

// ---- remote control may tighten risk, never loosen it ----------------------
//
// Staging a config change looks contained because it needs a restart — but
// `restart` is a remote action too. Without this rule a stolen session could
// raise the loss limits, restart into them, and leave every brake reading as
// satisfied while the bot deploys capital it was never authorized to risk.

const RUNNING_LIMITS = {
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
  totalQuoteCapital: 120,
  quotePerOrder: 12,
};

test("a remote patch cannot raise a risk limit above what the process is running", () => {
  for (const [key, raised] of [
    ["maxDailyLossQuote", 1_000_000],
    ["maxUnrealizedLossQuote", 1_000_000],
    ["totalQuoteCapital", 1_000_000],
  ] as const) {
    const r = validateConfigPatch(
      BASE_RAW,
      { [key]: raised },
      patchContext({ runningLimits: RUNNING_LIMITS }),
    );
    assert.equal(r.ok, false, `${key} was allowed to rise`);
    assert.match(r.errors[0]!, /may not be raised remotely/);
    assert.match(r.errors[0]!, /edit gridbot\.config\.json on the host and restart there/);
  }
});

test("tightening a risk limit remotely is allowed — safety must always be reachable", () => {
  // Tighten order size alongside capital: startup's own cap (numGrids x
  // quotePerOrder <= totalQuoteCapital) still applies, and this rule must not
  // be mistaken for a way around it.
  const tightened = validateConfigPatch(
    BASE_RAW,
    { maxDailyLossQuote: 5, totalQuoteCapital: 60, quotePerOrder: 6 },
    patchContext({ runningLimits: RUNNING_LIMITS }),
  );
  assert.ok(tightened.ok, tightened.errors.join(", "));
  const unchanged = validateConfigPatch(
    BASE_RAW,
    { maxDailyLossQuote: 25 },
    patchContext({ runningLimits: RUNNING_LIMITS }),
  );
  assert.ok(unchanged.ok, unchanged.errors.join(", "));
});

test("the ceiling is the RUNNING value, not the file a previous staged edit already raised", () => {
  // The attack is two steps: stage a raise, then restart into it. Comparing the
  // patch against the file would let step one through and only notice later.
  const alreadyRaisedFile = { ...BASE_RAW, maxDailyLossQuote: 900_000 };
  const r = validateConfigPatch(
    alreadyRaisedFile,
    { maxDailyLossQuote: 950_000 },
    patchContext({ runningLimits: RUNNING_LIMITS }),
  );
  assert.equal(r.ok, false);
  assert.match(r.errors[0]!, /25 -> 950000/);
});

// ---- screening from the control page ---------------------------------------

test("screening starts in the background and answers immediately", async () => {
  resetScreeningCooldown();
  let started = 0;
  const h = harness({
    startScreening: () => {
      started += 1;
      return { started: true };
    },
  });
  const r = await runControlAction(h.deps, { action: "screen", payload: {}, sessionId: SESSION });

  // 202, not 200: the ranking does not exist yet. And no confirmToken dance —
  // screening reads the market and places nothing, so it is not destructive.
  assert.equal(r.status, 202);
  assert.equal(started, 1);
  assert.ok(h.store.eventsByKind("web-control", 5).some((e) => /screening started/.test(e.message)));
  h.store.close();
});

test("screening is capped so the page cannot poll the universe", async () => {
  resetScreeningCooldown();
  let started = 0;
  const h = harness({
    startScreening: () => {
      started += 1;
      return { started: true };
    },
  });
  await runControlAction(h.deps, { action: "screen", payload: {}, sessionId: SESSION });
  const second = await runControlAction(h.deps, { action: "screen", payload: {}, sessionId: SESSION });

  assert.equal(second.status, 429);
  assert.equal(started, 1, "the second request never reached the scanner");
  assert.match(String(second.body["error"]), /once every 10 minutes/);
  h.store.close();
});

test("a screening already in flight is refused rather than stacked", async () => {
  resetScreeningCooldown();
  const h = harness({ startScreening: () => ({ started: false, reason: "a screening is already running" }) });
  const r = await runControlAction(h.deps, { action: "screen", payload: {}, sessionId: SESSION });
  assert.equal(r.status, 409);
  assert.match(String(r.body["error"]), /already running/);
  h.store.close();
});

test("the screening route does not exist on a server that cannot scan", async () => {
  resetScreeningCooldown();
  const h = harness();
  const r = await runControlAction(h.deps, { action: "screen", payload: {}, sessionId: SESSION });
  assert.equal(r.status, 404);
  h.store.close();
});

// ---- 24.2: backtest from the Bot page ---------------------------------------

test("24.2: a backtest starts in the background with the typed settings, and needs no confirmation", async () => {
  resetBacktestCooldown();
  const calls: { overrides: Record<string, number>; days: number }[] = [];
  const h = harness({
    startBacktest: (overrides, days) => {
      calls.push({ overrides: { ...overrides }, days });
      return { started: true };
    },
  });
  const r = await runControlAction(h.deps, {
    action: "backtest",
    payload: { lowerBound: 8.0, upperBound: 8.8, numGrids: 8, days: 5 },
    sessionId: SESSION,
  });
  assert.equal(r.status, 202, "reads the market and places nothing: no confirmToken step");
  assert.deepEqual(calls, [{ overrides: { lowerBound: 8.0, upperBound: 8.8, numGrids: 8 }, days: 5 }]);
  assert.ok(h.store.eventsByKind("web-control", 5).some((e) => /backtest started/.test(e.message)));
  h.store.close();
});

test("24.2: a backtest request is validated by config.ts before any worker starts", async () => {
  resetBacktestCooldown();
  let started = 0;
  const h = harness({
    startBacktest: () => {
      started += 1;
      return { started: true };
    },
  });
  // 60 grids in this range break the fee-aware spacing rule startup enforces.
  const tight = await runControlAction(h.deps, {
    action: "backtest",
    payload: { numGrids: 60 },
    sessionId: SESSION,
  });
  assert.equal(tight.status, 400);
  assert.match(JSON.stringify(tight.body["errors"]), /fee-aware spacing/);
  const unknown = await runControlAction(h.deps, {
    action: "backtest",
    payload: { maxDailyLossQuote: 1e9 },
    sessionId: SESSION,
  });
  assert.equal(unknown.status, 400, "risk limits are not a backtest input");
  const days = await runControlAction(h.deps, {
    action: "backtest",
    payload: { days: 365 },
    sessionId: SESSION,
  });
  assert.equal(days.status, 400, "the replay window is capped");
  const text = await runControlAction(h.deps, {
    action: "backtest",
    payload: { lowerBound: "8" },
    sessionId: SESSION,
  });
  assert.equal(text.status, 400);
  assert.equal(started, 0, "no invalid request reached the worker");
  h.store.close();
});

test("24.2: backtests are cooled down, never stacked, and absent without a runner", async () => {
  resetBacktestCooldown();
  let running = false;
  const h = harness({
    startBacktest: () => {
      if (running) return { started: false, reason: "a backtest is already running" };
      running = true;
      return { started: true };
    },
  });
  assert.equal(
    (await runControlAction(h.deps, { action: "backtest", payload: {}, sessionId: SESSION })).status,
    202,
  );
  const again = await runControlAction(h.deps, { action: "backtest", payload: {}, sessionId: SESSION });
  assert.equal(again.status, 429, "cooldown protects the REST weight budget");
  resetBacktestCooldown();
  const stacked = await runControlAction(h.deps, { action: "backtest", payload: {}, sessionId: SESSION });
  assert.equal(stacked.status, 409, "one at a time");
  h.store.close();

  resetBacktestCooldown();
  const none = harness();
  assert.equal(
    (await runControlAction(none.deps, { action: "backtest", payload: {}, sessionId: SESSION })).status,
    404,
  );
  none.store.close();
});

// ---- 24.3a: re-range with the plan shown first ---------------------------------

test("24.3a: a re-range the engine would refuse is refused before any confirmation token exists", async () => {
  let handedOff = 0;
  const h = harness({
    previewRerange: () => ({
      ok: false,
      reason: "held coin costs 34.50, more than the 5 a re-range may leave unsold",
    }),
    requestRotation: () => ({ ok: true, handoff: () => (handedOff += 1) }),
  });
  const r = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange" },
    sessionId: SESSION,
  });
  assert.equal(r.status, 400);
  assert.match(String(r.body["error"]), /34\.50/);
  assert.equal(r.body["confirmToken"], undefined, "no token is issued for a plan that cannot run");
  assert.equal(h.deps.confirms.size, 0);
  assert.equal(handedOff, 0);
  h.store.close();
});

test("24.3a: the confirmation shows the plan and is bound to it; a changed plan is refused, the same plan runs", async () => {
  let fingerprint = "73636.1|79135.9|1000";
  let handedOff = 0;
  const h = harness({
    previewRerange: () => ({
      ok: true,
      fingerprint,
      summary: [
        "re-range LINKUSDT from 8 to 9, onto 8.1 to 9.1",
        "cancels all 7 resting orders now (5 buys, 2 sells)",
      ],
    }),
    requestRotation: () => ({ ok: true, handoff: () => (handedOff += 1) }),
  });
  const first = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange" },
    sessionId: SESSION,
  });
  assert.equal(first.status, 409);
  assert.deepEqual(first.body["summary"], [
    "re-range LINKUSDT from 8 to 9, onto 8.1 to 9.1",
    "cancels all 7 resting orders now (5 buys, 2 sells)",
  ]);
  const token = first.body["confirmToken"] as string;

  // A newer scan moved the target between preview and confirm.
  fingerprint = "73700|79200|2000";
  const changed = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange" },
    sessionId: SESSION,
    confirmToken: token,
  });
  assert.equal(changed.status, 409);
  assert.match(String(changed.body["error"]), /the plan changed since you were shown this/);
  assert.equal(handedOff, 0, "nothing ran on a plan the operator did not see");

  const again = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange" },
    sessionId: SESSION,
  });
  const ok = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange" },
    sessionId: SESSION,
    confirmToken: again.body["confirmToken"] as string,
  });
  assert.equal(ok.status, 200);
  ok.afterResponse?.();
  assert.equal(handedOff, 1, "the confirmed plan hands off exactly once");
  h.store.close();
});

// ---- 24.3b: a chosen range on a running grid -----------------------------------

test("24.3b: a chosen range must give both bounds as numbers, and only a re-range takes one", async () => {
  assert.equal(chosenBounds({}), null);
  assert.deepEqual(chosenBounds({ lowerBound: 8, upperBound: 9 }), { lowerBound: 8, upperBound: 9 });
  assert.equal(chosenBounds({ lowerBound: 8 }), "invalid");
  assert.equal(chosenBounds({ lowerBound: "8", upperBound: 9 }), "invalid");
  assert.equal(chosenBounds({ lowerBound: Number.NaN, upperBound: 9 }), "invalid");

  const h = harness({ previewRerange: () => ({ ok: true, summary: ["x"], fingerprint: "f" }) });
  const one = await runControlAction(h.deps, {
    action: "rotate",
    payload: { kind: "rerange", lowerBound: 8 },
    sessionId: SESSION,
  });
  assert.equal(one.status, 400);
  const toOther = await runControlAction(h.deps, {
    action: "rotate",
    payload: { toSymbol: "ADAUSDT", lowerBound: 8, upperBound: 9 },
    sessionId: SESSION,
  });
  assert.equal(toOther.status, 400, "a symbol rotation never takes a chosen range");
  assert.equal(h.deps.confirms.size, 0, "no token for a malformed request");
  h.store.close();

  const noPreview = harness();
  const r = await runControlAction(noPreview.deps, {
    action: "rotate",
    payload: { kind: "rerange", lowerBound: 8, upperBound: 9 },
    sessionId: SESSION,
  });
  assert.equal(r.status, 404, "a chosen range is only ever validated through the preview");
  noPreview.store.close();
});

test("24.3b: the chosen bounds reach the preview and, once confirmed, the rotation request", async () => {
  const seen: unknown[] = [];
  const requests: unknown[] = [];
  const h = harness({
    previewRerange: (bounds) => {
      seen.push(bounds);
      return {
        ok: true,
        summary: ["plan"],
        fingerprint: `${bounds?.lowerBound}|${bounds?.upperBound}|chosen`,
      };
    },
    requestRotation: (req) => {
      requests.push(req);
      return { ok: true, handoff: () => {} };
    },
  });
  const payload = { kind: "rerange", lowerBound: 8.1, upperBound: 8.9 };
  const r = await confirmed(h, "rotate", payload);
  assert.equal(r.status, 200);
  assert.deepEqual(seen[0], { lowerBound: 8.1, upperBound: 8.9 });
  assert.deepEqual(requests, [{ kind: "rerange", toSymbol: "LINKUSDT", lowerBound: 8.1, upperBound: 8.9 }]);
  h.store.close();
});

test("24.3b: a chosen range is refused by startup's own rules and by the live-price margin", () => {
  const ok = chosenRangeErrors(BASE_RAW, { lowerBound: 8.0, upperBound: 8.6 }, 8.3);
  assert.deepEqual(ok, []);
  const inverted = chosenRangeErrors(BASE_RAW, { lowerBound: 9, upperBound: 8 }, 8.3);
  assert.ok(inverted.length > 0, "bound order is startup's rule");
  const tight = chosenRangeErrors(BASE_RAW, { lowerBound: 8.29, upperBound: 8.31 }, 8.3);
  assert.ok(
    tight.some((e) => /fee-aware spacing/.test(e)),
    "spacing is startup's rule",
  );
  const outside = chosenRangeErrors(BASE_RAW, { lowerBound: 8.25, upperBound: 8.9 }, 8.3);
  assert.ok(
    outside.some((e) => /not inside/.test(e)),
    "the price must sit a step inside, or the restart would refuse",
  );
  const noPrice = chosenRangeErrors(BASE_RAW, { lowerBound: 8.0, upperBound: 8.6 }, 0);
  assert.deepEqual(
    noPrice,
    ["there is no live price yet to check the range against"],
    "no price is a refusal, not a pass",
  );
});

test("24.3b: a chosen-range plan uses the operator's bounds and never reads the scan", () => {
  let scanned = 0;
  const store = {
    latestScanRows: () => {
      scanned += 1;
      return [];
    },
  };
  const plan = manualRotationPlan(
    { kind: "rerange", toSymbol: "LINKUSDT", lowerBound: 8.1, upperBound: 8.9 },
    store as never,
    { symbol: "LINKUSDT", scanIntervalHours: 6 },
    1234,
  );
  assert.equal(plan.lowerBound, 8.1);
  assert.equal(plan.upperBound, 8.9);
  assert.equal(plan.disposeAuthorized, false, "the page never authorises disposal");
  assert.equal(plan.origin, "manual");
  assert.equal(plan.scanTs, 1234);
  assert.equal(scanned, 0);
});

// ---- 24.3c: save and restart in one confirmed action -------------------------

test("24.3c: apply confirms first, states the restart, writes atomically, then restarts after the response", async () => {
  const h = harness();
  const first = await runControlAction(h.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.equal(first.status, 409, "destructive: a token first, never the action");
  const summary = first.body["summary"] as string[];
  assert.ok(
    summary.some((l) => /quotePerOrder: 12 -> 11/.test(l)),
    "the change is listed",
  );
  assert.ok(
    summary.some((l) => /restarts the engine now/.test(l)),
    "the restart is stated",
  );
  assert.equal(h.written.length, 0);
  assert.equal(h.restarted.length, 0);

  const r = await runControlAction(h.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
    confirmToken: first.body["confirmToken"] as string,
  });
  assert.equal(r.status, 200);
  assert.equal(h.written.length, 1, "written before the response");
  assert.equal(JSON.parse(h.written[0]!)["quotePerOrder"], 11);
  assert.equal(h.restarted.length, 0, "the restart waits for the response to be sent");
  r.afterResponse?.();
  assert.equal(h.restarted.length, 1);
  h.store.close();
});

test("24.3c: apply keeps every config guard — invalid, no-op, mid-transition and resting-sell geometry", async () => {
  const bad = harness();
  const invalid = await runControlAction(bad.deps, {
    action: "apply",
    payload: { quotePerOrder: 500 },
    sessionId: SESSION,
  });
  assert.equal(invalid.status, 400);
  const noop = await runControlAction(bad.deps, {
    action: "apply",
    payload: { quotePerOrder: 12 },
    sessionId: SESSION,
  });
  assert.equal(noop.status, 400);
  assert.equal(bad.deps.confirms.size, 0);
  bad.store.close();

  const busy = harness({ phase: () => "halting" });
  const r = await runControlAction(busy.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.equal(r.status, 409);
  assert.equal(busy.restarted.length, 0);
  busy.store.close();

  const store = freshStore();
  store.recordPendingNew({
    clientOrderId: "g1_S_L3_x",
    symbol: "LINKUSDT",
    side: "SELL",
    generation: 1,
    level: 3,
    price: "8.40",
    origQty: "1",
  });
  const resting = harness({ store });
  const geo = await runControlAction(resting.deps, {
    action: "apply",
    payload: { upperBound: 8.8 },
    sessionId: SESSION,
  });
  assert.equal(geo.status, 400);
  assert.match(
    JSON.stringify(geo.body["errors"]),
    /cannot be staged while any sell orders are still resting/,
  );
  assert.equal(resting.written.length, 0);
  store.close();
});

// ---- batch review 2026-09-17: what a restart ALSO does ------------------------

test("review: Save and restart states that a halted engine resumes trading, as Restart does", async () => {
  const h = harness();
  const first = await runControlAction(h.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.ok(
    (first.body["summary"] as string[]).includes("if the engine is halted, restarting resumes trading"),
  );
  h.store.close();
});

test("review: saved-but-not-running settings are listed, the range excluded; an unreadable save says so", () => {
  const running = buildConfig({ ...BASE_RAW });
  const staged = {
    state: "known" as const,
    capturedAtMs: 1,
    config: buildConfig({ ...BASE_RAW, numGrids: 8, upperBound: 8.7 }),
  };
  assert.deepEqual(pendingSavedChanges(running, staged, ["lowerBound", "upperBound"]), ["numGrids 10 -> 8"]);
  assert.deepEqual(pendingSavedChanges(running, staged), ["upperBound 8.673 -> 8.7", "numGrids 10 -> 8"]);
  assert.deepEqual(pendingSavedChanges(running, { state: "known", capturedAtMs: 1, config: running }), []);
  assert.equal(pendingSavedChanges(running, { state: "unknown" }), null);
});

// ---- batch review 2026-09-22: Save and restart loads the whole saved file ----

test("review: Save and restart lists saved-but-not-running settings the patch does not set", async () => {
  const running = buildConfig({ ...BASE_RAW });
  const h = harness({
    config: running,
    readRawConfig: () => ({ ...BASE_RAW, numGrids: 8, upperBound: 8.7, quotePerOrder: 13 }),
  });
  const first = await runControlAction(h.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.equal(first.status, 409);
  const summary = first.body["summary"] as string[];
  assert.ok(
    summary.some((l) => /quotePerOrder: 13 -> 11/.test(l)),
    "the patch itself is listed",
  );
  const also = summary.filter((l) => l.startsWith("also takes effect"));
  assert.deepEqual(also, [
    "also takes effect, because it is saved but not running yet: upperBound 8.673 -> 8.7, numGrids 10 -> 8",
  ]);
  h.store.close();

  const blind = harness();
  const r = await runControlAction(blind.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.ok((r.body["summary"] as string[]).some((l) => /could not be compared with the saved file/.test(l)));
  blind.store.close();

  const inSync = harness({ config: running });
  const s = await runControlAction(inSync.deps, {
    action: "apply",
    payload: { quotePerOrder: 11 },
    sessionId: SESSION,
  });
  assert.ok(!(s.body["summary"] as string[]).some((l) => /also takes effect|could not be compared/.test(l)));
  inSync.store.close();
});
