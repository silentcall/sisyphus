// Autopilot Stage B (BUILD_SPEC.md Sections 11.6, 11.10): the R1-R6 rotation
// checklist as a pure function (shared with the Stage A scan CLI so advisor
// and automaton can never disagree), and the in-process scheduler that runs
// it every scanIntervalHours behind `autopilotEnabled`.
//
// The scheduler never places orders and never overrides its own rules: when
// all six rules pass it asks its HOST (index.ts) to stop the engine and run
// the Section 11.7 state machine; when R1 has held past escalateAfterHours
// but another rule blocks, it alerts once per 24h naming the blocker.
// Halt beats rotate, always (R6).

import type { GridBotConfig } from "./config.js";
import { scoreImprovementRatio, type DerivedRange } from "./scanner.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface RuleCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RuleInputs {
  /** Incumbent health verdict from this scan (11.5). */
  unhealthy: boolean;
  /** R1: how long the incumbent has been continuously unhealthy across scans. */
  streakMs: number;
  /** Best eligible candidate from this scan, or null when none. */
  bestSymbol: string | null;
  bestScore: number;
  incumbentScore: number;
  /** meta.lastRotationAt, or null when no rotation has happened yet. */
  lastRotationAtMs: number | null;
  /** 'rotation' events in the trailing 30 days. */
  rotations30d: number;
  /** Bot-held inventory valued at cost (R5). */
  inventoryCostQuote: number;
  haltedNow: boolean;
  pendingPairCount: number;
  nowMs: number;
}

export type RuleConfig = Pick<
  GridBotConfig,
  | "unhealthyPersistHours"
  | "minScoreImprovement"
  | "dwellDays"
  | "maxRotationsPer30d"
  | "maxRotateInventoryQuote"
>;

/** The 11.6 checklist, exactly — every rule evaluated and reported even when
 *  an earlier one already fails, so logs always show the full picture. */
export function evaluateRotationRules(i: RuleInputs, cfg: RuleConfig): RuleCheck[] {
  return [
    {
      name: "R1 persistence",
      ok: i.unhealthy && i.streakMs >= cfg.unhealthyPersistHours * HOUR,
      detail: i.unhealthy
        ? `unhealthy streak ${(i.streakMs / HOUR).toFixed(1)}h of ${cfg.unhealthyPersistHours}h required`
        : "incumbent is healthy",
    },
    {
      name: "R2 improvement",
      ok:
        i.bestSymbol !== null &&
        scoreImprovementRatio(i.bestScore, i.incumbentScore) >= cfg.minScoreImprovement,
      detail: i.bestSymbol !== null
        ? `best ${i.bestSymbol} ${i.bestScore.toFixed(1)} vs incumbent ${i.incumbentScore.toFixed(1)} = ` +
          `${scoreImprovementRatio(i.bestScore, i.incumbentScore).toFixed(2)}x (need ${cfg.minScoreImprovement}x)`
        : "no eligible candidate",
    },
    {
      name: "R3 dwell",
      ok: i.lastRotationAtMs === null || i.nowMs - i.lastRotationAtMs >= cfg.dwellDays * DAY,
      detail: i.lastRotationAtMs !== null
        ? `last rotation ${((i.nowMs - i.lastRotationAtMs) / DAY).toFixed(1)}d ago (need ${cfg.dwellDays}d)`
        : "no rotations yet",
    },
    {
      name: "R4 budget",
      ok: i.rotations30d < cfg.maxRotationsPer30d,
      detail: `${i.rotations30d}/${cfg.maxRotationsPer30d} rotations in 30d (Stage B only — manual is never blocked)`,
    },
    {
      name: "R5 inventory",
      ok: i.inventoryCostQuote <= cfg.maxRotateInventoryQuote,
      detail: `held inventory ${i.inventoryCostQuote.toFixed(2)} quote at cost (max ${cfg.maxRotateInventoryQuote})`,
    },
    {
      name: "R6 sane state",
      ok: !i.haltedNow && i.pendingPairCount === 0,
      detail: i.haltedNow
        ? "bot is HALTED — resolve the halt first, halts dominate rotation"
        : i.pendingPairCount > 0
          ? "PENDING_PAIR outstanding"
          : "no halt, no pending pairs",
    },
  ];
}

// ---------------------------------------------------------------------------
// Stage B scheduler
// ---------------------------------------------------------------------------

/** What one scheduler tick decided; also the shape performScan returns. */
export interface ScanOutcome {
  ts: number;
  rules: RuleCheck[];
  best: { symbol: string; score: number; range: DerivedRange } | null;
  unhealthy: boolean;
  streakMs: number;
}

export interface AutopilotRotationRequest {
  toSymbol: string;
  lowerBound: number;
  upperBound: number;
  scanTs: number;
}

export interface AutopilotDeps {
  config: Pick<
    GridBotConfig,
    "symbol" | "scanIntervalHours" | "escalateAfterHours" | keyof RuleConfig
  >;
  /** Newest persisted scan snapshot's ts, or null when none exists yet. */
  lastScanTs: () => number | null;
  /** Runs a full Stage A scan (persists the snapshot) and returns the outcome. */
  scan: () => Promise<ScanOutcome>;
  /**
   * Host callback: stop the engine, run the 11.7 state machine, restart on the
   * new pair. The scheduler is torn down with the session; it never runs
   * concurrently with its own rotation.
   */
  requestRotation: (req: AutopilotRotationRequest) => void;
  alert: (text: string) => void;
  onEvent: (kind: string, message: string) => void;
  /** Persistence for the 24h escalation-alert gate (survives restarts). */
  getMeta: (key: string) => string | undefined;
  setMeta: (key: string, value: string) => void;
  nowFn?: () => number;
}

const META_ESCALATED_AT = "autopilotEscalatedAt";

/**
 * When the first scan is due: one interval after the LAST PERSISTED scan, not
 * after process start — a bot restarted every few hours must not push its
 * scans into the future forever. A fresh installation (no scans yet) waits a
 * full interval; startup already validated the world.
 */
export function firstScanDelayMs(intervalMs: number, lastScanTs: number | null, nowMs: number): number {
  if (lastScanTs === null) return intervalMs;
  return Math.max(0, Math.min(intervalMs, lastScanTs + intervalMs - nowMs));
}

export class AutopilotScheduler {
  readonly #d: AutopilotDeps;
  readonly #now: () => number;
  #firstTimer: NodeJS.Timeout | null = null;
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;
  #nextScanAt: number | null = null;
  #lastDecision: string | null = null;

  constructor(deps: AutopilotDeps) {
    this.#d = deps;
    this.#now = deps.nowFn ?? Date.now;
  }

  start(): void {
    const intervalMs = this.#d.config.scanIntervalHours * HOUR;
    const first = firstScanDelayMs(intervalMs, this.#d.lastScanTs(), this.#now());
    this.#nextScanAt = this.#now() + first;
    this.#firstTimer = setTimeout(() => {
      void this.tick();
      this.#timer = setInterval(() => void this.tick(), intervalMs);
      this.#timer.unref?.();
    }, first);
    this.#firstTimer.unref?.();
    this.#d.onEvent(
      "autopilot",
      `Stage B scheduler armed: scan every ${this.#d.config.scanIntervalHours}h, ` +
      `first scan ${new Date(this.#nextScanAt).toISOString()}`,
    );
  }

  stop(): void {
    if (this.#firstTimer) clearTimeout(this.#firstTimer);
    this.#firstTimer = null;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One line for the dashboard/status heartbeat; null before start(). */
  statusLine(): string | null {
    if (this.#nextScanAt === null) return null;
    const next = `next scan ${new Date(this.#nextScanAt).toISOString().slice(11, 16)}Z`;
    return this.#lastDecision === null ? next : `${next} · last: ${this.#lastDecision}`;
  }

  /** One scan + decision. Every outcome — including every "stay" — is logged
   *  with its snapshot id (11.10). Exposed for tests and for clock control. */
  async tick(): Promise<void> {
    if (this.#ticking) return; // a slow scan must never overlap the next one
    this.#ticking = true;
    this.#nextScanAt = this.#now() + this.#d.config.scanIntervalHours * HOUR;
    try {
      const outcome = await this.#d.scan();
      this.#decide(outcome);
    } catch (e) {
      // A failed scan is a skipped opportunity, not an emergency: the engine
      // is still trading under its own gates. Log and let the next tick retry.
      this.#lastDecision = "scan failed (retrying)";
      this.#d.onEvent("autopilot", `scan failed: ${(e as Error).message} — retrying next interval`);
    } finally {
      this.#ticking = false;
    }
  }

  #decide(o: ScanOutcome): void {
    const failing = o.rules.filter((r) => !r.ok);
    const snapshot = `snapshot ${new Date(o.ts).toISOString()}`;

    this.#lastDecision =
      failing.length === 0 && o.best !== null
        ? `ROTATE to ${o.best.symbol}`
        : `stay (${failing.map((r) => r.name.split(" ")[0]).join(",") || "no candidate"})`;

    if (failing.length === 0 && o.best !== null) {
      this.#d.onEvent(
        "autopilot",
        `ROTATE to ${o.best.symbol} [${o.best.range.lowerBound}, ${o.best.range.upperBound}] — all rules pass (${snapshot})`,
      );
      this.#d.requestRotation({
        toSymbol: o.best.symbol,
        lowerBound: o.best.range.lowerBound,
        upperBound: o.best.range.upperBound,
        scanTs: o.ts,
      });
      return;
    }

    const blockers = failing.map((r) => `${r.name}: ${r.detail}`).join("; ");
    this.#d.onEvent("autopilot", `stay on ${this.#d.config.symbol} — ${blockers || "no candidate"} (${snapshot})`);

    // Escalation (11.6): R1 has held past escalateAfterHours but R2-R6 block.
    const r1 = o.rules.find((r) => r.name === "R1 persistence");
    const othersBlock = failing.some((r) => r.name !== "R1 persistence");
    if (
      r1?.ok === true &&
      othersBlock &&
      o.streakMs >= this.#d.config.escalateAfterHours * HOUR
    ) {
      const lastAlert = Number(this.#d.getMeta(META_ESCALATED_AT) ?? "0");
      if (this.#now() - lastAlert >= DAY) {
        this.#d.setMeta(META_ESCALATED_AT, String(this.#now()));
        this.#d.alert(
          `AUTOPILOT ESCALATION: ${this.#d.config.symbol} unhealthy for ` +
          `${(o.streakMs / HOUR).toFixed(0)}h but rotation is blocked — ` +
          failing.filter((r) => r.name !== "R1 persistence").map((r) => `${r.name}: ${r.detail}`).join("; "),
        );
      }
    }
  }
}
