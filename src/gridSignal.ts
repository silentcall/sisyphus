// npm run grid-signal — one Telegram message a day for a BTC grid the operator runs
// BY HAND on Binance (BUILD_SPEC.md Amendment 2026-12-23e). Reads public daily
// candles and sends text. It holds no Binance key, places no order, touches no
// ledger, and nothing in the trading bot reads it.
//
// Run from OS cron shortly after 00:00 UTC, when the daily candle closes.

import { pathToFileURL } from "node:url";

import { TelegramAlerts } from "./alerts.js";
import { BinanceRest } from "./binanceRest.js";
import { parseKlines } from "./index.js";
import type { Candle } from "./regime.js";

const SYMBOL = "BTCUSDT";
const DAY_MS = 86_400_000;
const AVERAGE_DAYS = 50;
/** Today and the two days before it each need a full average. */
const DAYS_NEEDED = AVERAGE_DAYS + 2;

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

export function formatGridSignal(s: GridSignal): string {
  const usd = (n: number): string => Math.round(n).toLocaleString("en-US");
  const gap = (s.close / s.average - 1) * 100;
  const settings =
    `Settings at a price of ${usd(s.close)}: lower ${usd(s.close * 0.8)}, upper ${usd(s.close * 1.4)}, ` +
    `10 grids, stop-loss ${usd(s.close * 0.75)}. Recalculate if the price has moved.`;
  const cooldown = "Not within 7 days of a stop-loss.";
  const advice: Record<Signal, string[]> = {
    START: ["Two closes in a row above the average: you may start a grid.", settings, cooldown],
    "KEEP RUNNING": [
      "Leave a running grid alone. If the price has been above its upper limit for a day, close it and start a new one.",
      `No grid running? You may start one. ${settings} ${cooldown}`,
    ],
    CLOSE: ["Closed below the average: close the grid and sell the coin."],
    WAIT: [
      s.firstCloseAbove
        ? "First close above the average. One more is needed before starting."
        : "Below the average: do not start.",
      ...(s.firstCloseAbove ? [] : ["If a grid is still running, close it."]),
    ],
  };
  return [
    `BTC grid: ${s.signal}`,
    `${s.day} close ${usd(s.close)}, ${AVERAGE_DAYS}-day average ${usd(s.average)} (${gap >= 0 ? "+" : ""}${gap.toFixed(1)}%)`,
    ...advice[s.signal],
  ].join("\n");
}

export interface GridSignalDeps {
  klines: () => Promise<unknown>;
  send: (text: string) => Promise<boolean>;
  nowMs: number;
  log: (message: string) => void;
}

/** False when the check failed or nobody was told, so cron can see it. */
export async function runGridSignal(deps: GridSignalDeps): Promise<boolean> {
  let text: string;
  let checked = true;
  try {
    text = formatGridSignal(gridSignal(parseKlines(await deps.klines()), deps.nowMs));
  } catch (e) {
    checked = false;
    text = `BTC grid: CHECK FAILED (${(e as Error).message}). Look at the chart yourself today.`;
  }
  deps.log(text);
  const delivered = await deps.send(text);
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
    send: (text) => alerts.send(text),
    nowMs: Date.now(),
    log: (m) => console.log(m),
  });
  process.exitCode = ok ? 0 : 1;
}
