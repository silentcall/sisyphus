// Web control write paths (BUILD_SPEC.md 21.4/21.3a, step 43).
//
// 21.4 is explicit: no new validation logic. Every write here is a thin
// wrapper over code that already exists and is already tested — config.ts's
// buildConfig and writeFileAtomic, the engine's own halt, the same rotation
// request Stage B raises. If a value is invalid, the underlying function says
// so and this layer returns that verbatim rather than guessing.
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

import { buildConfig, ConfigError, writeFileAtomic, type GridBotConfig } from "./config.js";
import type { GridStore } from "./state.js";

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

/** Actions that require the server-side second confirmation (21.3a). */
export type ControlAction = "config" | "kill" | "stop" | "rotate";

export const DESTRUCTIVE_ACTIONS: readonly ControlAction[] = ["config", "kill", "stop", "rotate"];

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

  issue(action: ControlAction, payload: unknown, sessionId: string, nowMs: number): string {
    this.#prune(nowMs);
    const token = randomBytes(24).toString("hex");
    this.#pending.set(token, {
      action,
      payloadHash: payloadHash(action, payload),
      sessionId,
      expiresAtMs: nowMs + this.#ttlMs,
    });
    return token;
  }

  /** Consumes the token. Any mismatch is a refusal, and the token is spent
   *  either way — a wrong guess does not get to be retried. */
  consume(token: string, action: ControlAction, payload: unknown, sessionId: string, nowMs: number): boolean {
    this.#prune(nowMs);
    const rec = this.#pending.get(token);
    if (rec === undefined) return false;
    this.#pending.delete(token);
    if (rec.expiresAtMs <= nowMs) return false;
    if (rec.sessionId !== sessionId) return false;
    if (rec.action !== action) return false;
    return rec.payloadHash === payloadHash(action, payload);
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

/**
 * Validate a patch against the CURRENT config without writing anything. Used
 * both to build the confirmation summary and, after confirmation, as the gate
 * before the atomic write.
 */
export function validateConfigPatch(
  currentRaw: Record<string, unknown>,
  patch: Record<string, unknown>,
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
  try {
    // The same validation startup runs. If it passes here it will pass there.
    buildConfig(merged);
  } catch (e) {
    if (e instanceof ConfigError)
      return { ok: false, errors: [...e.errors], changes: [], restartRequired: true };
    throw e;
  }

  const changes = keys
    .filter((k) => currentRaw[k] !== patch[k])
    .map((k) => `${k}: ${JSON.stringify(currentRaw[k] ?? null)} -> ${JSON.stringify(patch[k])}`);
  return { ok: true, errors: [], changes, restartRequired: true };
}

export interface ControlDeps {
  store: GridStore;
  /** Current on-disk config as raw JSON (unmerged), for patching. */
  readRawConfig: () => Record<string, unknown>;
  /** Defaults to config.ts's atomic write (step 31). */
  writeConfig?: (json: string) => void;
  configPath?: string;
  /** The running config, for alert context. */
  config: Pick<GridBotConfig, "symbol" | "useTestnet">;
  /** Same halt the ui.tsx kill switch calls. */
  kill: (reason: string) => Promise<void>;
  /** Same graceful shutdown `q` triggers. */
  stop: (reason: string) => void;
  /** Same rotation request Stage B raises; the host stops the engine and runs
   *  rotate.ts's state machine unchanged. */
  requestRotation: (req: { kind: "rotate" | "rerange"; toSymbol: string }) => void;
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

  // Build the summary first: it is both what the operator confirms and the
  // validation gate, so an invalid change is rejected before any token exists.
  let summary: string[];
  switch (action) {
    case "config": {
      const patchResult = validateConfigPatch(deps.readRawConfig(), payload);
      if (!patchResult.ok)
        return { status: 400, body: { error: "invalid config", errors: patchResult.errors } };
      if (patchResult.changes.length === 0) return { status: 400, body: { error: "no effective change" } };
      summary = patchResult.changes;
      break;
    }
    case "kill":
      summary = ["halt the engine now and cancel all resting orders"];
      break;
    case "stop":
      summary = ["stop the engine; resting orders are LEFT on the exchange"];
      break;
    case "rotate": {
      const to = typeof payload["toSymbol"] === "string" ? payload["toSymbol"] : "";
      const kind = payload["kind"] === "rerange" ? "rerange" : "rotate";
      if (kind === "rotate" && !/^[A-Z0-9]{5,20}$/.test(to)) {
        return { status: 400, body: { error: "invalid symbol" } };
      }
      summary = [
        kind === "rerange"
          ? `re-range ${deps.config.symbol} (flatten, reconcile, restart on new bounds)`
          : `rotate ${deps.config.symbol} -> ${to} (flatten, reconcile, restart on the new pair)`,
      ];
      break;
    }
  }

  // 21.3a: server-side second confirmation on every destructive action.
  if (DESTRUCTIVE_ACTIONS.includes(action)) {
    const token = input.confirmToken;
    if (token === undefined || !confirms.consume(token, action, payload, sessionId, now)) {
      const issued = confirms.issue(action, payload, sessionId, now);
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
    case "config": {
      const merged = { ...deps.readRawConfig(), ...payload };
      const json = JSON.stringify(merged, null, 2) + "\n";
      // Step 31's atomic write: a crash mid-write must never leave a truncated
      // config that startup would refuse.
      (deps.writeConfig ?? ((c: string) => writeFileAtomic(deps.configPath ?? "gridbot.config.json", c)))(
        json,
      );
      announce(deps, `config changed — ${summary.join("; ")} (restart required to take effect)`);
      return {
        status: 200,
        body: { ok: true, changes: summary, restartRequired: true },
      };
    }
    case "kill":
      announce(deps, "kill switch fired");
      await deps.kill("kill switch (web UI)");
      return { status: 200, body: { ok: true, halted: true } };
    case "stop":
      announce(deps, "stop requested — resting orders left on the exchange");
      deps.stop("stop requested (web UI)");
      return { status: 200, body: { ok: true, stopping: true } };
    case "rotate": {
      const kind = payload["kind"] === "rerange" ? "rerange" : "rotate";
      const to = kind === "rerange" ? deps.config.symbol : String(payload["toSymbol"]);
      announce(deps, summary[0] ?? `${kind} requested`);
      deps.requestRotation({ kind, toSymbol: to });
      return { status: 200, body: { ok: true, kind, toSymbol: to } };
    }
  }
}
