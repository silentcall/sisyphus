import { test } from "node:test";
import assert from "node:assert/strict";

import { buildMenuItems, describeConfig, dbPath, modeOf, loadAppState, type AppState } from "./app.js";
import { buildConfig } from "./config.js";

const CONFIG = buildConfig({ lowerBound: 60500, upperBound: 67500 });

function state(over: Partial<AppState>): AppState {
  return { config: null, configError: null, envExists: false, lastHalt: null, ...over };
}

test("unconfigured: only Setup and Quit are actionable, with hints", () => {
  const items = buildMenuItems(state({}));
  const byId = new Map(items.map((i) => [i.id, i]));
  assert.equal(byId.get("start")!.disabled, true);
  assert.equal(byId.get("start")!.hint, "run Setup first");
  assert.equal(byId.get("flatten")!.disabled, true);
  assert.equal(byId.get("events")!.disabled, true);
  assert.equal(byId.get("setup")!.disabled, false);
  assert.equal(byId.get("quit")!.disabled, false);
});

test("configured but no .env: start/flatten blocked with a credentials hint", () => {
  const items = buildMenuItems(state({ config: CONFIG }));
  const start = items.find((i) => i.id === "start")!;
  assert.equal(start.disabled, true);
  assert.ok(start.hint!.includes(".env"));
  assert.equal(items.find((i) => i.id === "events")!.disabled, false, "events only need a config");
});

test("fully configured: start enabled and labeled with mode and symbol", () => {
  const items = buildMenuItems(state({ config: CONFIG, envExists: true }));
  const start = items.find((i) => i.id === "start")!;
  assert.equal(start.disabled, false);
  assert.ok(start.label.includes("TESTNET BTCUSDT"), start.label);
  assert.equal(items.find((i) => i.id === "flatten")!.disabled, false);
});

test("modeOf and dbPath reflect shadow/testnet/live", () => {
  assert.equal(modeOf(CONFIG), "TESTNET");
  assert.equal(modeOf({ ...CONFIG, shadowMode: true }), "SHADOW");
  assert.equal(modeOf({ ...CONFIG, useTestnet: false }), "LIVE");
  assert.equal(dbPath(CONFIG), "gridbot.db");
  assert.equal(dbPath({ shadowMode: true, useTestnet: true }), "gridbot.shadow.db");
});

test("describeConfig summarizes the deploy or says it's missing", () => {
  assert.ok(describeConfig(state({})).includes("not configured"));
  const desc = describeConfig(state({ config: CONFIG }));
  assert.ok(desc.includes("TESTNET"));
  assert.ok(desc.includes("[60500, 67500]"));
  assert.ok(desc.includes("10 grids"));
});

test("loadAppState survives a broken config and reports env presence", () => {
  const broken = loadAppState({
    loadConfig: () => {
      throw new Error("bad json");
    },
    exists: () => true,
  });
  assert.equal(broken.config, null);
  assert.equal(broken.configError, "bad json");
  assert.equal(broken.envExists, true);

  const ok = loadAppState({ loadConfig: () => CONFIG, exists: () => false });
  assert.equal(ok.config, CONFIG);
  assert.equal(ok.envExists, false);
});
