// npm run grid-signal — one Telegram message a day for the BTC trend and grid
// tracks the operator runs BY HAND on Binance (BUILD_SPEC.md Amendments
// 2026-12-23e and 2026-12-24). Reads public candles and tracks.json, and sends
// text. It holds no Binance key, places no order, touches no ledger, and nothing
// in the trading bot reads it.
//
// Run from OS cron shortly after 00:00 UTC, when the daily candle closes.

import { pathToFileURL } from "node:url";

import { TelegramAlerts } from "./alerts.js";
import { BinanceRest } from "./binanceRest.js";
import { parseKlines } from "./index.js";
import type { Candle } from "./regime.js";
import {
  checkPosition,
  loadTracks,
  lossLimitHit,
  SYMBOL,
  valueIsDue,
  type PositionCheck,
  type TrackName,
  type Tracks,
} from "./tracks.js";
import { formatTrend, loadTrend } from "./trendState.js";

const DAY_MS = 86_400_000;
export const AVERAGE_DAYS = 50;
/** Today and the two days before it each need a full average. */
export const DAYS_NEEDED = AVERAGE_DAYS + 2;

export type Signal = "START" | "KEEP RUNNING" | "CLOSE" | "WAIT";

export interface GridSignal {
  signal: Signal;
  day: string;
  close: number;
  average: number;
  /** Closed above the average on the last day, but not yet two in a row. */
  firstCloseAbove: boolean;
}

/** Two closes in a row above the average start a grid; one close below ends it. */
export function gridSignal(candles: readonly Candle[], nowMs: number): GridSignal {
  // The last candle Binance returns is still open, so its close is not a close.
  const closed = candles.filter((c) => c.openTime + DAY_MS <= nowMs).slice(-DAYS_NEEDED);
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  closed.forEach((c, i) => {
    if (c.openTime !== today - (closed.length - i) * DAY_MS || !(Number.isFinite(c.close) && c.close > 0)) {
      throw new Error("daily candles are missing, late or invalid");
    }
  });
  if (closed.length < DAYS_NEEDED) throw new Error(`need ${DAYS_NEEDED} closed days, got ${closed.length}`);

  const averageAt = (back: number): number =>
    closed.slice(closed.length - back - AVERAGE_DAYS, closed.length - back).reduce((s, c) => s + c.close, 0) /
    AVERAGE_DAYS;
  const [now, before, earlier] = [0, 1, 2].map((b) => closed.at(-1 - b)!.close > averageAt(b));
  const last = closed.at(-1)!;
  return {
    signal: now
      ? before
        ? earlier
          ? "KEEP RUNNING"
          : "START"
        : "WAIT"
      : before && earlier
        ? "CLOSE"
        : "WAIT",
    day: new Date(last.openTime).toISOString().slice(0, 10),
    close: last.close,
    average: averageAt(0),
    firstCloseAbove: now! && !before,
  };
}

const usd = (n: number): string => Math.round(n).toLocaleString("en-US");
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Prices for a new grid: 20% below to 40% above, stop-loss at -25%. */
export const gridSettings = (price: number): { lower: number; upper: number; stop: number } => ({
  lower: Math.round(price * 0.8),
  upper: Math.round(price * 1.4),
  stop: Math.round(price * 0.75),
});

export interface Advice {
  signal: GridSignal;
  /** Null when the record could not be read: then nobody knows what is open. */
  tracks: Tracks | null;
  /** Null when the position check could not run. */
  checks: Partial<Record<TrackName, PositionCheck>> | null;
  nowMs: number;
  /** What the trend trader reports, when it runs: then nobody should buy that track by hand. */
  auto: string | null;
}

/** What to do with one track today. */
export function advise(name: TrackName, { signal: s, tracks, checks, nowMs, auto }: Advice): string {
  const running = s.signal === "START" || s.signal === "KEEP RUNNING";
  const limit = tracks && lossLimitHit(tracks);
  const p = gridSettings(s.close);
  const settings =
    `Settings at a price of ${usd(s.close)}: lower ${usd(p.lower)}, upper ${usd(p.upper)}, ` +
    `10 grids, stop-loss ${usd(p.stop)}. Recalculate if the price has moved.`;
  if (name === "trend" && auto !== null && !tracks?.trend) {
    return `automatic, do nothing. It ${auto}.${limit ? " To close it, sell everything on the control page." : ""}`;
  }
  if (!tracks) {
    return running
      ? "your record could not be read. Check on Binance what you have open before buying."
      : "do not start. If you have one open, close it.";
  }
  const open = tracks[name];
  const check = checks?.[name];
  if (!open) {
    if (limit !== null) return "do not start.";
    if (!running)
      return s.firstCloseAbove ? "do not start yet." : "do not start. If you have one open, close it.";
    if (tracks.waitUntil[name] > nowMs)
      return `wait until ${isoDay(tracks.waitUntil[name])} after the stop-loss.`;
    return name === "trend"
      ? `you may buy BTC with 50% of your money, stop-loss ${usd(p.stop)}.`
      : `you may start a grid with 20% of your money. ${settings}`;
  }
  if (check && check.stoppedAt !== null) {
    return (
      `the stop-loss price ${usd(open.stop)} was reached on ${isoDay(check.stoppedAt)}. ` +
      `Check on Binance that it sold. IF IT DID NOT SELL, CLOSE IT NOW. Then record it: stop ${name}`
    );
  }
  if (limit !== null || !running) return "CLOSE IT and sell the coin.";
  if (check?.aboveRange) {
    return `RESET IT. The price has been above ${usd(open.upper!)} for a day: close it and start a new one. ${settings}`;
  }
  return "leave it alone.";
}

export function formatGridSignal(
  s: GridSignal,
  tracks: Tracks | null,
  checks: Partial<Record<TrackName, PositionCheck>> | null,
  nowMs: number,
  auto: string | null = null,
): string {
  const gap = (s.close / s.average - 1) * 100;
  const limit = tracks && lossLimitHit(tracks);
  const advice = (name: TrackName): string => advise(name, { signal: s, tracks, checks, nowMs, auto });

  return [
    `BTC signal: ${s.signal}`,
    `${s.day} close ${usd(s.close)}, ${AVERAGE_DAYS}-day average ${usd(s.average)} (${gap >= 0 ? "+" : ""}${gap.toFixed(1)}%)`,
    ...(s.firstCloseAbove ? ["First close above the average. One more is needed before starting."] : []),
    ...(limit !== null
      ? [`LOSS LIMIT REACHED on ${isoDay(limit)}: close both tracks and stop for good.`]
      : []),
    `Trend: ${advice("trend")}`,
    `Grid: ${advice("grid")}`,
    ...(checks === null
      ? ["POSITION CHECK FAILED: look at your stop-loss and the grid's upper limit yourself today."]
      : []),
    ...(tracks && valueIsDue(tracks, nowMs) ? ["Your weekly total is due."] : []),
  ].join("\n");
}

export interface GridSignalDeps {
  klines: () => Promise<unknown>;
  hourly: () => Promise<unknown>;
  tracks: () => Tracks;
  /** Null when the trend trader was never started. */
  auto: () => string | null;
  /** `checked` is false when the check, or part of it, failed. */
  send: (text: string, checked: boolean) => Promise<boolean>;
  nowMs: number;
  log: (message: string) => void;
}

/** False when the check failed or nobody was told, so cron can see it. */
export async function runGridSignal(deps: GridSignalDeps): Promise<boolean> {
  let text: string;
  let checked = true;
  try {
    const signal = gridSignal(parseKlines(await deps.klines()), deps.nowMs);
    let tracks: Tracks | null = null;
    let checks: Partial<Record<TrackName, PositionCheck>> | null = {};
    // The signal still goes out when only the position check fails: a CLOSE must not be lost.
    try {
      tracks = deps.tracks();
      if (tracks.trend || tracks.grid) {
        const hours = parseKlines(await deps.hourly());
        if (tracks.trend) checks.trend = checkPosition(tracks.trend, hours, deps.nowMs);
        if (tracks.grid) checks.grid = checkPosition(tracks.grid, hours, deps.nowMs);
      }
    } catch (e) {
      checked = false;
      checks = null;
      deps.log(`position check failed: ${(e as Error).message}`);
    }
    let auto: string | null;
    try {
      auto = deps.auto();
    } catch (e) {
      checked = false;
      auto = `could not be read (${(e as Error).message})`;
    }
    text = formatGridSignal(signal, tracks, checks, deps.nowMs, auto);
  } catch (e) {
    checked = false;
    text = `BTC signal: CHECK FAILED (${(e as Error).message}). Look at the chart yourself today.`;
  }
  deps.log(text);
  const delivered = await deps.send(text, checked);
  if (!delivered) deps.log("not delivered: check TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and the network");
  return checked && delivered;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rest = new BinanceRest({ useTestnet: false, apiKey: "", apiSecret: "" });
  const alerts = new TelegramAlerts({
    enabled: true,
    botToken: process.env["TELEGRAM_BOT_TOKEN"]?.trim() || null,
    chatId: process.env["TELEGRAM_CHAT_ID"]?.trim() || null,
    retryDelaysMs: [5_000, 30_000, 120_000],
    onEvent: (m) => console.error(m),
  });
  const ok = await runGridSignal({
    klines: () => rest.klines(SYMBOL, "1d", DAYS_NEEDED + 1),
    hourly: () => rest.klines(SYMBOL, "1h", 1000),
    tracks: loadTracks,
    auto: () => {
      const trend = loadTrend();
      return trend && formatTrend(trend, Date.now());
    },
    send: (text) => alerts.send(text),
    nowMs: Date.now(),
    log: (m) => console.log(m),
  });
  process.exitCode = ok ? 0 : 1;
}
