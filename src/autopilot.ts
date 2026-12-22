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
      detail:
        i.bestSymbol !== null
          ? `best ${i.bestSymbol} ${i.bestScore.toFixed(1)} vs incumbent ${i.incumbentScore.toFixed(1)} = ` +
            `${scoreImprovementRatio(i.bestScore, i.incumbentScore).toFixed(2)}x (need ${cfg.minScoreImprovement}x)`
          : "no eligible candidate",
    },
    {
      name: "R3 dwell",
      ok: i.lastRotationAtMs === null || i.nowMs - i.lastRotationAtMs >= cfg.dwellDays * DAY,
      detail:
        i.lastRotationAtMs !== null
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
// 13.3 RERANGE checklist — "rotation to yourself", cheaper thresholds
// ---------------------------------------------------------------------------

export interface RerangeInputs {
  /** H1 signal: % of the last 24h of closes outside the configured range. */
  outOfRangePct24h: number;
  /** EMA slope %/h from the scan window (health.emaSlopePctPerHour). */
  trendSlopePctPerHour: number;
  /** meta.lastRerangeAt, or null when never re-ranged. */
  lastRerangeAtMs: number | null;
  /** Stage B 'rerange' events in the trailing 30 days (manual exempt). */
  reranges30d: number;
  inventoryCostQuote: number;
  /** Base units held; with inventoryCostQuote this gives average cost (RR5). */
  inventoryBase: number;
  /** Upper bound of the range re-ranging would move to — RR5 checks the
   *  position can actually be exited there. */
  targetUpperBound: number;
  /** Mark-to-market PnL on held inventory (negative = losing). */
  unrealizedPnlQuote: number;
  haltedNow: boolean;
  pendingPairCount: number;
  nowMs: number;
}

export type RerangeConfig = Pick<
  GridBotConfig,
  | "unhealthyOutOfRangePct"
  | "emaSlopeMaxPct"
  | "rerangeDwellHours"
  | "maxRerangesPer30d"
  | "rerangeMaxUnrealizedPct"
  | "maxUnrealizedLossQuote"
>;

/** The 13.3 trigger, exactly — every rule reported even when one already
 *  fails, same discipline as R1-R6. */
export function evaluateRerangeRules(i: RerangeInputs, cfg: RerangeConfig): RuleCheck[] {
  const nearHaltFloor = -(cfg.rerangeMaxUnrealizedPct / 100) * cfg.maxUnrealizedLossQuote;
  return [
    {
      name: "RR1 out-of-range",
      ok: i.outOfRangePct24h >= cfg.unhealthyOutOfRangePct,
      detail: `price outside range ${i.outOfRangePct24h.toFixed(0)}% of last 24h (need >= ${cfg.unhealthyOutOfRangePct}%)`,
    },
    {
      name: "RR2 trend green",
      ok: Math.abs(i.trendSlopePctPerHour) <= cfg.emaSlopeMaxPct,
      detail: `EMA slope ${i.trendSlopePctPerHour.toFixed(2)}%/h (max ±${cfg.emaSlopeMaxPct}) — re-range into oscillation, never into a trend`,
    },
    {
      name: "RR3 dwell",
      ok: i.lastRerangeAtMs === null || i.nowMs - i.lastRerangeAtMs >= cfg.rerangeDwellHours * HOUR,
      detail:
        i.lastRerangeAtMs !== null
          ? `last re-range ${((i.nowMs - i.lastRerangeAtMs) / HOUR).toFixed(1)}h ago (need ${cfg.rerangeDwellHours}h)`
          : "never re-ranged",
    },
    {
      name: "RR4 budget",
      ok: i.reranges30d < cfg.maxRerangesPer30d,
      detail: `${i.reranges30d}/${cfg.maxRerangesPer30d} re-ranges in 30d (Stage B only — manual is never blocked)`,
    },
    {
      // 13.3 amendment (2026-08-01): RR5 used to borrow R5's
      // maxRotateInventoryQuote, but the two guard opposite risks. Rotating
      // strands inventory in an asset you are walking away from, so a tight
      // cap is right there. Re-ranging KEEPS the asset — and re-centring the
      // range is precisely how held inventory becomes sellable again — so a
      // flat cap made the rule unsatisfiable exactly when it was needed. With
      // quotePerOrder 50 against the default cap of 5, one unsold buy blocked
      // every re-range forever; a real run sat stranded for four days.
      //
      // What actually matters is whether the new range can EXIT the position:
      // if its top level is below average cost, re-ranging locks the
      // inventory in rather than freeing it.
      name: "RR5 inventory exitable",
      ok: !(i.inventoryBase > 0) || i.targetUpperBound >= i.inventoryCostQuote / i.inventoryBase,
      detail: !(i.inventoryBase > 0)
        ? "no inventory held — any range is exitable"
        : `avg cost ${(i.inventoryCostQuote / i.inventoryBase).toFixed(4)} vs new range top ` +
          `${i.targetUpperBound.toFixed(4)} — a range topping out below cost cannot sell what is held`,
    },
    {
      name: "RR6 not near halt",
      ok: !i.haltedNow && i.pendingPairCount === 0 && i.unrealizedPnlQuote > nearHaltFloor,
      detail: i.haltedNow
        ? "bot is HALTED — halts dominate re-ranging"
        : i.pendingPairCount > 0
          ? "PENDING_PAIR outstanding"
          : i.unrealizedPnlQuote <= nearHaltFloor
            ? `unrealized ${i.unrealizedPnlQuote.toFixed(2)} is within ${cfg.rerangeMaxUnrealizedPct}% of the halt — ` +
              "a drifted range with heavy inventory is a TREND symptom; wait or halt, never re-range into it"
            : "no halt, no pending pairs, unrealized well clear of the halt",
    },
  ];
}

/** Stage B budget counting (issue #4): only [stage_b]-tagged events consume a
 *  budget — the machine gets a leash, the human keeps judgment. */
export function stageBEventCount(
  events: readonly { ts: number; message: string }[],
  sinceMs: number,
): number {
  return events.filter((e) => e.ts >= sinceMs && e.message.startsWith("[stage_b]")).length;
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
  /** 13.3: the RERANGE checklist plus the incumbent's freshly derived range
   *  (null when no range could be derived for the incumbent). */
  rerange: { rules: RuleCheck[]; range: DerivedRange } | null;
}

export interface AutopilotRotationRequest {
  /** "rerange" keeps the symbol and only moves the bounds (13.3). */
  kind: "rotate" | "rerange";
  toSymbol: string;
  lowerBound: number;
  upperBound: number;
  scanTs: number;
}

export interface AutopilotDeps {
  config: Pick<GridBotConfig, "symbol" | "scanIntervalHours" | "escalateAfterHours" | keyof RuleConfig>;
  /** Newest persisted scan snapshot's ts, or null when none exists yet. */
  lastScanTs: () => number | null;
  /** Runs a full Stage A scan (persists the snapshot) and returns the outcome. */
  scan: () => Promise<ScanOutcome>;
  /**
   * Host callback: stop the engine, run the 11.7 state machine, restart on the
   * new pair. The scheduler is torn down with the session; it never runs
   * concurrently with its own rotation. Returns why the host refused BEFORE
   * stopping anything (a range the saved settings or the live price cannot
   * start on), or null when it proceeds.
   */
  requestRotation: (req: AutopilotRotationRequest) => string | null;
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

    if (failing.length === 0 && o.best !== null) {
      this.#lastDecision = `ROTATE to ${o.best.symbol}`;
      this.#d.onEvent(
        "autopilot",
        `ROTATE to ${o.best.symbol} [${o.best.range.lowerBound}, ${o.best.range.upperBound}] — all rules pass (${snapshot})`,
      );
      const refused = this.#d.requestRotation({
        kind: "rotate",
        toSymbol: o.best.symbol,
        lowerBound: o.best.range.lowerBound,
        upperBound: o.best.range.upperBound,
        scanTs: o.ts,
      });
      if (refused !== null) {
        this.#lastDecision = `ROTATE to ${o.best.symbol} refused`;
        this.#d.onEvent("autopilot", `ROTATE refused before stopping anything: ${refused} (${snapshot})`);
      }
      return;
    }

    // 13.3: rotation says stay, but the symbol may just have a STALE RANGE —
    // re-range in place when the cheaper checklist fully passes. Rotation is
    // evaluated first on purpose: a better pair beats a better range.
    const rerangeFailing = o.rerange === null ? null : o.rerange.rules.filter((r) => !r.ok);
    if (o.rerange !== null && rerangeFailing !== null && rerangeFailing.length === 0) {
      const { range } = o.rerange;
      this.#lastDecision = "RERANGE";
      this.#d.onEvent(
        "autopilot",
        `RERANGE ${this.#d.config.symbol} -> [${range.lowerBound}, ${range.upperBound}] — 13.3 checklist passes (${snapshot})`,
      );
      const refused = this.#d.requestRotation({
        kind: "rerange",
        toSymbol: this.#d.config.symbol,
        lowerBound: range.lowerBound,
        upperBound: range.upperBound,
        scanTs: o.ts,
      });
      if (refused !== null) {
        // Nothing was stopped or cancelled; the next scan decides afresh.
        this.#lastDecision = "RERANGE refused (range would not start)";
        this.#d.onEvent("autopilot", `RERANGE refused before stopping anything: ${refused} (${snapshot})`);
        // A saved setting that cannot start will also block the next restart;
        // the operator should hear it, at most once per scan.
        this.#d.alert(
          `AUTOPILOT: re-range of ${this.#d.config.symbol} refused, nothing was cancelled — ${refused}`,
        );
      }
      return;
    }

    this.#lastDecision = `stay (${failing.map((r) => r.name.split(" ")[0]).join(",") || "no candidate"})`;
    const blockers = failing.map((r) => `${r.name}: ${r.detail}`).join("; ");
    this.#d.onEvent(
      "autopilot",
      `stay on ${this.#d.config.symbol} — ${blockers || "no candidate"} (${snapshot})`,
    );

    // Escalation (11.6): R1 has held past escalateAfterHours but R2-R6 block.
    const r1 = o.rules.find((r) => r.name === "R1 persistence");
    const othersBlock = failing.some((r) => r.name !== "R1 persistence");
    if (r1?.ok === true && othersBlock && o.streakMs >= this.#d.config.escalateAfterHours * HOUR) {
      const lastAlert = Number(this.#d.getMeta(META_ESCALATED_AT) ?? "0");
      if (this.#now() - lastAlert >= DAY) {
        this.#d.setMeta(META_ESCALATED_AT, String(this.#now()));
        this.#d.alert(
          `AUTOPILOT ESCALATION: ${this.#d.config.symbol} unhealthy for ` +
            `${(o.streakMs / HOUR).toFixed(0)}h but rotation is blocked — ` +
            failing
              .filter((r) => r.name !== "R1 persistence")
              .map((r) => `${r.name}: ${r.detail}`)
              .join("; "),
        );
      }
    }
  }
}
