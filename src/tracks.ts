// npm run tracks — what the operator holds BY HAND on Binance (BUILD_SPEC.md
// Amendment 2026-12-24): a trend track, a grid track, and a weekly total. The
// daily signal reads it to say what to do with each track. No Binance key, no
// orders; the trading bot never reads this file.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { BinanceRest } from "./binanceRest.js";
import { writeFileAtomic } from "./config.js";
import { parseKlines } from "./index.js";
import type { Candle } from "./regime.js";

export const SYMBOL = "BTCUSDT";
export const TRACKS_FILE = "tracks.json";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Stop for good at this loss on the starting money. */
const LOSS_LIMIT = 0.35;

export type TrackName = "trend" | "grid";
const NAMES: readonly TrackName[] = ["trend", "grid"];

export interface OpenTrack {
  openedAt: number;
  stop: number;
  /** Grid only. */
  lower?: number;
  upper?: number;
}

export interface Tracks {
  trend: OpenTrack | null;
  grid: OpenTrack | null;
  /** After a stop-loss: no new start before this time. */
  waitUntil: Record<TrackName, number>;
  /** Total value over time. `start` begins a fresh count; `flow` is money added (+) or
   *  taken out (-), already included in that entry's value. */
  log: { at: number; value: number; btc: number; start?: true; flow?: number }[];
}

export const emptyTracks = (): Tracks => ({
  trend: null,
  grid: null,
  waitUntil: { trend: 0, grid: 0 },
  log: [],
});

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const usd = (n: number): string => Math.round(n).toLocaleString("en-US");
const pct = (r: number): string => `${r >= 0 ? "+" : ""}${(r * 100).toFixed(1)}%`;

/** Throws on anything unexpected: a damaged file must not read as "nothing open". */
export function parseTracks(text: string): Tracks {
  const bad = new Error(`${TRACKS_FILE} is damaged`);
  let t: Tracks;
  try {
    t = JSON.parse(text) as Tracks;
  } catch {
    throw bad;
  }
  const positive = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n > 0;
  const track = (o: OpenTrack | null, grid: boolean): boolean =>
    o === null ||
    (typeof o === "object" &&
      positive(o.openedAt) &&
      positive(o.stop) &&
      (!grid || (positive(o.lower) && positive(o.upper))));
  if (
    typeof t !== "object" ||
    t === null ||
    !track(t.trend, false) ||
    !track(t.grid, true) ||
    !NAMES.every((n) => Number.isFinite(t.waitUntil?.[n])) ||
    !Array.isArray(t.log) ||
    !t.log.every((e) => positive(e?.at) && positive(e.btc) && Number.isFinite(e.value) && e.value >= 0) ||
    !t.log.every((e) => e.flow === undefined || (Number.isFinite(e.flow) && e.value > Math.max(0, e.flow))) ||
    (t.log.length > 0 && !(t.log[0]!.start && t.log.every((e) => !e.start || e.value > 0)))
  ) {
    throw bad;
  }
  return t;
}

export function loadTracks(): Tracks {
  try {
    return parseTracks(readFileSync(TRACKS_FILE, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyTracks();
    throw e;
  }
}

export interface PositionCheck {
  /** When the stop-loss price was reached, or null. */
  stoppedAt: number | null;
  /** Grid only: the price stayed above the upper limit for the last 24 hours. */
  aboveRange: boolean;
}

/** Hourly candles, oldest first. The hour a track was opened in is skipped. */
export function checkPosition(track: OpenTrack, hours: readonly Candle[], nowMs: number): PositionCheck {
  const closed = hours.filter((c) => c.openTime + HOUR_MS <= nowMs);
  const last = closed.at(-1);
  if (!last || last.openTime + 2 * HOUR_MS <= nowMs || !closed.every((c) => c.low > 0 && c.close > 0)) {
    throw new Error("hourly candles are missing, late or invalid");
  }
  const held = closed.filter((c) => c.openTime >= track.openedAt);
  const day = held.slice(-24);
  const { upper } = track;
  return {
    stoppedAt: held.find((c) => c.low <= track.stop)?.openTime ?? null,
    aboveRange:
      upper !== undefined &&
      day.length === 24 &&
      last.openTime - day[0]!.openTime === 23 * HOUR_MS &&
      day.every((c) => c.close > upper),
  };
}

const sinceStart = (t: Tracks): Tracks["log"] =>
  t.log.slice(t.log.reduce((at, e, i) => (e.start ? i : at), 0));

/**
 * What each total since `start` is compared with. Money added or taken out moves it
 * in proportion, so it is neither profit nor loss and earlier losses still count.
 */
function comparedWith(log: Tracks["log"]): number[] {
  let base = log[0]?.value ?? 0;
  return log.map((e) => (e.flow === undefined ? base : (base *= e.value / (e.value - e.flow))));
}

/** The first total at or past the loss limit. A later recovery does not clear it; a new `start` does. */
export function lossLimitHit(t: Tracks): number | null {
  const log = sinceStart(t);
  const base = comparedWith(log);
  return log.find((e, i) => e.value <= base[i]! * (1 - LOSS_LIMIT))?.at ?? null;
}

/** True when a track is open and the total is missing or more than a week old. */
export function valueIsDue(t: Tracks, nowMs: number): boolean {
  return (t.trend !== null || t.grid !== null) && !(nowMs - (t.log.at(-1)?.at ?? 0) <= 7 * DAY_MS);
}

export function formatResult(t: Tracks): string {
  const log = sinceStart(t);
  const [start, last] = [log[0], log.at(-1)];
  if (!start || !last) return "No total recorded yet. Record your starting money with: start AMOUNT";
  const hit = lossLimitHit(t);
  const base = comparedWith(log).at(-1)!;
  return [
    `Total ${usd(last.value)} on ${isoDay(last.at)}: ${pct(last.value / base - 1)} since ${isoDay(start.at)} (started with ${usd(start.value)})`,
    ...(log.some((e) => e.flow !== undefined)
      ? ["Money you added or took out is not counted as profit or loss."]
      : []),
    `Just holding BTC: ${pct(last.btc / start.btc - 1)}`,
    hit === null
      ? `Stop for good at ${usd(base * (1 - LOSS_LIMIT))} (-${LOSS_LIMIT * 100}%)`
      : `LOSS LIMIT REACHED on ${isoDay(hit)}: close both tracks and stop for good.`,
  ].join("\n");
}

const USAGE = `Usage:
  start AMOUNT                 your starting money in USDT (again only to forget all earlier results)
  value AMOUNT                 your total value now, once a week
  add AMOUNT TOTAL             you added money; TOTAL is your total value after it
  take AMOUNT TOTAL            you took money out; TOTAL is your total value after it
  open trend STOP              you bought BTC; STOP is your stop-loss price
  open grid LOWER UPPER STOP   you started a grid, with the prices you typed into Binance
  close trend | close grid     you closed it
  stop trend | stop grid       its stop-loss sold it (starts the 7-day wait)`;

/** Returns the new state; throws, changing nothing, when the command makes no sense. */
export function applyCommand(t: Tracks, args: readonly string[], btc: number, nowMs: number): Tracks {
  const [command, name, ...rest] = args;
  // "81,200" is how the alert prints it, so accept it back.
  const amount = (s: string | undefined): number => {
    if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(s ?? "")) throw new Error(USAGE);
    return Number(s!.replaceAll(",", ""));
  };
  if (command === "start" || command === "value") {
    if (rest.length > 0) throw new Error(USAGE);
    const value = amount(name);
    if (command === "start" && !(value > 0)) throw new Error("the starting money must be above 0");
    if (command === "value" && t.log.length === 0)
      throw new Error("record your starting money first: start AMOUNT");
    return {
      ...t,
      log: [...t.log, { at: nowMs, value, btc, ...(command === "start" ? { start: true } : {}) }],
    };
  }
  if (command === "add" || command === "take") {
    if (rest.length !== 1) throw new Error(USAGE);
    if (t.log.length === 0) throw new Error("record your starting money first: start AMOUNT");
    const flow = command === "add" ? amount(name) : -amount(name);
    const value = amount(rest[0]);
    if (flow === 0 || !(value > Math.max(0, flow))) {
      throw new Error(
        "TOTAL is your total value after the change, so these amounts do not fit; nothing was saved",
      );
    }
    return { ...t, log: [...t.log, { at: nowMs, value, btc, flow }] };
  }
  const track = NAMES.find((n) => n === name);
  if (!track) throw new Error(USAGE);
  if (command === "open") {
    if (t[track]) throw new Error(`the ${track} track is already open; close it first: close ${track}`);
    if (rest.length !== (track === "grid" ? 3 : 1)) throw new Error(USAGE);
    const [lower, upper] = track === "grid" ? [amount(rest[0]), amount(rest[1])] : [btc, btc];
    const stop = amount(rest.at(-1));
    // Catches a mistyped price: BTC must be in the range, and the stop below it but not absurdly so.
    if (!(stop < lower && lower <= btc && btc <= upper && stop > btc / 2)) {
      throw new Error(`these prices do not fit BTC at ${usd(btc)}; nothing was saved`);
    }
    const open = { openedAt: nowMs, stop, ...(track === "grid" ? { lower, upper } : {}) };
    return { ...t, [track]: open, waitUntil: { ...t.waitUntil, [track]: 0 } };
  }
  if ((command !== "close" && command !== "stop") || rest.length > 0) throw new Error(USAGE);
  if (!t[track]) throw new Error(`the ${track} track is not recorded as open`);
  const waitUntil = command === "stop" ? { ...t.waitUntil, [track]: nowMs + 7 * DAY_MS } : t.waitUntil;
  return { ...t, [track]: null, waitUntil };
}

export function formatTracks(t: Tracks, nowMs: number): string {
  const line = (n: TrackName): string => {
    const o = t[n];
    if (!o) return `${n}: not open${t.waitUntil[n] > nowMs ? `, wait until ${isoDay(t.waitUntil[n])}` : ""}`;
    const range = n === "grid" ? `, lower ${usd(o.lower!)}, upper ${usd(o.upper!)}` : "";
    return `${n}: open since ${isoDay(o.openedAt)}${range}, stop-loss ${usd(o.stop)}`;
  };
  return [...NAMES.map(line), formatResult(t)].join("\n");
}

async function main(args: readonly string[]): Promise<void> {
  let tracks = loadTracks();
  if (args.length > 0) {
    const rest = new BinanceRest({ useTestnet: false, apiKey: "", apiSecret: "" });
    const btc = parseKlines(await rest.klines(SYMBOL, "1m", 1))[0]?.close;
    if (!(btc !== undefined && btc > 0)) throw new Error("no BTC price from Binance; nothing was saved");
    tracks = applyCommand(tracks, args, btc, Date.now());
    writeFileAtomic(TRACKS_FILE, `${JSON.stringify(tracks, null, 2)}\n`);
  }
  console.log(formatTracks(tracks, Date.now()));
  if (args.length === 0) console.log(`\n${USAGE}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
}
