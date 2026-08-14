// Credential-restriction verification (BUILD_SPEC.md amendment 2026-08-14).
//
// This is the only newly authorised signed account read. It derives three
// booleans, discards the exchange response, and persists only those judgements
// with states and a timestamp. Browser requests can read snapshot(), but only
// the background scheduler can reach signed().

import { BinanceApiError, type BinanceRest } from "./binanceRest.js";
import type {
  CredentialRestrictionMode,
  CredentialRestrictionRow,
  CredentialRestrictionStoredState,
  GridStore,
} from "./state.js";

export const CREDENTIAL_RESTRICTION_PATH = "/sapi/v1/account/apiRestrictions";
export const CREDENTIAL_CHECK_INTERVAL_MS = 6 * 3_600_000;
export const CREDENTIAL_FRESHNESS_MS = 12 * 3_600_000;

export type CredentialRestrictionState = CredentialRestrictionStoredState | "stale" | "unknown";

export interface CredentialPropertySnapshot {
  state: CredentialRestrictionState;
  compliant: boolean | null;
}

export interface CredentialRestrictionPayload {
  source: { envFile: ".env"; mode: "testnet" | "live" };
  checkedAtMs: number | null;
  ageMs: number | null;
  properties: {
    withdrawalsDisabled: CredentialPropertySnapshot;
    spotOnly: CredentialPropertySnapshot;
    ipRestricted: CredentialPropertySnapshot;
  };
}

type CredentialStore = Pick<GridStore, "getCredentialRestriction" | "setCredentialRestriction">;

export interface CredentialRestrictionVerifierDeps {
  rest: Pick<BinanceRest, "signed">;
  store: CredentialStore;
  useTestnet: boolean;
  onEvent: (kind: string, message: string) => void;
  now?: () => number;
  intervalMs?: number;
  freshnessMs?: number;
}

const NON_SPOT_PERMISSION_FIELDS = Object.freeze([
  "enableMargin",
  "enableFutures",
  "enableVanillaOptions",
  "permitsUniversalTransfer",
  "enableInternalTransfer",
] as const);

const KNOWN_PERMISSION_FIELDS = new Set<string>([
  ...NON_SPOT_PERMISSION_FIELDS,
  "enableWithdrawals",
  "enableReading",
  "enableSpotAndMarginTrading",
]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function property(
  state: CredentialRestrictionStoredState,
  compliant: boolean | null,
): { state: CredentialRestrictionStoredState; compliant: boolean | null } {
  return { state, compliant };
}

function unknownPermissionField(response: Record<string, unknown>): boolean {
  return Object.entries(response).some(
    ([key, value]) => typeof value === "boolean" && key !== "ipRestrict" && !KNOWN_PERMISSION_FIELDS.has(key),
  );
}

/** Derive each property independently. A newly appearing or missing
 * permission makes spot-only unsupported; it never expands the allow-list. */
export function deriveCredentialRestriction(
  value: unknown,
  checkedAt: number,
  mode: CredentialRestrictionMode,
): CredentialRestrictionRow {
  const response = record(value);
  const withdrawals = response?.["enableWithdrawals"];
  const ipRestrict = response?.["ipRestrict"];

  let spot = property("unsupported", null);
  if (response !== null && !unknownPermissionField(response)) {
    const spotTrading = response["enableSpotAndMarginTrading"];
    const nonSpot = NON_SPOT_PERMISSION_FIELDS.map((key) => response[key]);
    if (typeof spotTrading === "boolean" && nonSpot.every((flag) => typeof flag === "boolean")) {
      spot = property("verified", spotTrading && nonSpot.every((flag) => flag === false));
    }
  }

  return {
    mode,
    checkedAt,
    withdrawalsState: typeof withdrawals === "boolean" ? "verified" : "unsupported",
    withdrawalsCompliant: typeof withdrawals === "boolean" ? !withdrawals : null,
    spotOnlyState: spot.state,
    spotOnlyCompliant: spot.compliant,
    ipRestrictedState: typeof ipRestrict === "boolean" ? "verified" : "unsupported",
    ipRestrictedCompliant: typeof ipRestrict === "boolean" ? ipRestrict : null,
  };
}

function uniformResult(
  checkedAt: number,
  mode: CredentialRestrictionMode,
  state: "failed" | "unsupported",
): CredentialRestrictionRow {
  return {
    mode,
    checkedAt,
    withdrawalsState: state,
    withdrawalsCompliant: null,
    spotOnlyState: state,
    spotOnlyCompliant: null,
    ipRestrictedState: state,
    ipRestrictedCompliant: null,
  };
}

export function isUnsupportedCredentialEndpoint(error: unknown): boolean {
  return (
    error instanceof BinanceApiError &&
    (error.status === 404 || /unknown endpoint|not found|invalid endpoint/i.test(error.detail))
  );
}

export function credentialRestrictionPayload(
  row: CredentialRestrictionRow | undefined,
  input: { nowMs: number; freshnessMs: number; useTestnet: boolean },
): CredentialRestrictionPayload {
  const source = {
    envFile: ".env" as const,
    mode: input.useTestnet ? ("testnet" as const) : ("live" as const),
  };
  if (row === undefined || row.mode !== source.mode) {
    const unknown = { state: "unknown" as const, compliant: null };
    return {
      source,
      checkedAtMs: null,
      ageMs: null,
      properties: {
        withdrawalsDisabled: { ...unknown },
        spotOnly: { ...unknown },
        ipRestricted: { ...unknown },
      },
    };
  }

  const ageMs = Math.max(0, input.nowMs - row.checkedAt);
  if (ageMs > input.freshnessMs) {
    const stale = { state: "stale" as const, compliant: null };
    return {
      source,
      checkedAtMs: row.checkedAt,
      ageMs,
      properties: {
        withdrawalsDisabled: { ...stale },
        spotOnly: { ...stale },
        ipRestricted: { ...stale },
      },
    };
  }

  return {
    source,
    checkedAtMs: row.checkedAt,
    ageMs,
    properties: {
      withdrawalsDisabled: {
        state: row.withdrawalsState,
        compliant: row.withdrawalsCompliant,
      },
      spotOnly: { state: row.spotOnlyState, compliant: row.spotOnlyCompliant },
      ipRestricted: {
        state: row.ipRestrictedState,
        compliant: row.ipRestrictedCompliant,
      },
    },
  };
}

/** Timer-driven verifier following AutopilotScheduler's non-overlap and
 * unref() pattern. tick() catches every fault so a background failure can
 * neither gate trading nor escape into the engine's timer. */
export class CredentialRestrictionVerifier {
  readonly #d: CredentialRestrictionVerifierDeps;
  readonly #now: () => number;
  readonly #intervalMs: number;
  readonly #freshnessMs: number;
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;
  #current: CredentialRestrictionRow | undefined;

  constructor(deps: CredentialRestrictionVerifierDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
    this.#intervalMs = deps.intervalMs ?? CREDENTIAL_CHECK_INTERVAL_MS;
    this.#freshnessMs = deps.freshnessMs ?? CREDENTIAL_FRESHNESS_MS;
    this.#current = deps.store.getCredentialRestriction();
  }

  start(): void {
    if (this.#timer !== null) return;
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  snapshot(): CredentialRestrictionPayload {
    return credentialRestrictionPayload(this.#current, {
      nowMs: this.#now(),
      freshnessMs: this.#freshnessMs,
      useTestnet: this.#d.useTestnet,
    });
  }

  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    const checkedAt = this.#now();
    const mode = this.#d.useTestnet ? "testnet" : "live";
    let next: CredentialRestrictionRow;
    try {
      const response = await this.#d.rest.signed("GET", CREDENTIAL_RESTRICTION_PATH, {});
      next = deriveCredentialRestriction(response, checkedAt, mode);
    } catch (error) {
      next = uniformResult(
        checkedAt,
        mode,
        isUnsupportedCredentialEndpoint(error) ? "unsupported" : "failed",
      );
    }

    try {
      this.#d.store.setCredentialRestriction(next);
      this.#current = next;
      const states = [next.withdrawalsState, next.spotOnlyState, next.ipRestrictedState];
      const summary = states.every((state) => state === "unsupported")
        ? "unsupported on this venue"
        : states.every((state) => state === "failed")
          ? "exchange check failed; waiting for the next scheduled interval"
          : "snapshot updated";
      try {
        this.#d.onEvent("credentials", `credential restriction ${summary}`);
      } catch {
        // Event reporting is diagnostic and must not escape the timer either.
      }
    } catch {
      try {
        this.#d.onEvent("credentials", "credential restriction snapshot could not be persisted");
      } catch {
        // There is no safer recovery inside periodic work; try next interval.
      }
    } finally {
      this.#ticking = false;
    }
  }
}
