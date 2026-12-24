import { test } from "node:test";
import assert from "node:assert/strict";

import { formatGridSignal, gridSignal, runGridSignal } from "./gridSignal.js";
import { emptyTracks, type PositionCheck, type Tracks } from "./tracks.js";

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

const HOUR = 3_600_000;
const OPENED = NOW - 5 * DAY;
const held = (over: Partial<Tracks> = {}): Tracks => ({
  ...emptyTracks(),
  trend: { openedAt: OPENED, stop: 750 },
  grid: { openedAt: OPENED, lower: 800, upper: 1400, stop: 750 },
  log: [{ at: NOW - DAY, value: 1000, btc: 1000, start: true }],
  ...over,
});
const ok: PositionCheck = { stoppedAt: null, aboveRange: false };
const up = [90, 1000, 1000];
const down = [120, 90, 90];
const say = (closes: number[], t: Tracks, grid = ok, trend = ok) =>
  formatGridSignal(signal(closes), t, { trend, grid }, NOW);

test("grid signal: nothing open", () => {
  const start = formatGridSignal(signal(up), emptyTracks(), {}, NOW);
  assert.match(start, /BTC signal: START/);
  assert.match(start, /Trend: you may buy BTC with 50% of your money, stop-loss 750/);
  assert.match(start, /Grid: you may start .* 20% .*lower 800, upper 1,400, 10 grids, stop-loss 750/);
  assert.match(formatGridSignal(signal(down), emptyTracks(), {}, NOW), /If you have one open, close it/);
  const waiting = { ...emptyTracks(), waitUntil: { trend: 0, grid: NOW + DAY } };
  const text = formatGridSignal(signal(up), waiting, {}, NOW);
  assert.match(text, /Trend: you may buy/);
  assert.match(text, /Grid: wait until 2026-12-25/);
});

test("grid signal: with the trend trader running, nobody is told to buy that track by hand", () => {
  const text = formatGridSignal(signal(up), emptyTracks(), {}, NOW, "holds no BTC");
  assert.match(text, /Trend: automatic, do nothing\. It holds no BTC/);
  assert.match(text, /Grid: you may start/);
  assert.match(
    formatGridSignal(signal(down), held(), { trend: ok, grid: ok }, NOW, "holds no BTC"),
    /Trend: CLOSE IT/,
    "a position recorded by hand still gets its advice",
  );
});

test("grid signal: open tracks are left, reset, closed or reported as stopped", () => {
  assert.equal(say(up, held()).match(/leave it alone/g)?.length, 2);
  assert.match(say(up, held(), { ...ok, aboveRange: true }), /Grid: RESET IT.*above 1,400/);
  assert.equal(say(down, held()).match(/CLOSE IT/g)?.length, 2);
  assert.doesNotMatch(say(down, held(), { ...ok, aboveRange: true }), /RESET/, "never into a WAIT");
  assert.equal(say([90, 90, 120], held()).match(/CLOSE IT/g)?.length, 2, "a missed CLOSE still counts");
  assert.match(
    say(down, held(), { stoppedAt: NOW - DAY, aboveRange: false }),
    /Grid: the stop-loss price 750 was.*IF IT DID NOT SELL, CLOSE IT NOW/,
  );
  const lost = held({ log: [...held().log, { at: NOW, value: 650, btc: 1 }], trend: null });
  assert.match(say(up, lost), /LOSS LIMIT REACHED[^]*Trend: do not start\.[^]*Grid: CLOSE IT/);
  assert.match(say(up, held({ log: [] })), /weekly total is due/);
});

test("grid signal: bad data or a dead channel is reported, never read as a signal", async () => {
  const good = rows(up);
  const hours = Array.from({ length: 200 }, (_, i) => [TODAY - (200 - i) * HOUR, "1", "1", "1000", "1000"]);
  const run = async (
    data: unknown,
    o: { delivered?: boolean; hourly?: unknown; tracks?: () => Tracks } = {},
  ) => {
    const sent: string[] = [];
    const passed = await runGridSignal({
      klines: async () => {
        if (data instanceof Error) throw data;
        return data;
      },
      hourly: async () => o.hourly ?? hours,
      tracks: o.tracks ?? (() => held()),
      auto: () => null,
      send: async (t) => (sent.push(t), o.delivered ?? true),
      nowMs: NOW,
      log: () => {},
    });
    return { ok: passed, text: sent[0]! };
  };
  assert.equal((await run(good)).ok, true);
  assert.equal((await run(good, { delivered: false })).ok, false, "nobody was told");
  const gap = good.filter((_, i) => i !== 30);
  const late = good.slice(0, -2);
  for (const bad of [new Error("down"), { msg: "x" }, [], good.slice(-20), [[1, 2]], gap, late]) {
    const r = await run(bad);
    assert.equal(r.ok, false);
    assert.match(r.text, /CHECK FAILED/);
  }
  // A failed position check is loud, but the signal itself still goes out.
  const damaged = () => {
    throw new Error("damaged");
  };
  for (const o of [{ tracks: damaged }, { hourly: [] }, { hourly: hours.slice(0, -3) }]) {
    const r = await run(good, o);
    assert.equal(r.ok, false);
    assert.match(r.text, /BTC signal: START[^]*POSITION CHECK FAILED/);
    assert.doesNotMatch(r.text, /you may/, "never a second buy when what is open is unknown");
  }
});
