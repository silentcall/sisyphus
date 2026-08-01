// One session-scoped owner for lifecycle transitions (PLAN.md v3, item 0).
//
// Rotation, stop, kill, signals, the HTTP response callback, and Stage B all
// touch the same engine lifetime. Keeping their arbitration here makes the
// first-writer rule explicit and, importantly, synchronous: no `await` can
// open a window where two callers both believe they own the session.

export type ControlPhase = "running" | "halting" | "rotating" | "stopping";
export type SessionTransition = "rotate" | "stop";

export interface SessionTransitionHooks<T> {
  /** Installed before resolveRotation, so a signal can never close rotation state out from under it. */
  installRotationShutdown: () => void;
  stopAll: () => void;
  rotationAlert: (value: T) => void;
  resolveRotation: (value: T) => void;
  stop: (reason: string) => void;
}

export class SessionTransitions<T> {
  readonly #hooks: SessionTransitionHooks<T>;
  #transition: SessionTransition | null = null;
  #halting = false;

  constructor(hooks: SessionTransitionHooks<T>) {
    this.#hooks = hooks;
  }

  get phase(): ControlPhase {
    // A stop owns process teardown even if the engine was already halted.
    if (this.#transition === "stop") return "stopping";
    if (this.#halting) return "halting";
    return this.#transition === "rotate" ? "rotating" : "running";
  }

  /** Kill never takes the transition latch: a halt is a safety action and is never refused. */
  markHalting(): void {
    this.#halting = true;
  }

  /** Claim rotation and complete the handoff without yielding to another callback. */
  requestRotation(value: T): boolean {
    if (this.#transition !== null || this.#halting) return false;
    this.#transition = "rotate";
    this.#hooks.installRotationShutdown();
    this.#hooks.rotationAlert(value);
    this.#hooks.stopAll();
    this.#hooks.resolveRotation(value);
    return true;
  }

  /** Stop is also first-writer-wins, but remains available after a completed kill. */
  requestStop(reason: string): boolean {
    if (this.#transition !== null) return false;
    this.#transition = "stop";
    this.#hooks.stop(reason);
    return true;
  }
}
