import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyShadowOverride,
  applyTestnetOverride,
  assertStartupLedgerReady,
  resolvePeerLinks,
  captureStagedConfigSnapshot,
  haltOnStaleData,
  LIVE_WEB_CONTROL_WARNING,
  assertLockedLedgerUnchanged,
  prepareManualRotation,
  redactControlToken,
  resolveWebControlBindAddress,
  resolveTrustedProxyPeer,
  resolveWebControlToken,
  rotationInventoryRefusal,
  rotationRefusalReason,
  stopQueuedMessage,
  synchronizeControlTokenAtStartup,
} from "./index.js";
import { postReconnectAction } from "./gapReconcile.js";
import type { ReconcileReport } from "./reconcile.js";
import { GridStore } from "./state.js";
import { WebAuth } from "./webAuth.js";

const NOW = Date.UTC(2026, 7, 1, 9);
const TOKEN = "secret-web-control-token-" + "a".repeat(40);

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-index-web-")), "test.db"));
}

function scan(store: GridStore, ts = NOW): void {
  store.addScanRow({
    ts,
    symbol: "LINKUSDT",
    role: "incumbent",
    eligible: true,
    unhealthy: false,
    score: 2,
    inputs: JSON.stringify({ range: { lowerBound: 8, upperBound: 9 } }),
  });
  store.addScanRow({
    ts,
    symbol: "ADAUSDT",
    role: "candidate",
    eligible: true,
    unhealthy: null,
    score: 10,
    inputs: JSON.stringify({ range: { lowerBound: 0.7, upperBound: 0.9 } }),
  });
}

const config = {
  shadowMode: false,
  symbol: "LINKUSDT",
  scanIntervalHours: 6,
};

function refusal(result: ReturnType<typeof prepareManualRotation>): string {
  assert.equal(result.ok, false);
  return result.reason;
}

test("web control is silent when disabled and validates its token before startup when enabled", () => {
  assert.equal(resolveWebControlToken({ webControlEnabled: false }, {}), null);
  assert.throws(
    () => resolveWebControlToken({ webControlEnabled: true }, {}),
    /WEB_CONTROL_TOKEN is not set/,
  );
  assert.throws(
    () => resolveWebControlToken({ webControlEnabled: true }, { WEB_CONTROL_TOKEN: "short" }),
    /too short/,
  );
  assert.equal(resolveWebControlToken({ webControlEnabled: true }, { WEB_CONTROL_TOKEN: TOKEN }), TOKEN);
});

test("an unparseable staged config is captured as invalid rather than unknown", () => {
  const snapshot = captureStagedConfigSnapshot(
    () => {
      throw new SyntaxError("unexpected token near private local content");
    },
    () => NOW,
  );
  assert.deepEqual(snapshot, {
    state: "invalid",
    capturedAtMs: NOW,
    reason: "gridbot.config.json is not valid JSON",
  });
});

test("a token removed from an enabled control plane revokes sessions before startup refuses", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-token-removed-")), "test.db");
  const store = new GridStore(path);
  const auth = new WebAuth({ store, token: TOKEN, alert: async () => true, now: () => NOW });
  const login = await auth.login(TOKEN, "127.0.0.1");
  assert.ok(login.ok);
  store.close();

  assert.throws(
    () => synchronizeControlTokenAtStartup(path, { webControlEnabled: true }, {}),
    /WEB_CONTROL_TOKEN is not set/,
  );
  const reopened = new GridStore(path);
  assert.equal(reopened.webSessions().length, 0);
  reopened.close();
});

test("web control binds to loopback unless a non-loopback address is deliberately configured", () => {
  assert.equal(resolveWebControlBindAddress({}), "127.0.0.1");
  assert.equal(resolveWebControlBindAddress({ WEB_CONTROL_BIND_ADDRESS: "0.0.0.0" }), "0.0.0.0");
  assert.throws(
    () => resolveWebControlBindAddress({ WEB_CONTROL_BIND_ADDRESS: "  " }),
    /WEB_CONTROL_BIND_ADDRESS must not be empty/,
  );
});

test("gateway trust is off unless opted in, and degrades to loopback-only when unreadable", () => {
  const route = "Iface\tDestination\tGateway\tFlags\n" + "eth0\t00000000\t010012AC\t0003\n";
  const ok = (): string => route;
  const missing = (): string => {
    throw new Error("ENOENT");
  };

  assert.equal(resolveTrustedProxyPeer({}, ok), undefined, "off by default");
  assert.equal(resolveTrustedProxyPeer({ WEB_TRUST_PROXY_GATEWAY: "false" }, ok), undefined);
  assert.equal(resolveTrustedProxyPeer({ WEB_TRUST_PROXY_GATEWAY: "true" }, ok), "172.18.0.1");
  assert.equal(resolveTrustedProxyPeer({ WEB_TRUST_PROXY_GATEWAY: " TRUE " }, ok), "172.18.0.1");
  assert.equal(
    resolveTrustedProxyPeer({ WEB_TRUST_PROXY_GATEWAY: "true" }, missing),
    undefined,
    "an unreadable route table falls back to loopback-only rather than trusting everything",
  );
});

test("the deployment testnet override makes a mutable live config unable to run live", () => {
  const live = { useTestnet: false, symbol: "BTCUSDT" };
  assert.equal(applyTestnetOverride(live, {}).useTestnet, false);
  const forced = applyTestnetOverride(live, { SISYPHUS_FORCE_TESTNET: "true" });
  assert.equal(forced.useTestnet, true);
  assert.equal(live.useTestnet, false, "the parsed config object is not mutated");
  assert.ok(Object.isFrozen(forced));
  assert.throws(
    () => applyTestnetOverride(live, { SISYPHUS_FORCE_TESTNET: "false" }),
    /SISYPHUS_FORCE_TESTNET must be exactly "true"/,
  );
});

test("the deployment shadow override makes a mutable paper config unable to place orders", () => {
  const trader = { shadowMode: false, useTestnet: false };
  assert.equal(applyShadowOverride(trader, {}).shadowMode, false);
  const forced = applyShadowOverride(trader, { SISYPHUS_FORCE_SHADOW: "true" });
  assert.equal(forced.shadowMode, true);
  assert.equal(trader.shadowMode, false, "the parsed config object is not mutated");
  assert.ok(Object.isFrozen(forced));
  assert.throws(
    () => applyShadowOverride(trader, { SISYPHUS_FORCE_SHADOW: "yes" }),
    /SISYPHUS_FORCE_SHADOW must be exactly "true"/,
  );
});

test("peer links accept https only — an href on a money page is never a javascript: or bare value", () => {
  assert.deepEqual(resolvePeerLinks({}), { paper: null, live: null });
  assert.deepEqual(resolvePeerLinks({ WEB_LINK_PAPER: " https://vps.tail.ts.net:8444/ " }), {
    paper: "https://vps.tail.ts.net:8444/",
    live: null,
  });
  for (const bad of [
    "javascript:alert(1)",
    "http://vps:8789/",
    "vps:8789",
    "data:text/html,x",
    "https://u:p@vps/",
  ]) {
    assert.equal(resolvePeerLinks({ WEB_LINK_LIVE: bad }).live, null, bad);
  }
});

test("the control token cannot appear in startup text, auth serialization, or event rows", async () => {
  const store = freshStore();
  const auth = new WebAuth({ store, token: TOKEN, alert: async () => true, now: () => NOW });
  await auth.login(TOKEN, "127.0.0.1");
  const observable = [
    LIVE_WEB_CONTROL_WARNING,
    JSON.stringify(auth),
    JSON.stringify(store.recentEvents(20)),
    rotationRefusalReason(new Error("no scan snapshot found")),
    redactControlToken(`request failed around ${TOKEN}`, TOKEN),
  ].join("\n");
  assert.ok(!observable.includes(TOKEN));
  store.close();
});

test("manual rotate and rerange plans come only from a fresh persisted scan", () => {
  const store = freshStore();
  scan(store);
  const rotate = prepareManualRotation({ kind: "rotate", toSymbol: "ADAUSDT" }, store, config, NOW);
  assert.ok(rotate.ok);
  assert.deepEqual(rotate.plan, {
    kind: "rotate",
    origin: "manual",
    fromSymbol: "LINKUSDT",
    toSymbol: "ADAUSDT",
    lowerBound: 0.7,
    upperBound: 0.9,
    disposeQty: "0",
    disposeAuthorized: false,
    scanTs: NOW,
    createdAt: NOW,
  });

  const rerange = prepareManualRotation({ kind: "rerange", toSymbol: "LINKUSDT" }, store, config, NOW);
  assert.ok(rerange.ok);
  assert.equal(rerange.plan.origin, "manual");
  assert.equal(rerange.plan.toSymbol, "LINKUSDT");
  assert.equal(rerange.plan.lowerBound, 8);
  assert.equal(rerange.plan.upperBound, 9);
  assert.equal(rerange.plan.disposeAuthorized, false);
  store.close();
});

test("an open imported SELL refuses a manual re-range while the engine still runs", () => {
  const store = freshStore();
  scan(store);
  store.recordPendingNew({
    clientOrderId: "manual-sell-1",
    symbol: "LINKUSDT",
    side: "SELL",
    generation: 0,
    level: 0,
    price: "9",
    origQty: "1",
    pairClientOrderId: null,
  });
  for (const bounds of [{}, { lowerBound: 8, upperBound: 9 }]) {
    const req = { kind: "rerange", toSymbol: "LINKUSDT", ...bounds } as const;
    assert.match(refusal(prepareManualRotation(req, store, config, NOW)), /imported sell order/);
  }
  store.close();
});

test("manual rotation failures are mapped to the closed web reason set", () => {
  const empty = freshStore();
  assert.deepEqual(prepareManualRotation({ kind: "rotate", toSymbol: "ADAUSDT" }, empty, config, NOW), {
    ok: false,
    reason: "no scan snapshot is available",
    detail: "no scan snapshot found — run npm run scan first",
  });
  assert.equal(
    refusal(
      prepareManualRotation(
        { kind: "rotate", toSymbol: "ADAUSDT" },
        empty,
        { ...config, shadowMode: true },
        NOW,
      ),
    ),
    "shadow mode cannot rotate",
  );
  scan(empty, NOW - 7 * 3_600_000);
  assert.equal(
    refusal(prepareManualRotation({ kind: "rotate", toSymbol: "ADAUSDT" }, empty, config, NOW)),
    "the latest scan is stale",
  );
  empty.close();

  const ineligible = freshStore();
  scan(ineligible);
  assert.equal(
    refusal(prepareManualRotation({ kind: "rotate", toSymbol: "SOLUSDT" }, ineligible, config, NOW)),
    "the requested symbol is not eligible in the latest scan",
  );
  ineligible.close();
});

test("web rotation refuses with a closed reason when held inventory exceeds the cap", () => {
  assert.equal(
    rotationInventoryRefusal(25, 10),
    "held inventory exceeds the rotation cap; use npm run rotate -- --dispose",
  );
  assert.equal(rotationInventoryRefusal(10, 10), null);
});

test("a stop deferred behind halt cleanup is reported as queued, not ignored", () => {
  const message = stopQueuedMessage("SIGINT");
  assert.match(message, /stop queued — finishing halt cleanup first/);
  assert.doesNotMatch(message, /ignored/);
});

test("startup relies on completed schema migration and refuses quarantine or a retired source", () => {
  const migrated = freshStore();
  migrated.setMeta("schemaVersion", "11");
  assert.doesNotThrow(() => assertStartupLedgerReady(migrated, "BTCUSDT", "testnet"));
  migrated.close();

  const quarantined = freshStore();
  quarantined.activateQuarantine("BTCUSDT", "unexplained terminal execution");
  assert.throws(
    () => assertStartupLedgerReady(quarantined, "BTCUSDT", "testnet"),
    /active quarantine.*resolve\/import-and-clear/i,
  );
  quarantined.close();

  const retiredSource = freshStore();
  retiredSource.setMeta(
    "migrationTransfer",
    JSON.stringify({
      version: 2,
      transferId: "handoff-1",
      symbol: "BTCUSDT",
      state: "exported",
      exportedAt: NOW,
      lastPlacementAt: NOW - 1,
      configFingerprint: "test-fingerprint",
      geometry: { lowerBound: 50_000, upperBound: 60_000, numGrids: 10 },
    }),
  );
  assert.throws(
    () => assertStartupLedgerReady(retiredSource, "BTCUSDT", "testnet"),
    /exported.*refusing.*source/i,
  );
  retiredSource.close();
});

test("startup refuses a database stamped for a different trading environment", () => {
  const store = freshStore();
  assertStartupLedgerReady(store, "BTCUSDT", "testnet");
  assert.throws(
    () => assertStartupLedgerReady(store, "BTCUSDT", "live"),
    /database ledger environment is TESTNET.*running config is LIVE.*separate LIVE database.*refusing to mix/i,
  );
  store.close();
});

// ---- post-reconnect decision (a reconnect is not a reason to cancel BUYs) ----

function reportWith(overrides: Partial<ReconcileReport>): ReconcileReport {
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
    ...overrides,
  };
}

test("a reconnect quarantines only on a real ledger/exchange disagreement", () => {
  assert.equal(postReconnectAction(reportWith({})), "resume");

  // The bug this replaced: ok=false with nothing actually in disagreement is
  // the fee-gated state the engine is already trading through with BUYs
  // paused. Quarantining there cancels every open BUY because Binance
  // dropped a socket, and blocks the restart afterwards.
  assert.equal(postReconnectAction(reportWith({ ok: false })), "resume-deferred");
  assert.equal(
    postReconnectAction(reportWith({ ok: false, feeGaps: ["g1_B_L3: commission with no asset"] })),
    "resume-deferred",
  );

  for (const disagreement of [
    { unexplained: ["someone_elses_order"] },
    { unresolved: ["g1_B_L3: unknown exchange status"] },
    { inventoryDiscrepancies: ["ledger claims 0.0004 base the account does not hold"] },
  ]) {
    assert.equal(postReconnectAction(reportWith({ ok: false, ...disagreement })), "quarantine");
  }
});

test("a mode edit between sessions is refused rather than run against an unlocked ledger", () => {
  const testnet = { useTestnet: true, shadowMode: false };
  assert.doesNotThrow(() => assertLockedLedgerUnchanged("gridbot.db", testnet));
  assert.doesNotThrow(() =>
    assertLockedLedgerUnchanged("gridbot.shadow.db", { useTestnet: true, shadowMode: true }),
  );
  // Editing shadowMode while the bot runs would have pointed the next session
  // at gridbot.shadow.db while the process still held gridbot.db's lock.
  assert.throws(
    () => assertLockedLedgerUnchanged("gridbot.db", { useTestnet: true, shadowMode: true }),
    /gridbot\.shadow\.db.*exclusive lock on gridbot\.db.*start it again/s,
  );
  assert.throws(
    () => assertLockedLedgerUnchanged("gridbot.shadow.db", { useTestnet: false, shadowMode: true }),
    /gridbot\.shadow\.live\.db/,
  );
});

test("stale data restarts the bot only when staleness is what halted it (Amendment 2026-12-23)", async () => {
  const engine = (halted: boolean) => ({
    halted,
    async haltNow() {
      this.halted = true;
    },
  });
  assert.equal(await haltOnStaleData(engine(false), "stale", () => false), true);
  assert.equal(
    await haltOnStaleData(engine(true), "stale", () => false),
    false,
    "already halted: stay halted",
  );
  assert.equal(await haltOnStaleData(engine(false), "stale", () => true), false, "killed during the cleanup");
});

test("startup reconciles again after the fill feed subscribes and before the engine starts", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const subscribed = index.indexOf("engineStarted = true;");
  const second = index.indexOf("await engine.runExclusive(runReconcile)");
  const start = index.indexOf("await engine.start(");
  assert.ok(subscribed > 0 && subscribed < second && second < start, `${subscribed} ${second} ${start}`);
});
