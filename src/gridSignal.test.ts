import { test } from "node:test";
import assert from "node:assert/strict";

import { formatGridSignal, gridSignal, runGridSignal } from "./gridSignal.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 24, 0, 5);
const TODAY = Date.UTC(2026, 11, 24);

/** 50 flat days at 100, then the given closes; plus today's candle, still open. */
function rows(closes: number[], open = 100): (number | string)[][] {
  const all = [...Array<number>(50).fill(100), ...closes];
  return [
    ...all.map((c, i) => [TODAY - (all.length - i) * DAY, "100", "100", "100", String(c)]),
    [TODAY, "100", "100", "100", String(open)],
  ];
}
const signal = (closes: number[], open?: number) => {
  const candles = rows(closes, open).map((r) => ({
    openTime: Number(r[0]),
    open: 100,
    high: 100,
    low: 100,
    close: Number(r[4]),
  }));
  return gridSignal(candles, NOW);
};

test("grid signal: two closes above start, one below ends, and the open candle never counts", () => {
  assert.equal(signal([90, 90, 90]).signal, "WAIT");
  const first = signal([90, 90, 120]);
  assert.deepEqual([first.signal, first.firstCloseAbove, first.day], ["WAIT", true, "2026-12-23"]);
  assert.equal(signal([90, 120, 120]).signal, "START");
  assert.equal(signal([120, 120, 120]).signal, "KEEP RUNNING");
  assert.equal(signal([120, 120, 90]).signal, "CLOSE");
  assert.equal(signal([90, 120, 90]).signal, "WAIT", "one close above never started a grid");
  assert.equal(signal([90, 90, 120], 500).signal, "WAIT", "today is not closed yet");
  assert.equal(signal([100, 100, 100]).signal, "WAIT", "equal is not above");
});

test("grid signal: the message carries the settings, and a missed CLOSE is repeated", () => {
  const start = formatGridSignal(signal([90, 1000, 1000]));
  assert.match(start, /BTC grid: START/);
  assert.match(start, /lower 800, upper 1,400, 10 grids, stop-loss 750/);
  assert.match(formatGridSignal(signal([120, 90, 90])), /still running, close it/);
});

test("grid signal: bad data or a dead channel is reported, never read as a signal", async () => {
  const run = async (data: unknown, delivered = true) => {
    const sent: string[] = [];
    const ok = await runGridSignal({
      klines: async () => {
        if (data instanceof Error) throw data;
        return data;
      },
      send: async (t) => (sent.push(t), delivered),
      nowMs: NOW,
      log: () => {},
    });
    return { ok, text: sent[0]! };
  };
  const good = rows([90, 120, 120]);
  assert.deepEqual((await run(good)).ok, true);
  assert.equal((await run(good, false)).ok, false, "nobody was told");
  const gap = good.filter((_, i) => i !== 30);
  const late = good.slice(0, -2);
  for (const bad of [new Error("down"), { msg: "x" }, [], good.slice(-20), [[1, 2]], gap, late]) {
    const r = await run(bad);
    assert.equal(r.ok, false);
    assert.match(r.text, /CHECK FAILED/);
  }
});
