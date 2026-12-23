// Web control write paths (BUILD_SPEC.md 21.4/21.3a, step 43).
//
// Every write stays a thin wrapper over code that already exists and is
// already tested — config.ts's buildConfig and writeFileAtomic, startup's
// range-margin rule, the engine's own halt, and rotate.ts's scan planners.
// PLAN.md v3 adds only state-aware staging guards that keep known engine-level
// geometry hazards unreachable from this lower-friction web surface.
//
// Three protections wrap those wrappers, all required by 21.3a:
//
//   1. An action rate limit per session, separate from the login limiter, so
//      a leaked session cookie has a bounded blast radius.
//   2. A server-side two-step confirm on destructive actions. A JS confirm()
//      dialog proves nothing — a scripted request skips it. The server issues
//      a single-use token bound to the exact action and payload, and refuses
//      the action until that token comes back.
//   3. Every action is logged to the events table AND alerted to Telegram,
//      so the operator learns a control action happened even if they were not
//      the one who triggered it.

import { createHash, randomBytes } from "node:crypto";

import {
  buildConfig,
  configFingerprint,
  ConfigError,
  writeFileAtomic,
  type GridBotConfig,
} from "./config.js";
import type { GridStore } from "./state.js";
import { BACKTEST_COOLDOWN_MS, parseBacktestRequest, type BacktestField } from "./backtestPreview.js";
import type { ControlPhase } from "./sessionTransition.js";

/**
 * The only config keys the web UI may change (21.1: range, step, numGrids,
 * quotePerOrder, capital, risk thresholds).
 *
 * An allowlist, not a blocklist — a key added to the config schema later must
 * be deliberately opened up here, not silently become remotely writable.
 */
export const CONFIG_EDITABLE_KEYS = Object.freeze([
  "lowerBound",
  "upperBound",
  "numGrids",
  "quotePerOrder",
  "totalQuoteCapital",
  "maxDailyLossQuote",
  "maxUnrealizedLossQuote",
] as const);

export type EditableKey = (typeof CONFIG_EDITABLE_KEYS)[number];

/**
 * Review 2026-09-17: settings saved but not yet running, as "key running ->
 * saved" lines, excluding `exclude`. A restart of any kind loads the saved
 * file, so these take effect too and a confirmation must say so. null when
 * the saved file's state is unknown or invalid.
 */
export function pendingSavedChanges(
  running: Pick<GridBotConfig, EditableKey>,
  staged: StagedConfigSnapshot,
  exclude: readonly EditableKey[] = [],
): string[] | null {
  if (staged.state !== "known") return null;
  const lines: string[] = [];
  for (const key of CONFIG_EDITABLE_KEYS) {
    if (exclude.includes(key)) continue;
    if (JSON.stringify(running[key]) !== JSON.stringify(staged.config[key])) {
      lines.push(`${key} ${JSON.stringify(running[key])} -> ${JSON.stringify(staged.config[key])}`);
    }
  }
  return lines;
}

/** Save and restart's lines for saved-but-not-running settings the patch does not itself set. */
function savedButNotRunning(
  running: Partial<Pick<GridBotConfig, EditableKey>>,
  saved: GridBotConfig,
  payload: Record<string, unknown>,
): string[] {
  if (!CONFIG_EDITABLE_KEYS.every((key) => running[key] !== undefined)) {
    return [
      "the running settings could not be compared with the saved file, and the restart loads all of it",
    ];
  }
  const patched = CONFIG_EDITABLE_KEYS.filter((key) => Object.hasOwn(payload, key));
  const pending = pendingSavedChanges(
    running as Pick<GridBotConfig, EditableKey>,
    { state: "known", capturedAtMs: 0, config: saved },
    patched,
  );
  return pending === null || pending.length === 0
    ? []
    : [`also takes effect, because it is saved but not running yet: ${pending.join(", ")}`];
}

/**
 * Keys that get a specific refusal rather than a generic one, because someone
 * WILL try them and the reason matters.
 *
 * `useTestnet` is the important one: going live is a deliberate local edit by
 * a human, never a remote toggle. `symbol` is not a config edit at all — 11.7
 * requires flatten-then-reconcile, which is what the rotate endpoint is for.
 */
export const CONFIG_REFUSED_KEYS: Readonly<Record<string, string>> = Object.freeze({
  useTestnet: "useTestnet is never settable remotely — going live is a deliberate local edit",
  shadowMode: "shadowMode is never settable remotely — it changes what the engine does with real orders",
  symbol:
    "changing the traded symbol needs the flatten-then-reconcile rotation procedure (11.7) — use rotate",
  autopilotEnabled: "autopilot is not remotely togglable in this build",
});

/**
 * Browser-visible config is an explicit allow-list. Keep this verbose: adding
 * a config field must not publish it to an authenticated browser by accident.
 */
export const WEB_CONFIG_KEYS = Object.freeze([
  "useTestnet",
  "shadowMode",
  "symbol",
  "lowerBound",
  "upperBound",
  "numGrids",
  "quotePerOrder",
  "totalQuoteCapital",
  "feePctPerSide",
  "minSpacingFeeMultiple",
  "minStepAbsPct",
  "feeOverridesBySymbol",
  "quoteAsset",
  "volWindowMin",
  "volBaselineMin",
  "volRatioMax",
  "spikeCandlePct",
  "spikeCooldownMin",
  "spreadMaxRatio",
  "emaPeriod",
  "emaSlopeMaxPct",
  "pauseBuysOnRangeExit",
  "maxDailyLossQuote",
  "maxUnrealizedLossQuote",
  "staleDataHaltSec",
  "telegramEnabled",
  "webControlEnabled",
  "webControlPort",
  "autopilotEnabled",
  "scanIntervalHours",
  "universeTop",
  "minQuoteVolume24h",
  "excludedBases",
  "unhealthyOutOfRangePct",
  "starvationCyclesPerDay",
  "unhealthyGateRedPct",
  "nearHaltUnrealizedPct",
  "unhealthyPersistHours",
  "minScoreImprovement",
  "dwellDays",
  "maxRotationsPer30d",
  "maxRotateInventoryQuote",
  "escalateAfterHours",
  "rerangeDwellHours",
  "maxRerangesPer30d",
  "rerangeMaxUnrealizedPct",
  "bankThresholdQuote",
] as const satisfies readonly (keyof GridBotConfig)[]);

export type WebConfigKey = (typeof WEB_CONFIG_KEYS)[number];

export type StagedConfigSnapshot =
  | { state: "unknown" }
  | { state: "invalid"; capturedAtMs: number; reason: string }
  | { state: "known"; capturedAtMs: number; config: GridBotConfig };

export interface WebConfigEntry {
  key: WebConfigKey;
  running: GridBotConfig[WebConfigKey];
  access: "editable" | "refused" | "read-only-other";
  reason?: string;
  staged?: GridBotConfig[WebConfigKey];
}

function sameConfigValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Pure, request-safe projection over config already held in memory. */
export function webConfigPayload(
  running: GridBotConfig,
  staged: StagedConfigSnapshot,
): {
  staged: {
    state: "unknown" | "invalid" | "in-sync" | "different";
    capturedAtMs: number | null;
    differentKeys: WebConfigKey[];
    reason?: string;
  };
  geometry: { refusal: string; restartSummary: string };
  keys: WebConfigEntry[];
} {
  const differentKeys =
    staged.state === "known"
      ? WEB_CONFIG_KEYS.filter((key) => !sameConfigValue(running[key], staged.config[key]))
      : [];
  const keys = WEB_CONFIG_KEYS.map((key): WebConfigEntry => {
    const reason = CONFIG_REFUSED_KEYS[key];
    const access = (CONFIG_EDITABLE_KEYS as readonly string[]).includes(key)
      ? "editable"
      : reason === undefined
        ? "read-only-other"
        : "refused";
    const entry: WebConfigEntry = { key, running: running[key], access };
    if (reason !== undefined) entry.reason = reason;
    if (staged.state === "known") entry.staged = staged.config[key];
    return entry;
  });
  const stagedState =
    staged.state === "known" ? (differentKeys.length === 0 ? "in-sync" : "different") : staged.state;
  return {
    staged: {
      state: stagedState,
      capturedAtMs: staged.state === "unknown" ? null : staged.capturedAtMs,
      differentKeys,
      ...(staged.state === "invalid" ? { reason: staged.reason } : {}),
    },
    geometry: { refusal: STALE_GEOMETRY_REFUSAL, restartSummary: GEOMETRY_RESTART_SUMMARY },
    keys,
  };
}

/** Actions that require the server-side second confirmation (21.3a). */
export type ControlAction =
  "config" | "apply" | "kill" | "stop" | "restart" | "rotate" | "screen" | "backtest";

export const DESTRUCTIVE_ACTIONS: readonly ControlAction[] = [
  "config",
  "apply",
  "kill",
  "stop",
  "restart",
  "rotate",
];

/**
 * Screening is read-only against the market: it ranks the universe and records
 * the result. It places, cancels and moves nothing, so it does not carry the
 * two-step confirmation the destructive actions do.
 *
 * It is still the one action a browser can take that spends exchange weight, so
 * it gets its own cooldown on top of the per-session action cap. Autopilot
 * already scans on its own interval; this exists so an operator does not have to
 * wait hours to see a fresh ranking, not so the universe can be polled.
 */
export const SCREEN_COOLDOWN_MS = 10 * 60_000;

/** Module-scoped so the cooldown survives across sessions: it protects the
 *  exchange weight budget, not one operator's patience. */
let lastScreeningAt = 0;

/** 24.3b: the operator's chosen range from a request, if any. Both bounds as
 *  finite numbers, or neither; anything else is "invalid". */
export function chosenBounds(
  payload: Record<string, unknown>,
): { lowerBound: number; upperBound: number } | null | "invalid" {
  const lower = payload["lowerBound"];
  const upper = payload["upperBound"];
  if (lower === undefined && upper === undefined) return null;
  if (
    typeof lower !== "number" ||
    typeof upper !== "number" ||
    !Number.isFinite(lower) ||
    !Number.isFinite(upper)
  ) {
    return "invalid";
  }
  return { lowerBound: lower, upperBound: upper };
}

/** Test seam: the cooldown is process state, not per-instance state. */
export function resetScreeningCooldown(): void {
  lastScreeningAt = 0;
}

/** 24.2: same reasoning as screening — it fetches history over REST. */
let lastBacktestAt = 0;

/** Test seam for the backtest cooldown. */
export function resetBacktestCooldown(): void {
  lastBacktestAt = 0;
}

/** 21.3a: a valid session is still capped on how often it can act. */
export const MAX_ACTIONS = 10;
export const ACTION_WINDOW_MS = 60_000;

/** A confirmation is deliberately short-lived: it represents "the operator is
 *  looking at this exact change right now", not a standing authorization. */
export const CONFIRM_TTL_MS = 60_000;

export class ActionLimiter {
  readonly #bySession = new Map<string, number[]>();
  readonly #max: number;
  readonly #windowMs: number;

  constructor(opts: { max?: number; windowMs?: number } = {}) {
    this.#max = opts.max ?? MAX_ACTIONS;
    this.#windowMs = opts.windowMs ?? ACTION_WINDOW_MS;
  }

  /** Records an attempt; false means it is over the cap and must be refused. */
  allow(sessionId: string, nowMs: number): boolean {
    const recent = (this.#bySession.get(sessionId) ?? []).filter((t) => t > nowMs - this.#windowMs);
    if (recent.length >= this.#max) {
      this.#bySession.set(sessionId, recent);
      return false;
    }
    recent.push(nowMs);
    this.#bySession.set(sessionId, recent);
    return true;
  }

  /** Drops sessions with no recent activity, so the map cannot grow forever. */
  prune(nowMs: number): void {
    for (const [id, times] of this.#bySession) {
      if (times.every((t) => t <= nowMs - this.#windowMs)) this.#bySession.delete(id);
    }
  }
}

interface PendingConfirm {
  action: ControlAction;
  /** Hash of the payload, so a confirmation cannot be replayed against a
   *  DIFFERENT change than the one the operator was shown. */
  payloadHash: string;
  sessionId: string;
  expiresAtMs: number;
  /** Config confirmations are invalid as soon as their on-disk base changes. */
  configFingerprint?: string;
}

export function payloadHash(action: ControlAction, payload: unknown): string {
  return createHash("sha256")
    .update(`${action}:${JSON.stringify(payload ?? null)}`, "utf8")
    .digest("hex");
}

/**
 * Server-side double-confirm. The first request returns a token and a summary
 * of exactly what will happen; the action only runs when that token comes
 * back. Tokens are single-use, session-bound, payload-bound and expire — so a
 * scripted client cannot skip the step, replay an old confirmation, or have
 * one session confirm another's change.
 */
export class ConfirmStore {
  readonly #pending = new Map<string, PendingConfirm>();
  readonly #ttlMs: number;

  constructor(opts: { ttlMs?: number } = {}) {
    this.#ttlMs = opts.ttlMs ?? CONFIRM_TTL_MS;
  }

  issue(
    action: ControlAction,
    payload: unknown,
    sessionId: string,
    nowMs: number,
    configFp?: string,
  ): string {
    this.#prune(nowMs);
    const token = randomBytes(24).toString("hex");
    this.#pending.set(token, {
      action,
      payloadHash: payloadHash(action, payload),
      sessionId,
      expiresAtMs: nowMs + this.#ttlMs,
      configFingerprint: configFp,
    });
    return token;
  }

  /** Consumes the token. Any mismatch is a refusal, and the token is spent
   *  either way — a wrong guess does not get to be retried. */
  consume(
    token: string,
    action: ControlAction,
    payload: unknown,
    sessionId: string,
    nowMs: number,
    configFp?: string,
  ): "accepted" | "invalid" | "config-changed" {
    this.#prune(nowMs);
    const rec = this.#pending.get(token);
    if (rec === undefined) return "invalid";
    this.#pending.delete(token);
    if (rec.expiresAtMs <= nowMs) return "invalid";
    if (rec.sessionId !== sessionId) return "invalid";
    if (rec.action !== action) return "invalid";
    if (rec.payloadHash !== payloadHash(action, payload)) return "invalid";
    if (rec.configFingerprint !== configFp) return "config-changed";
    return "accepted";
  }

  get size(): number {
    return this.#pending.size;
  }

  #prune(nowMs: number): void {
    for (const [token, rec] of this.#pending) {
      if (rec.expiresAtMs <= nowMs) this.#pending.delete(token);
    }
  }
}

// ---------------------------------------------------------------------------
// Config staging (21.4)
// ---------------------------------------------------------------------------

export interface ConfigPatchResult {
  ok: boolean;
  /** Validation errors straight from config.ts — never reworded here. */
  errors: string[];
  /** Human-readable "old -> new" lines for the confirmation summary. */
  changes: string[];
  /** 21.4: grid shape is startup-only; a write is staged, never applied live. */
  restartRequired: boolean;
}

export const GEOMETRY_KEYS = Object.freeze(["lowerBound", "upperBound", "numGrids"] as const);

export const STALE_GEOMETRY_REFUSAL =
  "a grid-geometry change cannot be staged while any sell orders are still resting — after restart " +
  "they would belong to the previous grid and a new grid would renumber their levels. " +
  "Let them fill, or flatten first.";

export const GEOMETRY_RESTART_SUMMARY =
  "on restart, old buy orders are cancelled and re-placed; old sell orders keep resting at their " +
  "original prices until they fill";

export interface ConfigPatchContext {
  store: Pick<GridStore, "openOrders" | "pendingPairs">;
  currentPrice: number;
  rangeMarginViolation: (config: GridBotConfig, price: number) => string | null;
  /**
   * The limits the RUNNING process started with — not the file's, which a
   * previous staged edit may already have loosened.
   */
  runningLimits?: Pick<GridBotConfig, RiskCeilingKey>;
}

/**
 * Keys where a LARGER number means more money at risk.
 *
 * Remote control may tighten these and never loosen them. Config writes are
 * staged rather than applied live, which looks like containment until you
 * notice that `restart` is also a remote action: a stolen session could raise
 * the loss limits, restart into them, and leave the bot deploying capital with
 * every brake reading as satisfied. Loosening therefore requires local file
 * access plus an operator-initiated restart — the same boundary that already
 * protects `useTestnet`.
 */
export const RISK_CEILING_KEYS = Object.freeze([
  "maxDailyLossQuote",
  "maxUnrealizedLossQuote",
  "totalQuoteCapital",
  "quotePerOrder",
] as const);

export type RiskCeilingKey = (typeof RISK_CEILING_KEYS)[number];

/**
 * Validate a patch against the CURRENT config without writing anything. Used
 * both to build the confirmation summary and, after confirmation, as the gate
 * before the atomic write.
 */
export function validateConfigPatch(
  currentRaw: Record<string, unknown>,
  patch: Record<string, unknown>,
  context: ConfigPatchContext,
): ConfigPatchResult {
  const errors: string[] = [];
  const keys = Object.keys(patch);
  if (keys.length === 0) errors.push("no changes supplied");
  for (const key of keys) {
    if (Object.hasOwn(CONFIG_REFUSED_KEYS, key)) {
      errors.push(CONFIG_REFUSED_KEYS[key]!);
    } else if (!(CONFIG_EDITABLE_KEYS as readonly string[]).includes(key)) {
      errors.push(`${key} is not remotely editable`);
    }
  }
  if (errors.length > 0) return { ok: false, errors, changes: [], restartRequired: true };

  const merged = { ...currentRaw, ...patch };
  let nextConfig: GridBotConfig;
  try {
    // The same validation startup runs. If it passes here it will pass there.
    nextConfig = buildConfig(merged);
  } catch (e) {
    if (e instanceof ConfigError)
      return { ok: false, errors: [...e.errors], changes: [], restartRequired: true };
    throw e;
  }

  if (context.runningLimits) {
    const loosened: string[] = [];
    for (const key of RISK_CEILING_KEYS) {
      if (!Object.hasOwn(patch, key)) continue;
      const running = context.runningLimits[key];
      const next = nextConfig[key];
      if (typeof running === "number" && next > running) {
        loosened.push(
          `${key} may not be raised remotely (${running} -> ${next}) — remote control can tighten risk, ` +
            "never loosen it; edit gridbot.config.json on the host and restart there",
        );
      }
    }
    if (loosened.length > 0) return { ok: false, errors: loosened, changes: [], restartRequired: true };
  }

  const changesGeometry = keys.some((key) => (GEOMETRY_KEYS as readonly string[]).includes(key));
  if (changesGeometry) {
    const hasRestingSell = context.store.openOrders().some((order) => order.side === "SELL");
    if (hasRestingSell || context.store.pendingPairs().length > 0) {
      return { ok: false, errors: [STALE_GEOMETRY_REFUSAL], changes: [], restartRequired: true };
    }
    const marginViolation = context.rangeMarginViolation(nextConfig, context.currentPrice);
    if (marginViolation !== null) {
      return { ok: false, errors: [marginViolation], changes: [], restartRequired: true };
    }
  }

  const changes = keys
    .filter((k) => currentRaw[k] !== patch[k])
    .map((k) => `${k}: ${JSON.stringify(currentRaw[k] ?? null)} -> ${JSON.stringify(patch[k])}`);
  if (changesGeometry && changes.length > 0) changes.push(GEOMETRY_RESTART_SUMMARY);
  return { ok: true, errors: [], changes, restartRequired: true };
}

export type RotationRefusalReason =
  | "a transition is already in flight"
  | "held inventory exceeds the rotation cap; use npm run rotate -- --dispose"
  | "shadow mode cannot rotate"
  | "no scan snapshot is available"
  | "the latest scan is stale"
  | "the requested symbol is not eligible in the latest scan"
  | "the latest scan has no current-symbol range"
  | "the latest scan could not derive a current-symbol range"
  | "the latest scan data is invalid"
  | "the chosen range is not valid"
  | "an imported sell order is still open; wait for it to fill"
  | "the latest scan's range would not start now";

/** 24.3b: a re-range may carry the operator's own range; both bounds or none. */
export interface RerangeRequest {
  kind: "rotate" | "rerange";
  toSymbol: string;
  lowerBound?: number;
  upperBound?: number;
}

export type RotationRequestResult =
  { ok: true; handoff: () => void } | { ok: false; reason: RotationRefusalReason };

export interface ControlDeps {
  store: GridStore;
  /** Current on-disk config as raw JSON (unmerged), for patching. */
  readRawConfig: () => Record<string, unknown>;
  /** Defaults to config.ts's atomic write (step 31). */
  writeConfig?: (json: string) => void;
  /** Refreshes the in-memory staged snapshot from the value just written. */
  onConfigWritten?: (raw: Record<string, unknown>) => void;
  /**
   * Start a market screening in the BACKGROUND and return immediately.
   *
   * The handler must never await this: a scan walks the whole universe, and the
   * request that triggered it shares an event loop with the engine placing
   * orders. Absent = the route does not exist.
   */
  startScreening?: () => { started: boolean; reason?: string };
  /**
   * 24.3a: the re-range plan as the operator must see it BEFORE confirming —
   * summary lines, and a fingerprint of the target (bounds + scan) that binds
   * the confirmation token. Absent = the old one-line summary. Pure read: it
   * never starts anything.
   */
  previewRerange?: (bounds?: {
    lowerBound: number;
    upperBound: number;
  }) => { ok: true; summary: string[]; fingerprint: string } | { ok: false; reason: string };
  /**
   * 24.2: start a backtest of these grid settings in the BACKGROUND, on a
   * worker thread, and return immediately. Never awaited by the handler.
   * Absent = the route does not exist.
   */
  startBacktest?: (
    overrides: Partial<Record<BacktestField, number>>,
    days: number,
  ) => { started: boolean; reason?: string };
  configPath?: string;
  /** The running config: alert context, the risk ceilings a remote patch may
   *  not raise, and the running values Save and restart compares the saved file
   *  against (absent = that confirmation says it could not compare). */
  config: Pick<GridBotConfig, "symbol" | "useTestnet"> &
    Partial<Pick<GridBotConfig, RiskCeilingKey>> &
    Partial<Pick<GridBotConfig, EditableKey>>;
  /** Current lifecycle phase. Config writes are safe only while settled. */
  phase: () => ControlPhase;
  /** Last live midpoint, used to prevent staging a range startup would reject. */
  currentPrice: () => number;
  /** Startup's own range-margin rule, injected to avoid a second copy here. */
  rangeMarginViolation: (config: GridBotConfig, price: number) => string | null;
  /** Same halt the ui.tsx kill switch calls. */
  kill: (reason: string) => Promise<void>;
  /** Same graceful shutdown `q` triggers. */
  stop: (reason: string) => void;
  /** That same shutdown, but exiting non-zero so the supervisor respawns. */
  restart: (reason: string) => void;
  /** Validates and prepares the same rotation request Stage B raises. The
   *  returned handoff stops the engine and runs rotate.ts's state machine. */
  requestRotation: (req: RerangeRequest) => RotationRequestResult;
  alert: (text: string) => Promise<boolean>;
  now?: () => number;
  /**
   * Both are REQUIRED, and deliberately so. An earlier version defaulted them
   * inside the handler (`?? new ActionLimiter()`), which silently constructed
   * a fresh one per request — a rate limiter with no memory limits nothing,
   * and a confirmation store with no memory can never recognise the token it
   * just issued. Making them explicit means a caller cannot forget to hold
   * the state these protections depend on.
   */
  limiter: ActionLimiter;
  confirms: ConfirmStore;
}

export interface ActionOutcome {
  status: number;
  body: Record<string, unknown>;
  /** Runs only after the HTTP response bytes have been flushed. */
  afterResponse?: () => void;
}

/** Records the action and tells the operator, in that order — the event row
 *  survives a Telegram outage. */
function announce(deps: ControlDeps, message: string): void {
  const now = (deps.now ?? Date.now)();
  deps.store.addEvent("web-control", message, now);
  void deps
    .alert(`[${deps.config.useTestnet ? "TESTNET" : "LIVE"} ${deps.config.symbol}] web UI: ${message}`)
    .catch((e: unknown) => {
      deps.store.addEvent("web-control", `alert delivery failed: ${(e as Error).message}`, now);
    });
}

/**
 * Run a control action. `confirmToken` absent (or wrong) on a destructive
 * action returns 409 with a fresh token and a summary — never the action.
 */
export async function runControlAction(
  deps: ControlDeps,
  input: {
    action: ControlAction;
    payload: Record<string, unknown>;
    sessionId: string;
    confirmToken?: string;
  },
): Promise<ActionOutcome> {
  const now = (deps.now ?? Date.now)();
  const { limiter, confirms } = deps;
  const { action, payload, sessionId } = input;

  if (!limiter.allow(sessionId, now)) {
    deps.store.addEvent("web-control", `action ${action} refused: rate limit`, now);
    return { status: 429, body: { error: "too many actions" } };
  }

  if (action === "config" || action === "apply") {
    const phase = deps.phase();
    if (phase !== "running") {
      deps.store.addEvent("web-control", `config action refused while ${phase}`, now);
      return {
        status: 409,
        body: { error: `config changes are unavailable while the engine is ${phase}` },
      };
    }
  }

  // Build the summary first: it is both what the operator confirms and the
  // validation gate, so an invalid change is rejected before any token exists.
  let summary: string[];
  let confirmationFingerprint: string | undefined;
  const runningLimits = RISK_CEILING_KEYS.every((key) => typeof deps.config[key] === "number")
    ? (deps.config as Pick<GridBotConfig, RiskCeilingKey>)
    : undefined;

  switch (action) {
    case "config":
    case "apply": {
      const currentRaw = deps.readRawConfig();
      const patchResult = validateConfigPatch(currentRaw, payload, {
        store: deps.store,
        currentPrice: deps.currentPrice(),
        rangeMarginViolation: deps.rangeMarginViolation,
        ...(runningLimits ? { runningLimits } : {}),
      });
      if (!patchResult.ok)
        return { status: 400, body: { error: "invalid config", errors: patchResult.errors } };
      if (patchResult.changes.length === 0) return { status: 400, body: { error: "no effective change" } };
      const savedConfig = buildConfig(currentRaw);
      summary =
        action === "apply"
          ? [
              ...patchResult.changes,
              // Review 2026-09-22: the restart loads the whole saved file, so
              // settings saved earlier but not running yet take effect too. The
              // saved side is currentRaw, which the fingerprint below binds.
              ...savedButNotRunning(deps.config, savedConfig, payload),
              // 24.3c: the same restart consequences the Restart action states.
              "then restarts the engine now so the change takes effect",
              "if the engine is halted, restarting resumes trading",
              "resting orders are LEFT on the exchange and reconciled on the way back up",
              "if the new config cannot start, the supervisor keeps retrying it — check the logs",
            ]
          : patchResult.changes;
      confirmationFingerprint = configFingerprint(savedConfig);
      break;
    }
    case "kill":
      summary = [
        "halt the engine now and cancel all resting orders",
        "it stays halted, also after a crash or a reboot, until you restart it from here",
      ];
      break;
    case "stop":
      summary = ["stop the engine; resting orders are LEFT on the exchange"];
      break;
    case "restart":
      summary = [
        "restart the engine; resting orders are LEFT on the exchange and reconciled on the way back up",
        "if the engine is halted, restarting resumes trading",
        "any staged config change takes effect now",
        "if the config cannot start, the supervisor keeps retrying it — check the logs",
      ];
      break;
    case "screen": {
      summary = ["screen the universe and record the ranking (reads the market; places no orders)"];
      break;
    }
    case "backtest": {
      // Shape first, then the same config validation startup runs, over the
      // raw file with the EFFECTIVE testnet flag (deployment pins live in the
      // environment) and shadow mode forced, exactly as the lab builds variants.
      const request = parseBacktestRequest(payload);
      if (!request.ok) return { status: 400, body: { error: "invalid backtest", errors: request.errors } };
      try {
        buildConfig({
          ...deps.readRawConfig(),
          ...request.overrides,
          useTestnet: deps.config.useTestnet,
          shadowMode: true,
          autopilotEnabled: false,
        });
      } catch (e) {
        if (e instanceof ConfigError)
          return { status: 400, body: { error: "invalid backtest", errors: [...e.errors] } };
        throw e;
      }
      summary = ["backtest these grid settings on recent history (reads the market; places no orders)"];
      break;
    }
    case "rotate": {
      const to = typeof payload["toSymbol"] === "string" ? payload["toSymbol"] : "";
      const kind = payload["kind"] === "rerange" ? "rerange" : "rotate";
      if (kind === "rotate" && !/^[A-Z0-9]{5,20}$/.test(to)) {
        return { status: 400, body: { error: "invalid symbol" } };
      }
      const chosen = chosenBounds(payload);
      if (chosen === "invalid") {
        return { status: 400, body: { error: "give both the lowest and the highest price, as numbers" } };
      }
      if (chosen !== null && kind !== "rerange") {
        return {
          status: 400,
          body: { error: "a rotation to another symbol takes the scan's range, not a chosen one" },
        };
      }
      if (chosen !== null && deps.previewRerange === undefined) {
        // A chosen range is only ever validated through the preview.
        return { status: 404, body: { error: "not found" } };
      }
      if (kind === "rerange" && deps.previewRerange !== undefined) {
        // 24.3a/b: the plan, and any refusal, before a token exists.
        const preview = deps.previewRerange(chosen ?? undefined);
        if (!preview.ok) {
          deps.store.addEvent("web-control", `rerange refused before confirmation: ${preview.reason}`, now);
          return { status: 400, body: { error: preview.reason } };
        }
        summary = preview.summary;
        confirmationFingerprint = preview.fingerprint;
        break;
      }
      summary = [
        kind === "rerange"
          ? `re-range ${deps.config.symbol} (flatten, reconcile, restart on new bounds)`
          : `rotate ${deps.config.symbol} -> ${to} (flatten, reconcile, restart on the new pair)`,
        "if the engine is halted, restarting resumes trading",
      ];
      break;
    }
  }

  // 21.3a: server-side second confirmation on every destructive action.
  if (DESTRUCTIVE_ACTIONS.includes(action)) {
    const token = input.confirmToken;
    const consumed =
      token === undefined
        ? "invalid"
        : confirms.consume(token, action, payload, sessionId, now, confirmationFingerprint);
    if (consumed === "config-changed") {
      if (action === "rotate") {
        deps.store.addEvent("web-control", "rerange confirmation refused: the plan changed", now);
        return {
          status: 409,
          body: { error: "the plan changed since you were shown this; review it again" },
        };
      }
      deps.store.addEvent("web-control", "config confirmation refused: on-disk config changed", now);
      return { status: 409, body: { error: "the config changed since you were shown this" } };
    }
    if (consumed !== "accepted") {
      const issued = confirms.issue(action, payload, sessionId, now, confirmationFingerprint);
      deps.store.addEvent("web-control", `action ${action} awaiting confirmation`, now);
      return {
        status: 409,
        body: {
          error: "confirmation required",
          confirmToken: issued,
          expiresAtMs: now + CONFIRM_TTL_MS,
          summary,
        },
      };
    }
  }

  switch (action) {
    case "config":
    case "apply": {
      const commitRaw = deps.readRawConfig();
      const commitResult = validateConfigPatch(commitRaw, payload, {
        store: deps.store,
        currentPrice: deps.currentPrice(),
        rangeMarginViolation: deps.rangeMarginViolation,
        ...(runningLimits ? { runningLimits } : {}),
      });
      let commitFingerprint: string | null = null;
      try {
        commitFingerprint = configFingerprint(buildConfig(commitRaw));
      } catch {
        // The merged validation below supplies the useful config errors. A
        // broken base is still a changed base even if this particular patch
        // would happen to repair it.
      }
      if (!commitResult.ok || commitFingerprint !== confirmationFingerprint) {
        deps.store.addEvent("web-control", "config write refused: file changed while applying", now);
        return {
          status: 409,
          body: {
            error: "the config changed while applying; no changes were written",
            ...(!commitResult.ok ? { errors: commitResult.errors } : {}),
          },
        };
      }
      const merged = { ...commitRaw, ...payload };
      const json = JSON.stringify(merged, null, 2) + "\n";
      // Step 31's atomic write: a crash mid-write must never leave a truncated
      // config that startup would refuse.
      (deps.writeConfig ?? ((c: string) => writeFileAtomic(deps.configPath ?? "gridbot.config.json", c)))(
        json,
      );
      deps.onConfigWritten?.(merged);
      if (action === "apply") {
        // 24.3c: one confirmed action. The write is durable (atomic) before the
        // response; the restart runs after it, exactly as the Restart action.
        announce(deps, `config applied — ${commitResult.changes.join("; ")} (restarting now)`);
        return {
          status: 200,
          body: { ok: true, changes: commitResult.changes, restarting: true },
          afterResponse: () => deps.restart("config applied and restart requested (web UI)"),
        };
      }
      announce(deps, `config changed — ${commitResult.changes.join("; ")} (restart required to take effect)`);
      return {
        status: 200,
        body: { ok: true, changes: commitResult.changes, restartRequired: true },
      };
    }
    case "kill":
      announce(deps, "kill switch fired");
      await deps.kill("kill switch (web UI)");
      return { status: 200, body: { ok: true, halted: true } };
    case "stop":
      announce(deps, "stop requested — resting orders left on the exchange");
      return {
        status: 200,
        body: { ok: true, stopping: true },
        afterResponse: () => deps.stop("stop requested (web UI)"),
      };
    case "restart":
      announce(deps, "restart requested — resting orders left on the exchange");
      return {
        status: 200,
        body: { ok: true, restarting: true },
        // Same teardown as stop; only the exit code differs, which is what
        // tells the supervisor to bring the process back.
        afterResponse: () => deps.restart("restart requested (web UI)"),
      };
    case "screen": {
      if (deps.startScreening === undefined) return { status: 404, body: { error: "not found" } };
      const since = now - lastScreeningAt;
      if (lastScreeningAt > 0 && since < SCREEN_COOLDOWN_MS) {
        const retryAfterSec = Math.ceil((SCREEN_COOLDOWN_MS - since) / 1000);
        return {
          status: 429,
          body: {
            error:
              `screening ran ${Math.round(since / 60_000)} min ago; it walks the whole universe, ` +
              "so it is limited to once every 10 minutes",
            retryAfterSec,
          },
        };
      }
      const outcome = deps.startScreening();
      if (!outcome.started) {
        return { status: 409, body: { error: outcome.reason ?? "screening is already running" } };
      }
      lastScreeningAt = now;
      deps.store.addEvent("web-control", "screening started from the control page", now);
      announce(deps, "screening started — the candidates panel updates when it finishes");
      return { status: 202, body: { ok: true, started: true } };
    }
    case "backtest": {
      if (deps.startBacktest === undefined) return { status: 404, body: { error: "not found" } };
      const request = parseBacktestRequest(payload);
      if (!request.ok) return { status: 400, body: { error: "invalid backtest", errors: request.errors } };
      const since = now - lastBacktestAt;
      if (lastBacktestAt > 0 && since < BACKTEST_COOLDOWN_MS) {
        return {
          status: 429,
          body: {
            error:
              "a backtest ran moments ago; it fetches history from the exchange, so it is limited to once every 2 minutes",
            retryAfterSec: Math.ceil((BACKTEST_COOLDOWN_MS - since) / 1000),
          },
        };
      }
      const outcome = deps.startBacktest(request.overrides, request.days);
      if (!outcome.started) {
        return { status: 409, body: { error: outcome.reason ?? "a backtest is already running" } };
      }
      lastBacktestAt = now;
      deps.store.addEvent("web-control", `backtest started from the control page (${request.days}d)`, now);
      return { status: 202, body: { ok: true, started: true } };
    }
    case "rotate": {
      const kind = payload["kind"] === "rerange" ? "rerange" : "rotate";
      const to = kind === "rerange" ? deps.config.symbol : String(payload["toSymbol"]);
      const chosen = chosenBounds(payload);
      const result = deps.requestRotation(
        chosen !== null && chosen !== "invalid" && kind === "rerange"
          ? { kind, toSymbol: to, ...chosen }
          : { kind, toSymbol: to },
      );
      if (!result.ok) {
        deps.store.addEvent("web-control", `${kind} refused: ${result.reason}`, now);
        return {
          status: result.reason === "a transition is already in flight" ? 409 : 400,
          body: { error: result.reason },
        };
      }
      announce(deps, summary[0] ?? `${kind} requested`);
      let handedOff = false;
      return {
        status: 200,
        body: { ok: true, kind, toSymbol: to },
        afterResponse: () => {
          if (handedOff) return;
          handedOff = true;
          result.handoff();
        },
      };
    }
  }
}
