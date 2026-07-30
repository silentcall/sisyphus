import { test } from "node:test";
import assert from "node:assert/strict";

import { RegimeGate, type Candle, type GateConfig } from "./regime.js";

const CFG: GateConfig = {
  volWindowMin: 30,
  volBaselineMin: 360,
  volRatioMax: 3.0,
  spikeCandlePct: 1.5,
  spikeCooldownMin: 15,
  spreadMaxRatio: 3.0,
  emaPeriod: 200,
  emaSlopeMaxPct: 0.8,
};

const T0 = 1_750_000_000_000;
const MIN = 60_000;

/** Build consecutive 1m candles from a list of closes; range ~rangePct% around the body. */
function candlesFrom(closes: number[], startTime: number, prevClose: number, rangePct = 0.02): Candle[] {
  const out: Candle[] = [];
  let prev = prevClose;
  for (let i = 0; i < closes.length; i++) {
    const close = closes[i]!;
    const hi = Math.max(prev, close) * (1 + rangePct / 200);
    const lo = Math.min(prev, close) * (1 - rangePct / 200);
    out.push({ openTime: startTime + i * MIN, open: prev, high: hi, low: lo, close });
    prev = close;
  }
  return out;
}

/** Calm tape: tiny alternating ±0.005% moves around a base price. */
function calmCloses(n: number, base = 60000): number[] {
  return Array.from({ length: n }, (_, i) => base * (1 + (i % 2 === 0 ? 1 : -1) * 0.00005));
}

function seededGate(n = CFG.volBaselineMin + 1): { gate: RegimeGate; lastTime: number } {
  const gate = new RegimeGate(CFG);
  const candles = candlesFrom(calmCloses(n), T0, 60000);
  gate.seed(candles);
  return { gate, lastTime: T0 + n * MIN };
}

test("warm-up: red with a progress reason until enough candles", () => {
  const gate = new RegimeGate(CFG);
  gate.seed(candlesFrom(calmCloses(100), T0, 60000));
  const status = gate.evaluate(T0 + 100 * MIN);
  assert.equal(status.green, false);
  assert.ok(
    status.reasons.some((r) => r.startsWith("warming up: 100/361")),
    status.reasons.join("|"),
  );
});

test("calm seeded market: green with no reasons", () => {
  const { gate, lastTime } = seededGate();
  const status = gate.evaluate(lastTime);
  assert.deepEqual(status, { green: true, reasons: [] });
});

test("volatility ratio: 30 minutes of violent chop turns the gate red", () => {
  const { gate, lastTime } = seededGate();
  // ±0.6% alternating closes: candle bodies span ~1.2% (under the 1.5% spike
  // threshold) but are huge vs the calm baseline, so only the vol check fires.
  const wild = Array.from({ length: 30 }, (_, i) => 60000 * (1 + (i % 2 === 0 ? 1 : -1) * 0.006));
  gate.seed(candlesFrom(wild, lastTime, 60000));
  const status = gate.evaluate(lastTime + 30 * MIN);
  assert.equal(status.green, false);
  assert.ok(
    status.reasons.some((r) => r.includes("volatility ratio")),
    status.reasons.join("|"),
  );
  assert.ok(!status.reasons.some((r) => r.includes("spike")), "spike must not fire on sub-threshold candles");
});

test("spike -> cooldown -> recovery (the spec sequence)", () => {
  const { gate, lastTime } = seededGate();
  // One candle with a 2% wick but close == open: range spike, no close-to-close return.
  const spikeCandle: Candle = {
    openTime: lastTime,
    open: 60000,
    high: 60000 * 1.02,
    low: 60000,
    close: 60000,
  };
  gate.onCandleClose(spikeCandle);
  const candleClose = lastTime + MIN;

  const during = gate.evaluate(candleClose + 5 * MIN);
  assert.equal(during.green, false);
  assert.ok(
    during.reasons.some((r) => r.includes("spike cooldown: 10.0 min remaining")),
    during.reasons.join("|"),
  );

  const stillRed = gate.evaluate(candleClose + 14 * MIN);
  assert.equal(stillRed.green, false);

  const recovered = gate.evaluate(candleClose + 15 * MIN + 1);
  assert.equal(recovered.green, true, recovered.reasons.join("|"));
});

test("trend filter: steady climb beyond 0.8%/h turns the gate red", () => {
  const gate = new RegimeGate(CFG);
  // +0.02%/min = +1.2%/h, constant returns so the vol ratio stays quiet.
  const closes = Array.from({ length: 400 }, (_, i) => 60000 * Math.pow(1.0002, i + 1));
  gate.seed(candlesFrom(closes, T0, 60000));
  const status = gate.evaluate(T0 + 400 * MIN);
  assert.equal(status.green, false);
  const reason = status.reasons.find((r) => r.includes("trend"));
  assert.ok(reason, status.reasons.join("|"));
  assert.ok(reason.includes("+1.2"), `slope should be ~+1.2%/h: ${reason}`);
  assert.ok(
    !status.reasons.some((r) => r.includes("volatility")),
    "constant returns must not trip vol ratio",
  );
});

test("spread anomaly: current spread vs rolling median", () => {
  const { gate, lastTime } = seededGate();
  // Normal spread ~6 USDT on 60000 mid.
  for (let i = 0; i < 50; i++) gate.onBookTicker(59997, 60003);
  assert.equal(gate.evaluate(lastTime).green, true);
  // Liquidity pulls: spread jumps 5x.
  gate.onBookTicker(59985, 60015);
  const wide = gate.evaluate(lastTime);
  assert.equal(wide.green, false);
  assert.ok(
    wide.reasons.some((r) => r.includes("spread") && r.includes("5.0x")),
    wide.reasons.join("|"),
  );
  // Book normalizes: green again.
  gate.onBookTicker(59997, 60003);
  assert.equal(gate.evaluate(lastTime).green, true);
});

test("crossed order book is red", () => {
  const { gate, lastTime } = seededGate();
  gate.onBookTicker(60010, 60000);
  const status = gate.evaluate(lastTime);
  assert.equal(status.green, false);
  assert.ok(status.reasons.some((r) => r.includes("crossed")));
});

test("multiple simultaneous reds report every reason", () => {
  const { gate, lastTime } = seededGate();
  const wild = Array.from({ length: 30 }, (_, i) => 60000 * (1 + (i % 2 === 0 ? 1 : -1) * 0.012));
  gate.seed(candlesFrom(wild, lastTime, 60000, 1.6)); // wide ranges also arm the spike cooldown
  const status = gate.evaluate(lastTime + 30 * MIN);
  assert.equal(status.green, false);
  assert.ok(status.reasons.length >= 2, status.reasons.join("|"));
});
