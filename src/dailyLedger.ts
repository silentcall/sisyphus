// In-process daily ledger (BUILD_SPEC.md 23.3, step 52).
//
// `daily_stats` used to be CLI-only because computing a day needed that day's
// 1m klines over REST, and the web process must never fetch on the operator's
// behalf. But the bot already receives every closed 1m candle on its market
// stream for the regime gate. This job keeps today's — and yesterday's, until
// the rollover pass has written it — candles in memory and upserts the same
// rows `npm run report` would, from `computeDailyStats`, on a timer.
//
// Honesty rules:
//   - Only OBSERVED candles count. A day the bot was not running for at its
//     close gets no final row from here; a partial day's time-weighted figures
//     cover the observed window only. The 22.1 NULL rule then reports such a
//     day as unknown, never as flat.
//   - This never talks to the exchange. `klinesFor` is a memory lookup.
//   - It never throws into the process: a failed pass is one event line.

import type { Candle } from "./regime.js";
import type { DayKline } from "./dailyStats.js";
import { buildDailyStats, type LedgerConfig } from "./report.js";
import { ledgerEnvironment, type GridStore, type LedgerEnvironment } from "./state.js";
import { utcMidnight } from "./risk.js";

const DAY_MS = 86_400_000;

/** The daily_stats `source` tag a ledger environment writes under — the same
 *  mapping `npm run report` and the lab use, so rows are comparable. */
export function dailyStatsSourceFor(environment: LedgerEnvironment): "live" | "shadow" {
  return environment === "shadow" || environment === "shadow-live" ? "shadow" : "live";
}

export class DailyLedgerJob {
  readonly #store: GridStore;
  readonly #config: LedgerConfig;
  readonly #source: "live" | "shadow";
  readonly #nowFn: () => number;
  readonly #onEvent: (message: string) => void;
  /** Observed candles keyed by UTC day start (ms). At most two days live here. */
  readonly #byDay = new Map<number, DayKline[]>();
  #inFlight = false;

  constructor(deps: {
    store: GridStore;
    config: LedgerConfig;
    nowFn?: () => number;
    onEvent?: (message: string) => void;
  }) {
    this.#store = deps.store;
    this.#config = deps.config;
    this.#source = dailyStatsSourceFor(ledgerEnvironment(deps.config));
    this.#nowFn = deps.nowFn ?? Date.now;
    this.#onEvent = deps.onEvent ?? (() => {});
  }

  get source(): "live" | "shadow" {
    return this.#source;
  }

  /** Feed one CLOSED candle from the market stream. Cheap and synchronous. */
  onCandle(c: Candle): void {
    const day = utcMidnight(c.openTime);
    let list = this.#byDay.get(day);
    if (list === undefined) {
      list = [];
      this.#byDay.set(day, list);
    }
    list.push({ openTime: c.openTime, high: c.high, low: c.low, close: c.close });
    // Keep yesterday until the pass after rollover has written its final row.
    const cutoff = utcMidnight(this.#nowFn()) - DAY_MS;
    for (const key of this.#byDay.keys()) if (key < cutoff) this.#byDay.delete(key);
  }

  /** Days currently held in memory, oldest first (for tests and diagnostics). */
  observedDays(): number[] {
    return [...this.#byDay.keys()].sort((a, b) => a - b);
  }

  /** Recompute and upsert yesterday and today from observed candles. */
  async tick(): Promise<void> {
    if (this.#inFlight) return;
    this.#inFlight = true;
    try {
      await buildDailyStats(this.#store, this.#config, {
        maxDays: 2,
        nowMs: this.#nowFn(),
        source: this.#source,
        klinesFor: (_symbol, dayStartMs) => Promise.resolve(this.#byDay.get(utcMidnight(dayStartMs)) ?? []),
        // A restart mid-day sees only the candles since the restart. Its
        // cycles are still the whole day's (they come from the DB), so a
        // row built from that hour would divide a full day's cycles by an
        // hour's reversals. Never let a lower-coverage pass overwrite a
        // higher one; a REST-built row (coverage 1) always stands.
        shouldPersist: (day, coverage) => {
          const existing = this.#store.dailyStatsCoverage(day, this.#source, this.#config.symbol);
          return existing === null || coverage >= existing;
        },
      });
    } catch (e) {
      this.#onEvent(`daily ledger pass failed: ${(e as Error).message}`);
    } finally {
      this.#inFlight = false;
    }
  }
}
