// Typed configuration: defaults, validation, fingerprint (BUILD_SPEC.md Section 5).
// Config is read once at startup and frozen. No runtime mutation of live-trading flags.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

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
  /** Fee per side as a fraction (0.001 = 0.10%; 0.00075 with BNB discount). */
  feePctPerSide: number;
  /** Grid step %% must be at least this multiple of the round-trip fee %%. */
  minSpacingFeeMultiple: number;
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
});

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(CONFIG_DEFAULTS),
  "lowerBound",
  "upperBound",
]);

export class ConfigError extends Error {
  readonly errors: readonly string[];
  constructor(errors: readonly string[]) {
    super(`invalid configuration (${errors.length} error${errors.length === 1 ? "" : "s"}):\n` +
      errors.map((e) => `  - ${e}`).join("\n"));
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
export function buildConfig(raw: unknown): GridBotConfig {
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
  const num = (key: keyof GridBotConfig, opts: { min?: number; max?: number; integer?: boolean; required?: boolean } = {}): number => {
    const v = merged[key];
    if (v === undefined) {
      errors.push(opts.required
        ? `${key} is required — set it near the current market price at deploy time`
        : `${key} is required`);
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
  const pauseBuysOnRangeExit = bool("pauseBuysOnRangeExit");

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
  const feePctPerSide = num("feePctPerSide", { min: Number.MIN_VALUE, max: 0.05 });
  const minSpacingFeeMultiple = num("minSpacingFeeMultiple", { min: 1 });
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
    isFiniteNumber(lowerBound) && isFiniteNumber(upperBound) && upperBound > lowerBound &&
    isFiniteNumber(numGrids) && numGrids >= 2 &&
    isFiniteNumber(feePctPerSide) && isFiniteNumber(minSpacingFeeMultiple)
  ) {
    const stepQuote = (upperBound - lowerBound) / numGrids;
    const stepPctWorst = (stepQuote / upperBound) * 100;
    const roundTripFeePct = 2 * feePctPerSide * 100;
    const requiredPct = minSpacingFeeMultiple * roundTripFeePct;
    if (stepPctWorst < requiredPct) {
      errors.push(
        `fee-aware spacing violated: grid step is ${stepPctWorst.toFixed(4)}% at the top of the range, ` +
        `but must be >= ${requiredPct.toFixed(4)}% ` +
        `(minSpacingFeeMultiple ${minSpacingFeeMultiple} x round-trip fee ${roundTripFeePct.toFixed(4)}%). ` +
        `Widen the range, reduce numGrids, or lower fees (BNB discount: feePctPerSide 0.00075).`,
      );
    }
  }

  if (errors.length > 0) throw new ConfigError(errors);

  return Object.freeze({
    useTestnet, shadowMode, symbol, lowerBound, upperBound, numGrids,
    quotePerOrder, totalQuoteCapital, feePctPerSide, minSpacingFeeMultiple,
    volWindowMin, volBaselineMin, volRatioMax, spikeCandlePct, spikeCooldownMin,
    spreadMaxRatio, emaPeriod, emaSlopeMaxPct, pauseBuysOnRangeExit, maxDailyLossQuote,
    maxUnrealizedLossQuote, staleDataHaltSec, telegramEnabled,
  });
}

/** Load gridbot.config.json (or another path), merge over defaults, validate, freeze. */
export function loadConfigFile(path = "gridbot.config.json"): GridBotConfig {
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
  return buildConfig(parsed);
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
