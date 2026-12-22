import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfig } from "./config.js";
import { lastClosedCandleClose, startupRangeDecision, startupRiskHalt, verifyAlertChannel } from "./index.js";
import { ConfigError } from "./config.js";
import { GridStore } from "./state.js";
import { RiskMonitor, type RiskConfig } from "./risk.js";
import { TelegramAlerts } from "./alerts.js";
import { alertStartupRefusalFromEnv } from "./startupAlert.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STARTUP_REFUSAL_ALERT_FILE,
  STARTUP_REFUSAL_ALERT_INTERVAL_MS,
  clearStartupRefusalRecord,
  alertStartupRefusal,
  redactSecrets,
  refusalKey,
  shouldAlertRefusal,
  type RefusalAlertRecord,
} from "./startupAlert.js";

// Range [50000, 60000], 8 grids by default: one step is 1250.
const PAUSE = buildConfig({ lowerBound: 50000, upperBound: 60000, pauseBuysOnRangeExit: true });
const HALT = buildConfig({ lowerBound: 50000, upperBound: 60000, pauseBuysOnRangeExit: false });

test("Amendment 2026-09-24 B: a fresh grid out of range still refuses, with the margin rule", () => {
  const d = startupRangeDecision(PAUSE, 65000, 65000, false, true);
  assert.equal(d.kind, "refuse");
  assert.match((d as { message: string }).message, /not inside \[50000, 60000\]/);
  assert.equal(
    startupRangeDecision(PAUSE, 59900, 59900, false, true).kind,
    "refuse",
    "the margin band refuses a fresh grid",
  );
  assert.equal(startupRangeDecision(PAUSE, 55000, 55000, false, true).kind, "start");
});

test("Amendment 2026-09-24 B: an existing grid starts out of range in its range-exit mode, above or below", () => {
  for (const price of [65000, 45000]) {
    assert.deepEqual(startupRangeDecision(PAUSE, price, price, true, true), {
      kind: "outside",
      mode: "pause-buys",
      reason: `price closed at ${price}, outside grid range [50000, 60000], at startup`,
    });
    assert.equal((startupRangeDecision(HALT, price, price, true, true) as { mode: string }).mode, "halt");
  }
});

test("Amendment 2026-09-24 B: an existing grid in the margin band, or on an edge, starts normally", () => {
  for (const price of [59900, 50100, 60000, 50000, 55000]) {
    assert.equal(startupRangeDecision(HALT, price, price, true, true).kind, "start", String(price));
  }
});

test("review: an existing grid is judged on the closed candle, as a running bot is, never on a quote", () => {
  // The quote pokes above the range; the minute closed inside: a running bot
  // would not halt, so a restarted one does not either.
  assert.equal(startupRangeDecision(HALT, 60003, 59990, true, true).kind, "start");
  // And the other way round: a closed candle outside is outside.
  assert.equal(
    startupRangeDecision(HALT, 55000, 60500, true, true).kind,
    "start",
    "mid inside with margin wins",
  );
  assert.equal(startupRangeDecision(HALT, 60003, 60500, true, true).kind, "outside");
});

test("review: a bad quote or no closed candle refuses, which touches no order, and never halts", () => {
  for (const mid of [0, Number.NaN, -1]) {
    const d = startupRangeDecision(HALT, mid, 55000, true, true);
    assert.equal(d.kind, "refuse", String(mid));
    assert.match((d as { message: string }).message, /no usable price/);
  }
  const d = startupRangeDecision(HALT, 65000, null, true, true);
  assert.equal(d.kind, "refuse");
  assert.match((d as { message: string }).message, /no closed candle/);
  assert.equal(startupRangeDecision(HALT, 65000, 0, true, true).kind, "refuse");
});

test("review: the startup candle is the last CLOSED one, not the minute still open", () => {
  const candles = [
    { openTime: 0, open: 1, high: 1, low: 1, close: 100 },
    { openTime: 60_000, open: 1, high: 1, low: 1, close: 200 },
  ];
  assert.equal(lastClosedCandleClose(candles, 119_999), 100, "the second minute is still open");
  assert.equal(lastClosedCandleClose(candles, 120_000), 200);
  assert.equal(lastClosedCandleClose([], 1), null);
});

test("Amendment 2026-09-24 A: the refusal key ignores the numbers that change on every retry", () => {
  const a =
    "current price 84002.005 is not inside [73196.52, 78663.48] with at least one grid step (683.37) of margin";
  const b =
    "current price 83916.005 is not inside [73196.52, 78663.48] with at least one grid step (683.37) of margin";
  assert.equal(refusalKey(a), refusalKey(b));
  assert.notEqual(refusalKey(a), refusalKey("a rotation is in progress (state FLATTENED)"));
});

test("Amendment 2026-09-24 A: alert once per reason per 6 hours, again on a new reason", () => {
  const t0 = 1_000_000;
  const prev: RefusalAlertRecord = { key: refusalKey("price 1 is bad"), atMs: t0 };
  assert.equal(shouldAlertRefusal(null, "price 1 is bad", t0), true);
  assert.equal(shouldAlertRefusal(prev, "price 2 is bad", t0 + 60_000), false, "same reason, a minute later");
  assert.equal(shouldAlertRefusal(prev, "price 2 is bad", t0 + STARTUP_REFUSAL_ALERT_INTERVAL_MS), true);
  assert.equal(shouldAlertRefusal(prev, "ledger is locked", t0 + 60_000), true, "a different reason");
});

test("Amendment 2026-09-24 A: a delivered alert is recorded; a failed one is retried next restart", async () => {
  let record: RefusalAlertRecord | null = null;
  const sent: string[] = [];
  let deliver = false;
  const deps = {
    readRecord: () => record,
    writeRecord: (r: RefusalAlertRecord) => {
      record = r;
    },
    send: async (text: string) => {
      sent.push(text);
      return deliver;
    },
    nowMs: () => 5_000,
  };
  assert.equal(await alertStartupRefusal("price 84000 is outside", deps), false);
  assert.equal(record, null, "an undelivered alert is not remembered");
  deliver = true;
  assert.equal(await alertStartupRefusal("price 84001 is outside", deps), true);
  assert.deepEqual(record, { key: refusalKey("price 1 is outside"), atMs: 5_000 });
  assert.equal(await alertStartupRefusal("price 84002 is outside", deps), false, "deduplicated");
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /REFUSING TO START/);

  // An unreadable record never blocks the alert.
  const broken = {
    ...deps,
    readRecord: () => {
      throw new Error("corrupt");
    },
  };
  assert.equal(await alertStartupRefusal("x", broken), true);
});

test("Amendment 2026-09-24 A: secrets from the environment never leave in the alert", () => {
  const env = {
    BINANCE_API_SECRET: "s3cr3t-value-123",
    WEB_CONTROL_TOKEN: "tok-abcdefgh",
    BINANCE_API_KEY: "",
  };
  assert.equal(
    redactSecrets("failed with s3cr3t-value-123 and tok-abcdefgh", env),
    "failed with [REDACTED] and [REDACTED]",
  );
});

test("review: a successful start forgets the last refusal, so the same reason later alerts at once", () => {
  const here = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), "gridbot-refusal-")));
  try {
    writeFileSync(STARTUP_REFUSAL_ALERT_FILE, JSON.stringify({ key: "a rotation is in progress", atMs: 1 }));
    clearStartupRefusalRecord();
    assert.equal(existsSync(STARTUP_REFUSAL_ALERT_FILE), false);
    clearStartupRefusalRecord(); // nothing to clear is fine
  } finally {
    process.chdir(here);
  }
  // Wired where the session counts as started, after the start markers.
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const started = index.indexOf('store.setMeta("lastStartAt", String(Date.now()));');
  const cleared = index.indexOf("clearStartupRefusalRecord();");
  assert.ok(started > 0 && cleared > started && cleared - started < 300);
});

test("review: an existing grid whose range changed since it was built is judged as a new grid, and refuses", () => {
  // A hand-typed range that misses the price: before this, a hard-halt bot
  // would have cancelled every order over a typo.
  for (const cfg of [HALT, PAUSE]) {
    const d = startupRangeDecision(cfg, 65000, 65000, true, false);
    assert.equal(d.kind, "refuse");
    assert.match((d as { message: string }).message, /the grid's range changed since it was built/);
  }
  // A changed config that the price sits inside starts as usual.
  assert.equal(startupRangeDecision(HALT, 55000, 55000, true, false).kind, "start");
  // Unchanged: the grid is the one a running bot had.
  assert.equal(startupRangeDecision(HALT, 65000, 65000, true, true).kind, "outside");
});

test("review 2026-09-29: only the grid's geometry decides 'unchanged'; a risk limit saved out of range does not strand it", async () => {
  const { gridGeometryUnchanged, gridGeometryKey, GRID_GEOMETRY_META } = await import("./index.js");
  const meta = new Map<string, string>();
  const store = { getMeta: (k: string) => meta.get(k) };
  const running = buildConfig({ lowerBound: 50000, upperBound: 60000, pauseBuysOnRangeExit: true });
  meta.set(GRID_GEOMETRY_META, gridGeometryKey(running));
  meta.set("configFingerprint", "old-fingerprint");
  // Save and restart tightened a loss limit and resized orders: same grid.
  const tightened = buildConfig({
    lowerBound: 50000,
    upperBound: 60000,
    pauseBuysOnRangeExit: true,
    maxDailyLossQuote: 5,
    quotePerOrder: 10,
  });
  assert.equal(gridGeometryUnchanged(store, tightened, "new-fingerprint"), true);
  assert.equal(
    startupRangeDecision(tightened, 65000, 65000, true, true).kind,
    "outside",
    "starts paused, not refused",
  );
  // A different range, grid count or pair is a different grid.
  for (const over of [{ upperBound: 61000 }, { numGrids: 9 }, { symbol: "ETHUSDT" }]) {
    assert.equal(
      gridGeometryUnchanged(store, { ...running, ...over }, "old-fingerprint"),
      false,
      JSON.stringify(over),
    );
  }
  // A ledger from before the geometry was recorded: the whole fingerprint, as before.
  meta.delete(GRID_GEOMETRY_META);
  assert.equal(gridGeometryUnchanged(store, tightened, "old-fingerprint"), true);
  assert.equal(gridGeometryUnchanged(store, tightened, "new-fingerprint"), false);
  // Written only after startup passed the range decision.
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const decided = index.indexOf('if (startupRange.kind === "refuse") throw new ConfigError');
  const written = index.indexOf("store.setMeta(GRID_GEOMETRY_META, gridGeometryKey(config));");
  assert.ok(decided > 0 && written > decided);
});

// ---- Amendment 2026-10-17: Layer 2 before the first order; a proven alert channel ----

const RISK_CFG: RiskConfig = {
  symbol: "BTCUSDT",
  lowerBound: 50000,
  upperBound: 60000,
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
  pauseBuysOnRangeExit: true,
  useTestnet: true,
  shadowMode: false,
};
const T0 = Date.UTC(2026, 9, 17, 14, 30, 0);

function riskStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-startup-risk-")), "test.db"));
}

test("2026-10-17: a daily-loss breach already in the ledger blocks arming at startup", () => {
  const store = riskStore();
  const risk = new RiskMonitor(RISK_CFG, store);
  assert.equal(startupRiskHalt(risk, T0, 55000), null, "a clean ledger starts");
  store.recordCycle({
    symbol: "BTCUSDT",
    environment: "testnet",
    generation: 1,
    level: 1,
    qty: "0.002",
    buyClientOrderId: "b",
    sellClientOrderId: "s",
    buyQuote: 110,
    sellQuote: 80,
    feeQuote: 0.1,
    pnlQuote: -30.1,
    closedAt: T0 - 60_000,
  });
  const halt = startupRiskHalt(risk, T0, 55000);
  assert.match(halt ?? "", /daily realized loss -30\.10 breaches maxDailyLossQuote 25/);
  // The same loss yesterday is not today's breach: the day rolls at UTC midnight.
  assert.equal(startupRiskHalt(risk, T0 + 24 * 3_600_000, 55000), null);
  store.close();
});

test("2026-10-17: an unrealized-loss breach blocks arming, judged at the startup price", () => {
  const store = riskStore();
  const risk = new RiskMonitor(RISK_CFG, store);
  store.recordPendingNew({
    clientOrderId: "g1_B_L2_x",
    symbol: "BTCUSDT",
    side: "BUY",
    generation: 1,
    level: 2,
    price: "55000.00",
    origQty: "0.002",
  });
  store.applyOrderState({
    clientOrderId: "g1_B_L2_x",
    status: "FILLED",
    executedQty: "0.002",
    cummulativeQuoteQty: "110.00",
  });
  assert.equal(startupRiskHalt(risk, T0, 51000), null, "-8 on 110 is inside the 30 limit");
  assert.match(startupRiskHalt(risk, T0, 39000) ?? "", /unrealized loss/, "-32 is not");
  store.close();
});

test("2026-10-17: startup wiring: Layer 2 runs before start(), and the alert check before any engine exists", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const at = (needle: string): number => {
    const i = index.indexOf(needle);
    assert.ok(i >= 0, `index.ts lost: ${needle}`);
    return i;
  };
  assert.ok(at("const startupHalt = startupRiskHalt(") < at("await engine.start(lastBid, lastAsk)"));
  assert.ok(at("await verifyAlertChannel(") < at("const engine: Engine = new Engine("));
  // The halt is issued after lastStartAt, so `scan` reads the bot as halted.
  assert.ok(at('store.setMeta("lastStartAt"') < at("void engine.haltNow(`at startup: ${startupHalt}`)"));
  // And the engine is never started on a breach.
  assert.match(index, /if \(startupHalt === null\) \{\s*await engine\.start\(lastBid, lastAsk\);/);
});

test("2026-10-17: a rejected alert channel refuses live; an unreachable one only warns", async () => {
  const channel = (respond: () => Response | never) =>
    new TelegramAlerts({
      enabled: true,
      botToken: "123:abc",
      chatId: "42",
      fetchFn: (async () => respond()) as typeof fetch,
    });
  const live = { requireDelivery: true };
  const paper = { requireDelivery: false };
  const ok = () => new Response("{}", { status: 200 });
  const wrongToken = () => new Response("{}", { status: 401 });
  const outage = () => new Response("{}", { status: 503 });
  const rateLimited = () => new Response("{}", { status: 429 });
  const networkDown = (): never => {
    throw new TypeError("fetch failed");
  };

  assert.equal(await verifyAlertChannel(channel(ok), "ping", live), "delivered");
  // A wrong token: Telegram answers 401, which no waiting fixes.
  assert.equal(
    await verifyAlertChannel(channel(wrongToken), "ping", paper),
    "rejected",
    "testnet keeps running",
  );
  await assert.rejects(
    () => verifyAlertChannel(channel(wrongToken), "ping", live),
    ConfigError,
    "live refuses",
  );
  // A transient failure proves nothing about the credentials. Refusing would
  // leave a supervised restart looping while live orders rest unmanaged.
  for (const down of [outage, rateLimited, networkDown]) {
    assert.equal(await verifyAlertChannel(channel(down), "ping", live), "unreachable", down.name);
  }
  // A channel the operator turned off is theirs to have turned off.
  const off = new TelegramAlerts({ enabled: false, botToken: null, chatId: null });
  assert.equal(await verifyAlertChannel(off, "ping", live), "disabled");
});

test("2026-10-17: nothing async can run between a skipped start() and the startup halt", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const from = index.indexOf("const startupHalt = startupRiskHalt(");
  const to = index.indexOf("void engine.haltNow(`at startup: ${startupHalt}`)");
  assert.ok(from >= 0 && to > from);
  const code = index
    .slice(from, to)
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.equal(
    (code.match(/\bawait\b/g) ?? []).length,
    1,
    "the only await is engine.start() in the not-halted branch",
  );
  assert.match(code, /await engine\.start\(lastBid, lastAsk\)/);
});

test("2026-10-17: the refusal of 'live without Telegram' is itself alerted, not swallowed by the same flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-refusal-"));
  const cwd = process.cwd();
  const realFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  const sent: string[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    process.chdir(dir);
    process.env["TELEGRAM_BOT_TOKEN"] = "123:abc";
    process.env["TELEGRAM_CHAT_ID"] = "42";
    delete process.env["SISYPHUS_FORCE_SHADOW"];
    delete process.env["SISYPHUS_FORCE_TESTNET"];
    // Live by the file, Telegram off: exactly what the new rule refuses.
    writeFileSync(
      "gridbot.config.json",
      JSON.stringify({ useTestnet: false, shadowMode: false, telegramEnabled: false }),
    );
    await alertStartupRefusalFromEnv("telegramEnabled cannot be false on live", "LIVE BTCUSDT");
    assert.equal(sent.length, 1, "the refusal reaches the operator");
    assert.match(sent[0]!, /telegramEnabled cannot be false on live/);

    // A testnet file that silenced Telegram stays silent: that is allowed.
    sent.length = 0;
    rmSync("gridbot.config.json");
    writeFileSync(
      "gridbot.config.json",
      JSON.stringify({ useTestnet: true, shadowMode: false, telegramEnabled: false }),
    );
    rmSync(STARTUP_REFUSAL_ALERT_FILE, { force: true });
    await alertStartupRefusalFromEnv("some other refusal", "TESTNET BTCUSDT");
    assert.equal(sent.length, 0);
  } finally {
    process.chdir(cwd);
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
});
