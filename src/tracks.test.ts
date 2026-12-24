import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyCommand,
  checkPosition,
  emptyTracks,
  formatResult,
  lossLimitHit,
  parseTracks,
  valueIsDue,
  type Tracks,
} from "./tracks.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 24, 0, 5);
const run = (t: Tracks, line: string, btc = 58_000, at = NOW) => applyCommand(t, line.split(" "), btc, at);

test("tracks: open, stop with a 7-day wait, close, and survive a save", () => {
  let t = run(emptyTracks(), "open grid 46,400 81,200 43,500");
  t = run(t, "open trend 43500");
  assert.deepEqual(t.grid, { openedAt: NOW, stop: 43_500, lower: 46_400, upper: 81_200 });
  assert.deepEqual(parseTracks(JSON.stringify(t)), t);
  assert.throws(() => run(t, "open trend 43500"), /already open/);
  t = run(t, "stop grid");
  assert.deepEqual([t.grid, t.waitUntil.grid], [null, NOW + 7 * DAY]);
  t = run(t, "close trend");
  assert.deepEqual([t.trend, t.waitUntil.trend], [null, 0]);
  assert.throws(() => run(t, "close trend"), /not recorded as open/);
});

test("tracks: mistyped commands and damaged files are refused", () => {
  const t = run(emptyTracks(), "start 1000");
  for (const line of [
    "open grid 46400 43500",
    "open grid 81200 46400 43500",
    "open grid 4640 81200 4350",
    "open grid 60000 81200 43500",
    "open trend 43.5",
    "open trend 4,35",
    "open trend 59000",
    "open coin 43500",
    "value -5",
    "value",
    "start 0",
    "sell trend",
    "close trend now",
  ]) {
    assert.throws(() => run(t, line), Error, line);
  }
  assert.throws(() => run(emptyTracks(), "value 900"), /starting money first/);
  const grid = { openedAt: 1, stop: 1, lower: 1 };
  for (const bad of [
    "",
    "{}",
    "null",
    "[]",
    JSON.stringify({ ...t, grid }),
    JSON.stringify({ ...t, log: [{}] }),
  ]) {
    assert.throws(() => parseTracks(bad), /damaged/, bad);
  }
});

test("tracks: results compare with holding, and the loss limit latches until a new start", () => {
  let t = run(emptyTracks(), "start 1000", 50_000);
  t = run(t, "value 900", 55_000, NOW + DAY);
  assert.match(formatResult(t), /Total 900 .*-10\.0%[^]*holding BTC: \+10\.0%[^]*at 650/);
  assert.equal(lossLimitHit(run(t, "value 651")), null);
  t = run(t, "value 650", 40_000, NOW + 2 * DAY);
  t = run(t, "value 900", 55_000, NOW + 3 * DAY);
  assert.equal(lossLimitHit(t), NOW + 2 * DAY);
  assert.equal(lossLimitHit(run(t, "start 900")), null);
  assert.equal(valueIsDue(t, NOW + 30 * DAY), false, "nothing open");
  const open = run(t, "open trend 43500");
  assert.equal(valueIsDue(open, NOW + 10 * DAY), false);
  assert.equal(valueIsDue(open, NOW + 10 * DAY + 1), true);
});

test("tracks: money added or taken out neither resets the loss limit nor counts as a result", () => {
  let t = run(emptyTracks(), "start 1000");
  t = run(t, "value 700");
  t = run(t, "add 100 800");
  assert.match(formatResult(t), /Total 800 .*-30\.0%[^]*at 743/);
  assert.equal(lossLimitHit(run(t, "value 743")), null);
  assert.equal(lossLimitHit(run(t, "value 742", 58_000, NOW + DAY)), NOW + DAY);
  t = run(t, "take 400 400");
  assert.match(formatResult(t), /Total 400 .*-30\.0%[^]*at 371/);
  assert.equal(lossLimitHit(t), null, "taking money out is not a loss");
  assert.deepEqual(parseTracks(JSON.stringify(t)), t);
  const hit = run(run(t, "value 300"), "add 1000 1300", 58_000, NOW + DAY);
  assert.equal(lossLimitHit(hit), NOW, "adding money does not clear a limit that was reached");
  for (const line of ["add 100", "add 0 800", "add 900 800", "add 800 800", "take 100 0", "take -5 800"]) {
    assert.throws(() => run(t, line), Error, line);
  }
  assert.throws(() => run(emptyTracks(), "add 100 800"), /starting money first/);
  const log = [...t.log, { at: 1, value: 100, btc: 1, flow: 100 }];
  assert.throws(() => parseTracks(JSON.stringify({ ...t, log })), /damaged/);
});

test("tracks: position check sees the stop and a full day above the range", () => {
  const top = Math.floor(NOW / HOUR) * HOUR;
  /** Closes for the last hours, newest last, plus the hour still open. */
  const hours = (closes: number[], low = 60) =>
    [...closes, 999].map((close, i) => ({
      openTime: top - (closes.length - i) * HOUR,
      open: 1,
      high: 1,
      low,
      close,
    }));
  const track = { openedAt: NOW - 40 * HOUR, lower: 80, upper: 140, stop: 50 };
  const day = Array<number>(24).fill(141);
  const above = (closes: number[], t: { openedAt: number; stop: number; upper?: number } = track) =>
    checkPosition(t, hours(closes), NOW).aboveRange;
  assert.equal(above([100, ...day]), true);
  assert.equal(above([100, ...day.slice(1)]), false);
  assert.equal(above([...day, 140]), false, "back inside");
  assert.equal(above([100, ...day], { ...track, openedAt: NOW - 10 * HOUR }), false, "opened today");
  assert.equal(
    above([100, ...day], { openedAt: track.openedAt, stop: 50 }),
    false,
    "no range on the trend track",
  );
  assert.equal(checkPosition(track, hours([100, ...day]), NOW).stoppedAt, null);
  assert.equal(checkPosition(track, hours([100, 100], 50), NOW).stoppedAt, top - 2 * HOUR);
  const before = { ...track, openedAt: top - HOUR + 1 };
  assert.equal(
    checkPosition(before, hours([100, 100], 50), NOW).stoppedAt,
    null,
    "a low from before the start",
  );
  assert.throws(() => checkPosition(track, hours([100]).slice(0, 0), NOW), /late/);
  assert.throws(() => checkPosition(track, hours([100, 100]).slice(0, 1), NOW), /late/);
});
