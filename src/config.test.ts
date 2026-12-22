import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildConfig,
  configFingerprint,
  loadCredentials,
  writeFileAtomic,
  ConfigError,
  CONFIG_DEFAULTS,
} from "./config.js";

// A comfortably valid deploy config: step = 1000 = 1.67% of upperBound,
// required spacing with defaults = 4 x 0.2% = 0.8%.
const VALID = { lowerBound: 50000, upperBound: 60000 };

function errorsOf(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ConfigError, `expected ConfigError, got ${e}`);
    return e.errors;
  }
  assert.fail("expected ConfigError to be thrown");
}

test("valid minimal config gets spec defaults", () => {
  const cfg = buildConfig(VALID);
  assert.equal(cfg.useTestnet, true);
  assert.equal(cfg.shadowMode, false);
  assert.equal(cfg.symbol, "BTCUSDT");
  assert.equal(cfg.numGrids, 10);
  assert.equal(cfg.quotePerOrder, 10);
  assert.equal(cfg.totalQuoteCapital, 120);
  assert.equal(cfg.maxUnrealizedLossQuote, 30);
  assert.equal(cfg.webControlEnabled, false);
  assert.equal(cfg.webControlPort, 8787);
  assert.equal(cfg.lowerBound, 50000);
  assert.equal(cfg.upperBound, 60000);
});

test("config object is frozen (no runtime mutation of live-trading flags)", () => {
  const cfg = buildConfig(VALID);
  assert.throws(() => {
    (cfg as { useTestnet: boolean }).useTestnet = false;
  }, TypeError);
  assert.equal(cfg.useTestnet, true);
});

test("bounds are required with a deploy-time hint", () => {
  const errs = errorsOf(() => buildConfig({}));
  assert.ok(errs.some((e) => e.startsWith("lowerBound is required")));
  assert.ok(errs.some((e) => e.startsWith("upperBound is required")));
});

test("upperBound must exceed lowerBound", () => {
  const errs = errorsOf(() => buildConfig({ lowerBound: 60000, upperBound: 50000 }));
  assert.ok(errs.some((e) => e.includes("must be greater than lowerBound")));
});

test("unknown keys are rejected (typo protection)", () => {
  const errs = errorsOf(() => buildConfig({ ...VALID, numGrid: 12 }));
  assert.ok(errs.some((e) => e.includes('unknown config key "numGrid"')));
});

test("all errors are reported at once, not just the first", () => {
  const errs = errorsOf(() => buildConfig({ lowerBound: -1, upperBound: 0, numGrids: 3.5, symbol: "btc" }));
  assert.ok(errs.length >= 4, `expected >= 4 errors, got: ${errs.join(" | ")}`);
});

test("Stage B precondition: autopilotEnabled requires pauseBuysOnRangeExit", () => {
  const errs = errorsOf(() => buildConfig({ ...VALID, autopilotEnabled: true }));
  assert.ok(errs.some((e) => e.includes("autopilotEnabled requires pauseBuysOnRangeExit")));
  const ok = buildConfig({ ...VALID, autopilotEnabled: true, pauseBuysOnRangeExit: true });
  assert.equal(ok.autopilotEnabled, true);
});

test("BUILD_SPEC 11.14 refuses Stage B autopilot on live and accumulates the error", () => {
  const errs = errorsOf(() =>
    buildConfig({
      ...VALID,
      useTestnet: false,
      autopilotEnabled: true,
      pauseBuysOnRangeExit: false,
    }),
  );
  assert.ok(
    errs.some((e) => e.includes("11.14") && e.includes("live")),
    errs.join(" | "),
  );
  assert.ok(
    errs.some((e) => e.includes("autopilotEnabled requires pauseBuysOnRangeExit")),
    "the live guard must accumulate alongside sibling config errors",
  );

  const liveManual = buildConfig({ ...VALID, useTestnet: false, autopilotEnabled: false });
  assert.equal(liveManual.useTestnet, false);
});

test("fee-aware spacing: too-tight grid refuses to start with explanatory message", () => {
  // step = 100 = ~0.17% of 60000 < required 0.8%
  const errs = errorsOf(() => buildConfig({ lowerBound: 59000, upperBound: 60000 }));
  const msg = errs.find((e) => e.includes("fee-aware spacing violated"));
  assert.ok(msg, `no spacing error in: ${errs.join(" | ")}`);
  assert.ok(msg.includes("0.8000%"), "message must state the required percentage");
  assert.ok(msg.includes("BNB"), "message must mention the BNB discount remedy");
});

test("fee-aware spacing: BNB discount fee loosens the requirement", () => {
  // step 0.6% of upper: fails at 0.001/side (needs 0.8%), passes at 0.00075/side (needs 0.6%).
  const bounds = { lowerBound: 94000, upperBound: 100000 }; // step 600 = 0.6% of 100000
  assert.throws(() => buildConfig(bounds), ConfigError);
  const cfg = buildConfig({ ...bounds, feePctPerSide: 0.00075 });
  assert.equal(cfg.feePctPerSide, 0.00075);
});

test("capital cap: numGrids x quotePerOrder must fit totalQuoteCapital", () => {
  const errs = errorsOf(() => buildConfig({ ...VALID, quotePerOrder: 15 })); // 10 x 15 = 150 > 120
  assert.ok(errs.some((e) => e.includes("capital cap exceeded")));
  // Raising the cap fixes it.
  const cfg = buildConfig({ ...VALID, quotePerOrder: 15, totalQuoteCapital: 150 });
  assert.equal(cfg.quotePerOrder, 15);
});

test("numGrids must be an integer >= 2", () => {
  assert.ok(errorsOf(() => buildConfig({ ...VALID, numGrids: 0 })).some((e) => e.includes("numGrids")));
  assert.ok(errorsOf(() => buildConfig({ ...VALID, numGrids: 7.5 })).some((e) => e.includes("integer")));
});

test("web control port is an unprivileged TCP port", () => {
  for (const webControlPort of [0, 1023, 65536, 8787.5]) {
    const errs = errorsOf(() => buildConfig({ ...VALID, webControlPort }));
    assert.ok(
      errs.some((e) => e.includes("webControlPort")),
      String(webControlPort),
    );
  }
  assert.equal(buildConfig({ ...VALID, webControlPort: 1024 }).webControlPort, 1024);
  assert.equal(buildConfig({ ...VALID, webControlPort: 65535 }).webControlPort, 65535);
});

test("volBaselineMin must exceed volWindowMin", () => {
  const errs = errorsOf(() => buildConfig({ ...VALID, volWindowMin: 60, volBaselineMin: 30 }));
  assert.ok(errs.some((e) => e.includes("volBaselineMin")));
});

test("non-object input is rejected", () => {
  assert.throws(() => buildConfig(null), ConfigError);
  assert.throws(() => buildConfig([]), ConfigError);
  assert.throws(() => buildConfig("useTestnet: true"), ConfigError);
});

test("fee lever (13.1): zero fees are legal but the absolute floor still binds spacing", () => {
  // 0.15% floor: 60 grids over 50k-60k = 166 steps of ~0.17% at top — passes.
  const zeroFee = buildConfig({ ...VALID, feePctPerSide: 0, numGrids: 55, totalQuoteCapital: 600 });
  assert.equal(zeroFee.feePctPerSide, 0);
  // 200 grids -> 0.083% at top: below minStepAbsPct even at zero fees.
  const errs = errorsOf(() =>
    buildConfig({ ...VALID, feePctPerSide: 0, numGrids: 200, totalQuoteCapital: 2100 }),
  );
  assert.ok(
    errs.some((e) => e.includes("minStepAbsPct")),
    errs.join("|"),
  );
});

test("fee lever (13.1): feeOverridesBySymbol resolves the configured symbol's fee at load", () => {
  const cfg = buildConfig({
    ...VALID,
    symbol: "AAAFDUSD",
    quoteAsset: "FDUSD",
    numGrids: 55,
    totalQuoteCapital: 600,
    feeOverridesBySymbol: { AAAFDUSD: 0 },
  });
  assert.equal(cfg.feePctPerSide, 0, "the traded symbol's override IS the effective fee");
  assert.equal(cfg.quoteAsset, "FDUSD");
  const other = buildConfig({ ...VALID, feeOverridesBySymbol: { AAAFDUSD: 0 } });
  assert.equal(other.feePctPerSide, 0.001, "overrides for other symbols leave the base fee alone");

  const errs = errorsOf(() => buildConfig({ ...VALID, feeOverridesBySymbol: { bad: -1 } }));
  assert.ok(
    errs.some((e) => e.includes("feeOverridesBySymbol")),
    errs.join("|"),
  );
});

test("fingerprint is stable across key order and changes with any value", () => {
  const a = configFingerprint(buildConfig({ lowerBound: 50000, upperBound: 60000 }));
  const b = configFingerprint(buildConfig({ upperBound: 60000, lowerBound: 50000 }));
  const c = configFingerprint(buildConfig({ ...VALID, numGrids: 11 }));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{12}$/);
});

test("credentials: happy path, telegram optional when disabled", () => {
  const env = { BINANCE_API_KEY: "k", BINANCE_API_SECRET: "s" };
  const creds = loadCredentials({ telegramEnabled: false }, env);
  assert.equal(creds.apiKey, "k");
  assert.equal(creds.telegramBotToken, null);
});

test("credentials: telegramEnabled requires token and chat id", () => {
  const env = { BINANCE_API_KEY: "k", BINANCE_API_SECRET: "s" };
  const errs = errorsOf(() => loadCredentials({ telegramEnabled: true }, env));
  assert.ok(errs.some((e) => e.includes("TELEGRAM_BOT_TOKEN")));
  assert.ok(errs.some((e) => e.includes("TELEGRAM_CHAT_ID")));
});

test("credentials: missing/blank vars are named but values never leak into errors", () => {
  const secret = "SUPER-SECRET-VALUE";
  const env = { BINANCE_API_KEY: "   ", BINANCE_API_SECRET: secret, TELEGRAM_BOT_TOKEN: secret };
  try {
    loadCredentials({ telegramEnabled: true }, env);
    assert.fail("expected ConfigError");
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.ok(e.message.includes("BINANCE_API_KEY"));
    assert.ok(!e.message.includes(secret), "error message must not contain env values");
  }
});

test("defaults object matches the spec Section 5 values", () => {
  assert.equal(CONFIG_DEFAULTS.feePctPerSide, 0.001);
  assert.equal(CONFIG_DEFAULTS.minSpacingFeeMultiple, 4);
  assert.equal(CONFIG_DEFAULTS.volBaselineMin, 360);
  assert.equal(CONFIG_DEFAULTS.emaPeriod, 200);
  assert.equal(CONFIG_DEFAULTS.maxDailyLossQuote, 25);
  assert.equal(CONFIG_DEFAULTS.staleDataHaltSec, 10);
  assert.equal(CONFIG_DEFAULTS.useTestnet, true, "useTestnet must default to true — spec Section 5");
  assert.equal(CONFIG_DEFAULTS.webControlEnabled, false, "an upgrade must not add an inbound surface");
  assert.equal(CONFIG_DEFAULTS.webControlPort, 8787);
});

// ---- atomic config writes (19.2, step 31) ----

test("writeFileAtomic writes content, honours mode, and leaves no temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-cfg-"));
  const path = join(dir, "gridbot.config.json");

  writeFileAtomic(path, '{"a":1}\n', 0o600);
  assert.equal(readFileSync(path, "utf8"), '{"a":1}\n');
  assert.equal(statSync(path).mode & 0o777, 0o600, "mode is applied before the rename, never after");

  writeFileAtomic(path, '{"a":2}\n');
  assert.equal(readFileSync(path, "utf8"), '{"a":2}\n', "overwrite replaces the whole file");
  assert.deepEqual(readdirSync(dir), ["gridbot.config.json"], "no .tmp debris left behind");
});

test("writeFileAtomic leaves the existing file untouched when the write fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-cfg-"));
  const path = join(dir, "gridbot.config.json");
  writeFileAtomic(path, '{"good":true}\n');

  // A directory where the target lives, but a target path that cannot be
  // renamed onto: renaming a file over a *directory* fails.
  const blocked = join(dir, "blocked");
  mkdirSync(blocked);
  assert.throws(() => writeFileAtomic(blocked, "whatever"));

  assert.equal(readFileSync(path, "utf8"), '{"good":true}\n', "the real config is untouched");
  assert.deepEqual(readdirSync(dir).sort(), ["blocked", "gridbot.config.json"], "temp file cleaned up");
});

test("crash recovery: a config killed mid-rewrite is always complete and parseable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-cfg-"));
  const path = join(dir, "gridbot.config.json");
  const oldText = JSON.stringify({ symbol: "OLDUSDT", lowerBound: 1, upperBound: 2 }, null, 2) + "\n";
  const newText = JSON.stringify({ symbol: "NEWUSDT", lowerBound: 3, upperBound: 4 }, null, 2) + "\n";
  writeFileAtomic(path, oldText);

  const configUrl = new URL("./config.js", import.meta.url).href;
  // The child rewrites the config in a tight loop; we SIGKILL it at an
  // arbitrary moment. Whatever instant it dies, a reader must still find a
  // whole config — that is the property in-place writeFileSync cannot offer.
  for (let round = 0; round < 12; round++) {
    const child = spawn(process.execPath, [
      "-e",
      `import(${JSON.stringify(configUrl)}).then(({ writeFileAtomic }) => {
         const path = ${JSON.stringify(path)};
         const texts = [${JSON.stringify(oldText)}, ${JSON.stringify(newText)}];
         for (let i = 0; ; i++) writeFileAtomic(path, texts[i % 2]);
       });`,
    ]);
    await new Promise((r) => setTimeout(r, 20 + round * 5));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const text = readFileSync(path, "utf8");
    assert.ok(text === oldText || text === newText, `torn config after kill: ${JSON.stringify(text)}`);
    JSON.parse(text); // parseable, i.e. startup would not refuse it
  }
});

test("2026-10-17: live requires Telegram; testnet and the shadow paper instance do not", () => {
  const base = { lowerBound: 50000, upperBound: 60000, telegramEnabled: false };
  assert.throws(
    () => buildConfig({ ...base, useTestnet: false }),
    (e: unknown) =>
      e instanceof ConfigError && e.errors.some((m) => m.includes("telegramEnabled cannot be false on live")),
  );
  assert.doesNotThrow(() => buildConfig({ ...base, useTestnet: true }), "testnet");
  assert.doesNotThrow(
    () => buildConfig({ ...base, useTestnet: false, shadowMode: true }),
    "shadow-live paper instance places no orders",
  );
  assert.doesNotThrow(
    () => buildConfig({ ...base, useTestnet: false, telegramEnabled: true }),
    "live with Telegram",
  );
});

test("2026-10-17: the live-Telegram rule is judged on the EFFECTIVE mode (paper and canary pins)", () => {
  const raw = {
    lowerBound: 50000,
    upperBound: 60000,
    telegramEnabled: false,
    useTestnet: false,
    shadowMode: false,
  };
  // The paper service's volume file may say live + no Telegram: the image pins it to shadow.
  assert.doesNotThrow(() => buildConfig(raw, { SISYPHUS_FORCE_SHADOW: "true" }));
  assert.doesNotThrow(() => buildConfig(raw, { SISYPHUS_FORCE_TESTNET: "true" }));
  assert.throws(() => buildConfig(raw, {}), ConfigError, "no pin: it really is live");
  assert.throws(
    () => buildConfig(raw, { SISYPHUS_FORCE_SHADOW: "yes" }),
    ConfigError,
    "only the exact value pins",
  );
});
