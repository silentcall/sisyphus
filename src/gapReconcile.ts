// The reconnect barrier (Amendment 2026-12-23, items 5 and 7). A resubscribed
// fill feed proves nothing about what was missed while it was down, so new BUYs
// stay paused until a reconcile inside the engine queue succeeds.

import { BinanceHaltError } from "./binanceRest.js";
import type { Engine } from "./engine.js";
import { formatReconcileReport, reconcileDisagreements, type ReconcileReport } from "./reconcile.js";

export type PostReconnectAction = "quarantine" | "resume" | "resume-deferred";

/**
 * What a reconnect's reconciliation means for a RUNNING engine.
 *
 * A reconnect is routine, so only a genuine ledger/exchange disagreement may
 * quarantine — that cancels every open BUY. `!report.ok` is also false for an
 * unresolved fee gap or a pending deferred consequence, which the engine is
 * already trading through with BUYs paused; escalating those to a cancel-all
 * because Binance dropped a socket is the bug this function exists to prevent.
 * Startup keeps the stricter `!ok` rule: refusing to begin is not a teardown.
 */
export function postReconnectAction(report: ReconcileReport): PostReconnectAction {
  if (reconcileDisagreements(report).length > 0) return "quarantine";
  return report.ok ? "resume" : "resume-deferred";
}

const GAP_RETRY_MS = 60_000;

export interface GapReconcilerDeps {
  engine: Pick<
    Engine,
    | "halted"
    | "quarantined"
    | "userStreamGapEpoch"
    | "runExclusive"
    | "quarantineNow"
    | "haltNow"
    | "processMissedFills"
    | "resumeAfterStreamGap"
  >;
  reconcile: () => Promise<ReconcileReport>;
  alert: (text: string) => void;
  onEvent: (kind: string, message: string) => void;
  /** File log only: a clean report is not an event. */
  log: (message: string) => void;
}

export class GapReconciler {
  readonly #d: GapReconcilerDeps;
  #timer: NodeJS.Timeout | null = null;
  #alertedEpoch: number | null = null;
  #stopped = false;

  constructor(deps: GapReconcilerDeps) {
    this.#d = deps;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async run(epoch: number): Promise<void> {
    const { engine, onEvent } = this.#d;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (!this.#current(epoch)) return;
    try {
      const report = await engine.runExclusive(this.#d.reconcile);
      if (report === undefined || this.#stopped) return; // the engine stopped accepting work
      const text = formatReconcileReport(report);
      this.#d.log(`post-reconnect: ${text}`);
      const action = postReconnectAction(report);
      if (action === "quarantine") {
        onEvent("reconcile", `post-reconnect reconciliation failed — halting:\n${text}`);
        await engine.quarantineNow("post-reconnect reconciliation found unrepairable mismatches");
        return;
      }
      if (action === "resume-deferred") {
        onEvent(
          "reconcile",
          "post-reconnect reconciliation agrees with the exchange, but consequences remain deferred " +
            "behind unresolved fee evidence — resuming with BUYs paused (npm run resolve-fee-gap)",
        );
      }
      if (report.missedFills.length > 0) await engine.processMissedFills(report.missedFills);
      await engine.resumeAfterStreamGap(epoch);
    } catch (e) {
      if (this.#stopped) return; // the store may be closed
      const message = (e as Error).message;
      if (e instanceof BinanceHaltError) {
        await engine.haltNow(`post-reconnect reconciliation: ${message}`);
        return;
      }
      // A newer gap has its own run; a halt or quarantine is the operator's.
      if (!this.#current(epoch)) return;
      onEvent("reconcile", `post-reconnect reconciliation errored: ${message} — staying paused, retrying`);
      if (this.#alertedEpoch !== epoch) {
        this.#alertedEpoch = epoch;
        this.#d.alert(
          `Reconnected, but the check for missed fills failed: ${message}. New buys stay paused; ` +
            `retrying every ${GAP_RETRY_MS / 1000}s.`,
        );
      }
      this.#timer = setTimeout(() => void this.run(epoch), GAP_RETRY_MS);
      this.#timer.unref();
    }
  }

  #current(epoch: number): boolean {
    const { engine } = this.#d;
    return !this.#stopped && !engine.halted && !engine.quarantined && engine.userStreamGapEpoch === epoch;
  }
}
