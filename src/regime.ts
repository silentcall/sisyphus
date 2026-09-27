// Layer-1 trade permission gate (BUILD_SPEC.md Section 3).
// Deterministic, auditable rules over live 1m klines + bookTicker. ALL checks
// must be green to place NEW orders; existing orders rest untouched.
// Every red carries a human-readable reason string for the dashboard/alerts.
//
// Scope note (spec): this gate prevents re-arming into a hostile market; the
// resting buy ladder still fills on the way down. Layer 2 (risk.ts) is the
// backstop. No LLM in this loop — ever.

export interface Candle {
  /** Candle open time, epoch ms. The candle is assumed CLOSED when passed in. */
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface GateConfig {
  volWindowMin: number;
  volBaselineMin: number;
  volRatioMax: number;
  spikeCandlePct: number;
  spikeCooldownMin: number;
  spreadMaxRatio: number;
  emaPeriod: number;
  emaSlopeMaxPct: number;
}

export interface GateStatus {
  green: boolean;
  /** Empty when green; human-readable red reasons otherwise. */
  reasons: string[];
  /**
   * Amendment 2026-09-27c: the readings the checks above were decided on, for
   * the operator to watch. Display only: `green` and `reasons` are the whole
   * decision, and nothing reads these to decide anything. A reading that
   * cannot be taken yet (warm-up, too few spread samples) is null.
   */
  metrics?: GateMetrics;
}

export interface GateMetrics {
  /** Recent 1m-return stdev over its baseline; red above volRatioMax. */
  volRatio: number | null;
  volRatioMax: number;
  /** EMA slope over the last hour, %/h; red beyond +/- emaSlopeMaxPct. */
  trendPctPerHour: number | null;
  trendMaxPctPerHour: number;
  /** Current spread over its rolling median; red above spreadMaxRatio. */
  spreadRatio: number | null;
  spreadMaxRatio: number;
  /** Minutes of big-candle cooldown left; 0 when none. */
  spikeCooldownMin: number;
  /** Candles seen and needed while warming up; null once warm. */
  warmup: { have: number; need: number } | null;
}

const MINUTE_MS = 60_000;
/** EMA slope is measured over the last hour (spec: trend filter). */
const SLOPE_WINDOW_MIN = 60;
/** Rolling spread window (bookTicker samples) and minimum before the check arms. */
const SPREAD_WINDOW = 300;
const SPREAD_MIN_SAMPLES = 20;

function stdev(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class RegimeGate {
  readonly #cfg: GateConfig;
  #closes: number[] = [];
  #candleCount = 0;
  #ema: number | null = null;
  #emaSeedSum = 0;
  #emaSeedCount = 0;
  #emaHistory: number[] = [];
  #spikeUntilMs: number | null = null;
  #spreads: number[] = [];
  #lastSpreadRel: number | null = null;
  #bookCrossed = false;

  constructor(cfg: GateConfig) {
    this.#cfg = cfg;
  }

  /** Candles needed before the gate can leave warm-up. */
  get requiredCandles(): number {
    return Math.max(this.#cfg.volBaselineMin + 1, this.#cfg.emaPeriod + SLOPE_WINDOW_MIN);
  }

  get candleCount(): number {
    return this.#candleCount;
  }

  /** Seed with historical klines at startup (spec startup step 5). Oldest first. */
  seed(candles: readonly Candle[]): void {
    for (const c of candles) this.onCandleClose(c);
  }

  /** Feed every CLOSED 1m candle, live or historical, oldest first. */
  onCandleClose(c: Candle): void {
    this.#candleCount++;
    this.#closes.push(c.close);
    const maxCloses = this.#cfg.volBaselineMin + 1;
    if (this.#closes.length > maxCloses) this.#closes.splice(0, this.#closes.length - maxCloses);

    // EMA: seed with SMA of the first emaPeriod closes, then incremental.
    if (this.#ema === null) {
      this.#emaSeedSum += c.close;
      if (++this.#emaSeedCount === this.#cfg.emaPeriod) {
        this.#ema = this.#emaSeedSum / this.#cfg.emaPeriod;
      }
    } else {
      const alpha = 2 / (this.#cfg.emaPeriod + 1);
      this.#ema = alpha * c.close + (1 - alpha) * this.#ema;
    }
    if (this.#ema !== null) {
      this.#emaHistory.push(this.#ema);
      if (this.#emaHistory.length > SLOPE_WINDOW_MIN + 1) this.#emaHistory.shift();
    }

    // Spike: single-candle range >= spikeCandlePct arms the cooldown from candle close.
    const rangePct = c.low > 0 ? ((c.high - c.low) / c.low) * 100 : 0;
    if (rangePct >= this.#cfg.spikeCandlePct) {
      const candleCloseMs = c.openTime + MINUTE_MS;
      const until = candleCloseMs + this.#cfg.spikeCooldownMin * MINUTE_MS;
      if (this.#spikeUntilMs === null || until > this.#spikeUntilMs) this.#spikeUntilMs = until;
    }
  }

  onBookTicker(bid: number, ask: number): void {
    if (!(bid > 0) || !(ask > bid)) {
      this.#bookCrossed = true;
      return;
    }
    this.#bookCrossed = false;
    const rel = (ask - bid) / ((ask + bid) / 2);
    this.#lastSpreadRel = rel;
    this.#spreads.push(rel);
    if (this.#spreads.length > SPREAD_WINDOW) this.#spreads.shift();
  }

  evaluate(nowMs: number): GateStatus {
    const reasons: string[] = [];
    const cfg = this.#cfg;
    const metrics: GateMetrics = {
      volRatio: null,
      volRatioMax: cfg.volRatioMax,
      trendPctPerHour: null,
      trendMaxPctPerHour: cfg.emaSlopeMaxPct,
      spreadRatio: null,
      spreadMaxRatio: cfg.spreadMaxRatio,
      spikeCooldownMin: 0,
      warmup: null,
    };

    if (this.#candleCount < this.requiredCandles) {
      reasons.push(`warming up: ${this.#candleCount}/${this.requiredCandles} one-minute candles`);
      metrics.warmup = { have: this.#candleCount, need: this.requiredCandles };
    } else {
      // Volatility ratio: stdev of 1m log returns, recent window vs baseline.
      const returns: number[] = [];
      for (let i = 1; i < this.#closes.length; i++) {
        returns.push(Math.log(this.#closes[i]! / this.#closes[i - 1]!));
      }
      const windowStd = stdev(returns.slice(-cfg.volWindowMin));
      const baseStd = stdev(returns);
      const ratio = windowStd / Math.max(baseStd, 1e-12);
      if (baseStd > 1e-12) metrics.volRatio = ratio;
      if (baseStd > 1e-12 && ratio > cfg.volRatioMax) {
        reasons.push(`volatility ratio ${ratio.toFixed(2)} above max ${cfg.volRatioMax}`);
      }

      // Trend: EMA slope over the last hour, %/h.
      if (this.#emaHistory.length >= 2) {
        const first = this.#emaHistory[0]!;
        const last = this.#emaHistory[this.#emaHistory.length - 1]!;
        const minutes = this.#emaHistory.length - 1;
        const slopePctPerHour = ((last - first) / first) * 100 * (SLOPE_WINDOW_MIN / minutes);
        metrics.trendPctPerHour = slopePctPerHour;
        if (Math.abs(slopePctPerHour) > cfg.emaSlopeMaxPct) {
          reasons.push(
            `trend: EMA(${cfg.emaPeriod}) slope ${slopePctPerHour >= 0 ? "+" : ""}${slopePctPerHour.toFixed(2)}%/h ` +
              `exceeds ±${cfg.emaSlopeMaxPct}%/h`,
          );
        }
      }
    }

    // Spike cooldown (armed even during warm-up — a spike is a spike).
    if (this.#spikeUntilMs !== null && nowMs < this.#spikeUntilMs) {
      metrics.spikeCooldownMin = (this.#spikeUntilMs - nowMs) / MINUTE_MS;
      reasons.push(`spike cooldown: ${((this.#spikeUntilMs - nowMs) / MINUTE_MS).toFixed(1)} min remaining`);
    }

    // Spread anomaly: current spread vs rolling median (liquidity withdrawal tell).
    if (this.#bookCrossed) {
      reasons.push("order book crossed or invalid");
    } else if (this.#lastSpreadRel !== null && this.#spreads.length >= SPREAD_MIN_SAMPLES) {
      const med = median(this.#spreads);
      if (med > 0) metrics.spreadRatio = this.#lastSpreadRel / med;
      if (med > 0 && this.#lastSpreadRel > cfg.spreadMaxRatio * med) {
        reasons.push(
          `spread ${(this.#lastSpreadRel / med).toFixed(1)}x its rolling median (max ${cfg.spreadMaxRatio}x)`,
        );
      }
    }

    return { green: reasons.length === 0, reasons, metrics };
  }
}
