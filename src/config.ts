// Typed configuration: defaults, validation, fingerprint (BUILD_SPEC.md Section 5).
// Config is read once at startup and frozen. No runtime mutation of live-trading flags.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export interface GridBotConfig {
  /** Trade against testnet.binance.vision. Live requires explicitly flipping this. */
  useTestnet: boolean;
  /** Full engine on live data, but order placement is a logged no-op with simulated fills. */
  shadowMode: boolean;
  symbol: string;
  /** Bottom of the grid range, in quote currency. Set near current market at deploy time. */
  lowerBound: number;
  /** Top of the grid range, in quote currency. Set near current market at deploy time. */
  upperBound: number;
  /** Number of grid intervals; the ladder has numGrids + 1 price levels. */
  numGrids: number;
  /** Quote currency per order. Hard-floored at 1.5x symbol minNotional (checked at startup vs exchangeInfo). */
  quotePerOrder: number;
  /** Hard cap: startup fails if numGrids x quotePerOrder exceeds it. */
  totalQuoteCapital: number;
  /** Fee per side as a fraction (0.001 = 0.10%; 0.00075 with BNB discount;
   *  0 is legal for zero-maker-fee promos). Resolved through
   *  feeOverridesBySymbol for the configured symbol at load time. */
  feePctPerSide: number;
  /** Grid step %% must be at least this multiple of the round-trip fee %%. */
  minSpacingFeeMultiple: number;
  /** 13.1: absolute spacing floor in PERCENT — step must clear
   *  max(fee floor, this). Below ~0.15%, spread + tick noise eats the cycle
   *  even at zero fees. */
  minStepAbsPct: number;
  /** 13.1: per-symbol maker fee overrides (fraction/side, 0 allowed) for
   *  fee promos; any symbol not listed uses feePctPerSide. */
  feeOverridesBySymbol: Readonly<Record<string, number>>;
  /** 13.1: quote asset for the scanner universe (0-fee promos are usually
   *  FDUSD-quoted; default USDT). */
  quoteAsset: string;
  volWindowMin: number;
  volBaselineMin: number;
  volRatioMax: number;
  spikeCandlePct: number;
  spikeCooldownMin: number;
  spreadMaxRatio: number;
  emaPeriod: number;
  emaSlopeMaxPct: number;
  /** On price closing outside the range: false = hard halt (default), true = pause buys only. */
  pauseBuysOnRangeExit: boolean;
  /** Layer-2 halt: realized daily loss in quote currency. */
  maxDailyLossQuote: number;
  /** Layer-2 halt: mark-to-market loss on bot-held inventory, in quote currency. */
  maxUnrealizedLossQuote: number;
  staleDataHaltSec: number;
  telegramEnabled: boolean;
  /** Remote control stays absent unless this and WEB_CONTROL_TOKEN are both set. */
  webControlEnabled: boolean;
  /** Localhost listener only; the reverse proxy owns the public/TLS endpoint. */
  webControlPort: number;

  // ---- Autopilot (BUILD_SPEC.md Section 11). Stage A commands always work;
  // ---- autopilotEnabled gates only the Stage B scheduler.
  autopilotEnabled: boolean;
  scanIntervalHours: number;
  /** Symbols scanned in depth, by 24h quote volume (API weight budget). */
  universeTop: number;
  /** LIVE eligibility floor (quote); testnet substitutes liveness >= 0.5. */
  minQuoteVolume24h: number;
  /** Base assets excluded from the universe (stablecoins, wrapped/pegged). */
  excludedBases: readonly string[];
  /** H1: price outside range more than this % of the last 24 h. */
  unhealthyOutOfRangePct: number;
  /** H2: fewer cycles/day than this over 72 h (after 72 h tenure). */
  starvationCyclesPerDay: number;
  /** H3: Layer-1 gate red more than this % of the last 24 h. */
  unhealthyGateRedPct: number;
  /** H4: unrealized loss at or beyond this % of maxUnrealizedLossQuote, sustained. */
  nearHaltUnrealizedPct: number;
  /** R1: incumbent must be unhealthy continuously this many hours. */
  unhealthyPersistHours: number;
  /** R2: candidate score must be at least this multiple of the incumbent's (floored at 1/day). */
  minScoreImprovement: number;
  /** R3: minimum days between rotations. */
  dwellDays: number;
  /** R4: Stage B rotation budget per trailing 30 days (manual rotations exempt). */
  maxRotationsPer30d: number;
  /** R5: bot-held inventory (at cost, quote) above this blocks rotation. */
  maxRotateInventoryQuote: number;
  /** Alert cadence gate once rotation has been blocked this long. */
  escalateAfterHours: number;
  /** 13.3: minimum hours between re-ranges (cheaper than rotation dwell). */
  rerangeDwellHours: number;
  /** 13.3: Stage B re-range budget per trailing 30 days (manual exempt). */
  maxRerangesPer30d: number;
  /** 13.3: never re-range while unrealized loss ≥ this % of the Layer-2 max —
   *  a drifted range with heavy inventory is a TREND symptom; re-ranging would
   *  crystallize the loss pattern martingale-style thinking pretends to fix. */
  rerangeMaxUnrealizedPct: number;
  /** Profit banking ledger threshold (11.8). */
  bankThresholdQuote: number;
}

/** Keys with spec defaults. lowerBound/upperBound are deliberately absent: set per deploy. */
export type ConfigDefaults = Omit<GridBotConfig, "lowerBound" | "upperBound">;

export const CONFIG_DEFAULTS: Readonly<ConfigDefaults> = Object.freeze({
  useTestnet: true,
  shadowMode: false,
  symbol: "BTCUSDT",
  numGrids: 10,
  quotePerOrder: 10,
  totalQuoteCapital: 120,
  feePctPerSide: 0.001,
  minSpacingFeeMultiple: 4,
  minStepAbsPct: 0.15,
  feeOverridesBySymbol: Object.freeze({}) as Readonly<Record<string, number>>,
  quoteAsset: "USDT",
  volWindowMin: 30,
  volBaselineMin: 360,
  volRatioMax: 3.0,
  spikeCandlePct: 1.5,
  spikeCooldownMin: 15,
  spreadMaxRatio: 3.0,
  emaPeriod: 200,
  emaSlopeMaxPct: 0.8,
  pauseBuysOnRangeExit: false,
  maxDailyLossQuote: 25,
  maxUnrealizedLossQuote: 30,
  staleDataHaltSec: 10,
  telegramEnabled: true,
  webControlEnabled: false,
  webControlPort: 8787,
  autopilotEnabled: false,
  scanIntervalHours: 6,
  universeTop: 40,
  minQuoteVolume24h: 20_000_000,
  excludedBases: Object.freeze([
    "USDC",
    "TUSD",
    "FDUSD",
    "USDP",
    "EUR",
    "AEUR",
    "WBTC",
    "WBETH",
    "BNSOL",
    "PAXG",
    "XAUT",
  ]) as readonly string[],
  unhealthyOutOfRangePct: 33,
  starvationCyclesPerDay: 0.5,
  unhealthyGateRedPct: 50,
  nearHaltUnrealizedPct: 60,
  unhealthyPersistHours: 24,
  minScoreImprovement: 2.0,
  dwellDays: 5,
  maxRotationsPer30d: 2,
  maxRotateInventoryQuote: 5,
  escalateAfterHours: 72,
  rerangeDwellHours: 48,
  maxRerangesPer30d: 4,
  rerangeMaxUnrealizedPct: 40,
  bankThresholdQuote: 10,
});

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(CONFIG_DEFAULTS),
  "lowerBound",
  "upperBound",
]);

export class ConfigError extends Error {
  readonly errors: readonly string[];
  constructor(errors: readonly string[]) {
    super(
      `invalid configuration (${errors.length} error${errors.length === 1 ? "" : "s"}):\n` +
        errors.map((e) => `  - ${e}`).join("\n"),
    );
    this.name = "ConfigError";
    this.errors = errors;
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Merge raw input over defaults, validate everything, and return a frozen config.
 * Throws ConfigError listing ALL problems at once (refuse to start on any).
 */
export function buildConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): GridBotConfig {
  const errors: string[] = [];

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(["config must be a JSON object"]);
  }
  const input = raw as Record<string, unknown>;

  // Reject unknown keys: a typo'd override silently falling back to a default
  // is dangerous in a trading bot.
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`unknown config key "${key}" (typo?)`);
  }

  const merged: Record<string, unknown> = { ...CONFIG_DEFAULTS, ...input };

  const bool = (key: keyof GridBotConfig): boolean => {
    const v = merged[key];
    if (typeof v !== "boolean") {
      errors.push(`${key} must be true or false, got ${JSON.stringify(v)}`);
      return false;
    }
    return v;
  };
  const num = (
    key: keyof GridBotConfig,
    opts: { min?: number; max?: number; integer?: boolean; required?: boolean } = {},
  ): number => {
    const v = merged[key];
    if (v === undefined) {
      errors.push(
        opts.required
          ? `${key} is required — set it near the current market price at deploy time`
          : `${key} is required`,
      );
      return NaN;
    }
    if (!isFiniteNumber(v)) {
      errors.push(`${key} must be a finite number, got ${JSON.stringify(v)}`);
      return NaN;
    }
    if (opts.integer && !Number.isInteger(v)) errors.push(`${key} must be an integer, got ${v}`);
    if (opts.min !== undefined && v < opts.min) errors.push(`${key} must be >= ${opts.min}, got ${v}`);
    if (opts.max !== undefined && v > opts.max) errors.push(`${key} must be <= ${opts.max}, got ${v}`);
    return v;
  };

  const useTestnet = bool("useTestnet");
  const shadowMode = bool("shadowMode");
  const telegramEnabled = bool("telegramEnabled");
  const webControlEnabled = bool("webControlEnabled");
  const pauseBuysOnRangeExit = bool("pauseBuysOnRangeExit");
  const autopilotEnabled = bool("autopilotEnabled");

  const excludedBasesRaw = merged["excludedBases"];
  let excludedBases: readonly string[] = [];
  if (
    !Array.isArray(excludedBasesRaw) ||
    excludedBasesRaw.some((b) => typeof b !== "string" || b.trim() === "")
  ) {
    errors.push(
      `excludedBases must be an array of non-empty strings, got ${JSON.stringify(excludedBasesRaw)}`,
    );
  } else {
    excludedBases = Object.freeze([...(excludedBasesRaw as string[])]);
  }

  const symbolRaw = merged["symbol"];
  let symbol = "";
  if (typeof symbolRaw !== "string" || !/^[A-Z0-9]{5,20}$/.test(symbolRaw)) {
    errors.push(`symbol must be an uppercase pair like "BTCUSDT", got ${JSON.stringify(symbolRaw)}`);
  } else {
    symbol = symbolRaw;
  }

  const lowerBound = num("lowerBound", { min: Number.MIN_VALUE, required: true });
  const upperBound = num("upperBound", { min: Number.MIN_VALUE, required: true });
  const numGrids = num("numGrids", { integer: true, min: 2, max: 200 });
  const quotePerOrder = num("quotePerOrder", { min: Number.MIN_VALUE });
  const totalQuoteCapital = num("totalQuoteCapital", { min: Number.MIN_VALUE });
  const feePctPerSideRaw = num("feePctPerSide", { min: 0, max: 0.05 });
  const minSpacingFeeMultiple = num("minSpacingFeeMultiple", { min: 1 });
  const minStepAbsPct = num("minStepAbsPct", { min: 0.01, max: 5 });

  const quoteAssetRaw = merged["quoteAsset"];
  let quoteAsset = "";
  if (typeof quoteAssetRaw !== "string" || !/^[A-Z0-9]{2,8}$/.test(quoteAssetRaw)) {
    errors.push(`quoteAsset must be an uppercase asset like "USDT", got ${JSON.stringify(quoteAssetRaw)}`);
  } else {
    quoteAsset = quoteAssetRaw;
  }

  const feeOverridesRaw = merged["feeOverridesBySymbol"];
  let feeOverridesBySymbol: Readonly<Record<string, number>> = Object.freeze({});
  if (typeof feeOverridesRaw !== "object" || feeOverridesRaw === null || Array.isArray(feeOverridesRaw)) {
    errors.push(
      `feeOverridesBySymbol must be an object of { SYMBOL: feeFraction }, got ${JSON.stringify(feeOverridesRaw)}`,
    );
  } else {
    const entries = Object.entries(feeOverridesRaw as Record<string, unknown>);
    const bad = entries.find(
      ([sym, fee]) => !/^[A-Z0-9]{5,20}$/.test(sym) || !isFiniteNumber(fee) || fee < 0 || fee > 0.05,
    );
    if (bad) {
      errors.push(
        `feeOverridesBySymbol entry ${JSON.stringify(bad)} invalid: symbol must be uppercase, fee a fraction in [0, 0.05]`,
      );
    } else {
      feeOverridesBySymbol = Object.freeze(Object.fromEntries(entries as [string, number][]));
    }
  }

  // The configured symbol's fee is resolved HERE, once: everything downstream
  // (engine sim, spacing check, sMin) sees the effective per-symbol fee.
  const feePctPerSide = feeOverridesBySymbol[symbol] ?? feePctPerSideRaw;
  const volWindowMin = num("volWindowMin", { integer: true, min: 5 });
  const volBaselineMin = num("volBaselineMin", { integer: true, min: 10 });
  const volRatioMax = num("volRatioMax", { min: 1 });
  const spikeCandlePct = num("spikeCandlePct", { min: Number.MIN_VALUE });
  const spikeCooldownMin = num("spikeCooldownMin", { min: 1 });
  const spreadMaxRatio = num("spreadMaxRatio", { min: 1 });
  const emaPeriod = num("emaPeriod", { integer: true, min: 10 });
  const emaSlopeMaxPct = num("emaSlopeMaxPct", { min: Number.MIN_VALUE });
  const maxDailyLossQuote = num("maxDailyLossQuote", { min: Number.MIN_VALUE });
  const maxUnrealizedLossQuote = num("maxUnrealizedLossQuote", { min: Number.MIN_VALUE });
  const staleDataHaltSec = num("staleDataHaltSec", { min: 1 });
  const webControlPort = num("webControlPort", { integer: true, min: 1024, max: 65535 });
  const scanIntervalHours = num("scanIntervalHours", { min: 1 });
  const universeTop = num("universeTop", { integer: true, min: 5, max: 100 });
  const minQuoteVolume24h = num("minQuoteVolume24h", { min: 0 });
  const unhealthyOutOfRangePct = num("unhealthyOutOfRangePct", { min: 1, max: 100 });
  const starvationCyclesPerDay = num("starvationCyclesPerDay", { min: 0 });
  const unhealthyGateRedPct = num("unhealthyGateRedPct", { min: 1, max: 100 });
  const nearHaltUnrealizedPct = num("nearHaltUnrealizedPct", { min: 1, max: 100 });
  const unhealthyPersistHours = num("unhealthyPersistHours", { min: 1 });
  const minScoreImprovement = num("minScoreImprovement", { min: 1 });
  const dwellDays = num("dwellDays", { min: 0 });
  const maxRotationsPer30d = num("maxRotationsPer30d", { integer: true, min: 0 });
  const maxRotateInventoryQuote = num("maxRotateInventoryQuote", { min: 0 });
  const escalateAfterHours = num("escalateAfterHours", { min: 1 });
  const rerangeDwellHours = num("rerangeDwellHours", { min: 1 });
  const maxRerangesPer30d = num("maxRerangesPer30d", { integer: true, min: 0 });
  const rerangeMaxUnrealizedPct = num("rerangeMaxUnrealizedPct", { min: 1, max: 100 });
  const bankThresholdQuote = num("bankThresholdQuote", { min: Number.MIN_VALUE });

  // Cross-field checks (only when the fields themselves parsed).
  if (isFiniteNumber(lowerBound) && isFiniteNumber(upperBound) && upperBound <= lowerBound) {
    errors.push(`upperBound (${upperBound}) must be greater than lowerBound (${lowerBound})`);
  }
  if (isFiniteNumber(volWindowMin) && isFiniteNumber(volBaselineMin) && volBaselineMin <= volWindowMin) {
    errors.push(`volBaselineMin (${volBaselineMin}) must be greater than volWindowMin (${volWindowMin})`);
  }
  if (isFiniteNumber(numGrids) && isFiniteNumber(quotePerOrder) && isFiniteNumber(totalQuoteCapital)) {
    const committed = numGrids * quotePerOrder;
    if (committed > totalQuoteCapital) {
      errors.push(
        `capital cap exceeded: numGrids (${numGrids}) x quotePerOrder (${quotePerOrder}) = ` +
          `${committed} is more than totalQuoteCapital (${totalQuoteCapital})`,
      );
    }
  }

  // Fee-aware spacing invariant (startup hard check, BUILD_SPEC.md Section 2).
  // Evaluated at the TOP of the range where the step is the smallest percentage:
  // if the worst level passes, every level passes.
  if (
    isFiniteNumber(lowerBound) &&
    isFiniteNumber(upperBound) &&
    upperBound > lowerBound &&
    isFiniteNumber(numGrids) &&
    numGrids >= 2 &&
    isFiniteNumber(feePctPerSide) &&
    isFiniteNumber(minSpacingFeeMultiple)
  ) {
    const stepQuote = (upperBound - lowerBound) / numGrids;
    const stepPctWorst = (stepQuote / upperBound) * 100;
    const roundTripFeePct = 2 * feePctPerSide * 100;
    const feeFloorPct = minSpacingFeeMultiple * roundTripFeePct;
    // 13.1: at zero fees the fee floor collapses — the absolute floor takes
    // over so spread + tick noise can never eat the whole cycle.
    const requiredPct = Math.max(feeFloorPct, isFiniteNumber(minStepAbsPct) ? minStepAbsPct : 0);
    if (stepPctWorst < requiredPct) {
      errors.push(
        `fee-aware spacing violated: grid step is ${stepPctWorst.toFixed(4)}% at the top of the range, ` +
          `but must be >= ${requiredPct.toFixed(4)}% ` +
          `(max of minSpacingFeeMultiple ${minSpacingFeeMultiple} x round-trip fee ${roundTripFeePct.toFixed(4)}% ` +
          `and minStepAbsPct ${isFiniteNumber(minStepAbsPct) ? minStepAbsPct : "?"}%). ` +
          `Widen the range, reduce numGrids, or lower fees (BNB discount: feePctPerSide 0.00075).`,
      );
    }
  }

  // Stage B precondition (BUILD_SPEC.md Section 11.10): in hard-halt mode a
  // range exit halts the bot before H1 can accumulate evidence, and a halted
  // bot never rotates — autopilot would silently degrade to advisor-only.
  if (autopilotEnabled === true && pauseBuysOnRangeExit !== true) {
    errors.push(
      "autopilotEnabled requires pauseBuysOnRangeExit: true — " +
        "in hard-halt mode a range exit halts the bot and Stage B can never act (Section 11.10)",
    );
  }

  // BUILD_SPEC.md Section 11.14 deliberately defers autonomous Stage B on
  // live micro. Keep this in the shared validator so setup, startup, the web
  // config writer and every rotation/reconfigure reload enforce one rule.
  if (autopilotEnabled === true && useTestnet === false) {
    errors.push(
      "autopilotEnabled cannot be true on live (useTestnet: false) — " +
        "BUILD_SPEC Section 11.14 defers Stage B until live micro is complete",
    );
  }

  // Amendment 2026-10-17: with real money every halt, quarantine and refusal
  // reaches the operator through Telegram and nothing else. A live bot that was
  // told not to use it can stop trading at 3 a.m. and nobody would know. The
  // paper instance (shadow) places no orders and is exempt.
  // Judged on the EFFECTIVE mode: the paper and canary services are made safe by
  // image-level pins (SISYPHUS_FORCE_SHADOW / _FORCE_TESTNET) applied after the
  // file is read, so their volume file may legitimately say otherwise.
  const pinnedSafe = env["SISYPHUS_FORCE_SHADOW"] === "true" || env["SISYPHUS_FORCE_TESTNET"] === "true";
  if (!pinnedSafe && useTestnet === false && shadowMode === false && telegramEnabled === false) {
    errors.push(
      "telegramEnabled cannot be false on live (useTestnet: false, shadowMode: false) — " +
        "Telegram is the only channel a halt or quarantine reaches you on",
    );
  }

  if (errors.length > 0) throw new ConfigError(errors);

  return Object.freeze({
    useTestnet,
    shadowMode,
    symbol,
    lowerBound,
    upperBound,
    numGrids,
    quotePerOrder,
    totalQuoteCapital,
    feePctPerSide,
    minSpacingFeeMultiple,
    minStepAbsPct,
    feeOverridesBySymbol,
    quoteAsset,
    volWindowMin,
    volBaselineMin,
    volRatioMax,
    spikeCandlePct,
    spikeCooldownMin,
    spreadMaxRatio,
    emaPeriod,
    emaSlopeMaxPct,
    pauseBuysOnRangeExit,
    maxDailyLossQuote,
    maxUnrealizedLossQuote,
    staleDataHaltSec,
    telegramEnabled,
    webControlEnabled,
    webControlPort,
    autopilotEnabled,
    scanIntervalHours,
    universeTop,
    minQuoteVolume24h,
    excludedBases,
    unhealthyOutOfRangePct,
    starvationCyclesPerDay,
    unhealthyGateRedPct,
    nearHaltUnrealizedPct,
    unhealthyPersistHours,
    minScoreImprovement,
    dwellDays,
    maxRotationsPer30d,
    maxRotateInventoryQuote,
    escalateAfterHours,
    bankThresholdQuote,
    rerangeDwellHours,
    maxRerangesPer30d,
    rerangeMaxUnrealizedPct,
  });
}

/** Deployment safety pin for the canary. The mutable volume config may say
 * live; this image-level opt-in wins and the effective config is frozen. */
export function applyTestnetOverride<T extends { useTestnet: boolean }>(
  config: T,
  env: Record<string, string | undefined> = process.env,
): T {
  const override = env["SISYPHUS_FORCE_TESTNET"];
  if (override === undefined) return config;
  if (override !== "true") {
    throw new ConfigError(['SISYPHUS_FORCE_TESTNET must be exactly "true" when set']);
  }
  const effective = Object.freeze({ ...config, useTestnet: true }) as T;
  if (!effective.useTestnet) throw new Error("testnet deployment override assertion failed");
  return effective;
}

/** Deployment safety pin for the paper instance (Amendment 2026-09-15). The
 * mutable volume config may say shadowMode: false; this image-level opt-in
 * wins, so the container holding the paper key can never place an order. */
export function applyShadowOverride<T extends { shadowMode: boolean }>(
  config: T,
  env: Record<string, string | undefined> = process.env,
): T {
  const override = env["SISYPHUS_FORCE_SHADOW"];
  if (override === undefined) return config;
  if (override !== "true") {
    throw new ConfigError(['SISYPHUS_FORCE_SHADOW must be exactly "true" when set']);
  }
  const effective = Object.freeze({ ...config, shadowMode: true }) as T;
  if (!effective.shadowMode) throw new Error("shadow deployment override assertion failed");
  return effective;
}

/** Load gridbot.config.json (or another path), merge over defaults, validate,
 * freeze, and apply deployment safety overrides for every executable. */
export function loadConfigFile(
  path = "gridbot.config.json",
  env: Record<string, string | undefined> = process.env,
): GridBotConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError([
      `config file not found: ${path} — copy gridbot.config.example.json to gridbot.config.json ` +
        `and set lowerBound/upperBound near the current market price`,
    ]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ConfigError([`config file ${path} is not valid JSON: ${(e as Error).message}`]);
  }
  return applyShadowOverride(applyTestnetOverride(buildConfig(parsed), env), env);
}

/**
 * Write a config file atomically (19.2): full content to a temp file in the
 * SAME directory, fsync it, then rename over the target. rename(2) within a
 * filesystem is atomic, so a crash at any instant leaves either the old file
 * or the new one — never a half-written config the next startup would refuse
 * to parse. In-place `writeFileSync` truncates first and has exactly that
 * window; setup.ts and rotate.ts both used to.
 *
 * `mode` is applied to the temp file before the rename, so the target is never
 * momentarily world-readable.
 */
export function writeFileAtomic(path: string, content: string, mode?: number): void {
  const dir = dirname(path);
  // Same directory: rename across filesystems is not atomic (and may fail).
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", mode ?? 0o666);
    // open(2)'s mode is masked by umask; .env at 0600 has to be exact.
    if (mode !== undefined) fchmodSync(fd, mode);
    writeFileSync(fd, content);
    fsyncSync(fd); // durable before the rename, else the rename can outlive the data
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // best effort: the temp file may never have been created
    }
    throw e;
  }
  // fsync the directory so the rename itself survives a power cut. Not
  // supported everywhere (Windows); a failure here is not a write failure.
  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // platform doesn't allow it — the data itself is already durable
  }
}

/**
 * Stable fingerprint of the effective config (sha256 of key-sorted JSON, first 12 hex chars).
 * Logged at startup so every run is attributable to an exact configuration.
 * Contains no credentials — credentials are not part of the config object.
 */
export function configFingerprint(config: GridBotConfig): string {
  const canonical = JSON.stringify(config, Object.keys(config).sort());
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

export interface Credentials {
  apiKey: string;
  apiSecret: string;
  telegramBotToken: string | null;
  telegramChatId: string | null;
}

/**
 * Load credentials from environment variables only (BUILD_SPEC.md Section 7).
 * Error messages name the missing variable but NEVER include values.
 */
export function loadCredentials(
  config: Pick<GridBotConfig, "telegramEnabled">,
  env: Record<string, string | undefined> = process.env,
): Credentials {
  const errors: string[] = [];
  const req = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) {
      errors.push(`${name} is not set — copy .env.example to .env and fill it in (never commit .env)`);
      return "";
    }
    return v;
  };

  const apiKey = req("BINANCE_API_KEY");
  const apiSecret = req("BINANCE_API_SECRET");
  let telegramBotToken: string | null = null;
  let telegramChatId: string | null = null;
  if (config.telegramEnabled) {
    telegramBotToken = req("TELEGRAM_BOT_TOKEN");
    telegramChatId = req("TELEGRAM_CHAT_ID");
  }

  if (errors.length > 0) throw new ConfigError(errors);
  return Object.freeze({ apiKey, apiSecret, telegramBotToken, telegramChatId });
}
