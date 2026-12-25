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
  stopAll: () => void | Promise<void>;
  rotationAlert: (value: T) => void;
  resolveRotation: (value: T) => void;
  /** `restart` asks the supervisor to bring the process back: the shutdown is
   *  identical, only the exit code differs. */
  stop: (reason: string, restart: boolean) => void;
  /** A halt cleanup still running, whoever started it. */
  haltCleanup?: () => Promise<void> | null;
}

export class SessionTransitions<T> {
  readonly #hooks: SessionTransitionHooks<T>;
  #transition: SessionTransition | null = null;
  #halting = false;
  #haltCleanup: Promise<void> | null = null;
  #queuedStop: { reason: string; restart: boolean } | null = null;

  constructor(hooks: SessionTransitionHooks<T>) {
    this.#hooks = hooks;
  }

  get phase(): ControlPhase {
    // A stop owns process teardown even if the engine was already halted.
    if (this.#transition === "stop") return "stopping";
    if (this.#halting || this.#hooks.haltCleanup?.()) return "halting";
    return this.#transition === "rotate" ? "rotating" : "running";
  }

  get stopQueued(): boolean {
    return this.#queuedStop !== null;
  }

  /** Kill never takes the transition latch: a halt is a safety action and is never refused. */
  markHalting(cleanup?: Promise<void>): void {
    this.#halting = true;
    if (cleanup === undefined) return;
    this.#haltCleanup = cleanup;
    const clear = (): void => {
      if (this.#haltCleanup !== cleanup) return;
      this.#haltCleanup = null;
      this.#halting = false;
      if (this.#queuedStop !== null) {
        const queued = this.#queuedStop;
        this.#queuedStop = null;
        this.#transition = "stop";
        this.#hooks.stop(queued.reason, queued.restart);
      }
    };
    void cleanup.then(clear, clear);
  }

  /** Claim rotation synchronously; hand off only after the stop/drain barrier. */
  requestRotation(value: T): boolean {
    if (this.#transition !== null || this.#halting || this.#hooks.haltCleanup?.()) return false;
    this.#transition = "rotate";
    this.#hooks.installRotationShutdown();
    this.#hooks.rotationAlert(value);
    const stopped = this.#hooks.stopAll();
    if (stopped === undefined) this.#hooks.resolveRotation(value);
    else void stopped.then(() => this.#hooks.resolveRotation(value));
    return true;
  }

  /** Stop remains available after a completed kill; queued requests may only become safer. */
  requestStop(reason: string, restart = false): boolean {
    if (this.#transition !== null) return false;
    if (this.#halting || this.#hooks.haltCleanup?.()) {
      if (this.#queuedStop === null || (this.#queuedStop.restart && !restart)) {
        this.#queuedStop = { reason, restart };
      }
      // A halt nobody marked (startup, risk limit, stale data) must run the queue too.
      const cleanup = this.#hooks.haltCleanup?.();
      if (cleanup && this.#haltCleanup === null) this.markHalting(cleanup);
      return false;
    }
    this.#transition = "stop";
    this.#hooks.stop(reason, restart);
    return true;
  }
}
