// Amendment 2026-09-24 A: a refusal to start is always heard. The supervisor
// restarts a refused bot about once a minute, so the alert is sent at most
// once per 6 hours for the same reason, remembered in a small file beside the
// ledger (the working directory) because the ledger itself may be what failed.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { TelegramAlerts } from "./alerts.js";

export const STARTUP_REFUSAL_ALERT_FILE = "startup-refusal-alert.json";
export const STARTUP_REFUSAL_ALERT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface RefusalAlertRecord {
  key: string;
  atMs: number;
}

/** The reason without its numbers: the live price changes on every retry,
 *  the reason does not. */
export function refusalKey(message: string): string {
  return message.replace(/\d+(?:\.\d+)?/g, "#");
}

export function shouldAlertRefusal(prev: RefusalAlertRecord | null, message: string, nowMs: number): boolean {
  if (prev === null) return true;
  if (prev.key !== refusalKey(message)) return true;
  return nowMs - prev.atMs >= STARTUP_REFUSAL_ALERT_INTERVAL_MS;
}

export interface StartupRefusalAlertDeps {
  readRecord: () => RefusalAlertRecord | null;
  writeRecord: (record: RefusalAlertRecord) => void;
  send: (text: string) => Promise<boolean>;
  nowMs: () => number;
}

/** Sends the alert when due and records it only once it was delivered, so an
 *  alert lost to the outage behind the refusal is tried again next restart. */
export async function alertStartupRefusal(message: string, deps: StartupRefusalAlertDeps): Promise<boolean> {
  let prev: RefusalAlertRecord | null;
  try {
    prev = deps.readRecord();
  } catch {
    prev = null;
  }
  const now = deps.nowMs();
  if (!shouldAlertRefusal(prev, message, now)) return false;
  const sent = await deps.send(
    `REFUSING TO START — the bot is DOWN and retrying:\n${message}\n` +
      "This alert repeats at most every 6 hours while the reason stays the same.",
  );
  if (sent) {
    try {
      deps.writeRecord({ key: refusalKey(message), atMs: now });
    } catch {
      // A read-only directory costs a repeat alert, never the refusal itself.
    }
  }
  return sent;
}

const SECRET_ENV_NAMES = [
  "BINANCE_API_KEY",
  "BINANCE_API_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "WEB_CONTROL_TOKEN",
] as const;

/** The refusal text leaves the machine: strip every secret this process holds,
 *  whatever error produced it. */
export function redactSecrets(message: string, env: Record<string, string | undefined>): string {
  let out = message;
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value && value.length >= 8) out = out.split(value).join("[REDACTED]");
  }
  return out;
}

/** A successful start forgets the last refusal, so a later refusal for the
 *  same reason (a second failed rotation, say) is alerted at once. */
export function clearStartupRefusalRecord(): void {
  try {
    rmSync(STARTUP_REFUSAL_ALERT_FILE, { force: true });
  } catch {
    // Unwritable directory: at worst a repeat reason waits out its 6 hours.
  }
}

function readRecordFile(): RefusalAlertRecord | null {
  const raw = JSON.parse(readFileSync(STARTUP_REFUSAL_ALERT_FILE, "utf8")) as Partial<RefusalAlertRecord>;
  if (typeof raw.key !== "string" || typeof raw.atMs !== "number") return null;
  return { key: raw.key, atMs: raw.atMs };
}

function writeRecordFile(record: RefusalAlertRecord): void {
  const tmp = `${STARTUP_REFUSAL_ALERT_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, STARTUP_REFUSAL_ALERT_FILE);
}

/**
 * The top-level refusal path. It cannot rely on a valid config (that may be
 * the reason), so Telegram is on unless the raw file says telegramEnabled is
 * false, and the chat comes from the environment alone. Never throws.
 */
export async function alertStartupRefusalFromEnv(message: string, label: string): Promise<void> {
  try {
    let telegramEnabled = true;
    try {
      const raw = JSON.parse(readFileSync("gridbot.config.json", "utf8")) as Record<string, unknown>;
      // Off only where it is allowed to be off. On live the config validator
      // REFUSES telegramEnabled: false, and that refusal is exactly what must
      // not be swallowed by the same flag: the supervisor would loop silently.
      const liveByFile = raw["useTestnet"] === false && raw["shadowMode"] !== true;
      const pinnedSafe =
        process.env["SISYPHUS_FORCE_SHADOW"] === "true" || process.env["SISYPHUS_FORCE_TESTNET"] === "true";
      if (raw["telegramEnabled"] === false && !(liveByFile && !pinnedSafe)) telegramEnabled = false;
    } catch {
      // Unreadable config: say so if a chat is configured at all.
    }
    const alerts = new TelegramAlerts({
      enabled: telegramEnabled,
      botToken: process.env["TELEGRAM_BOT_TOKEN"]?.trim() || null,
      chatId: process.env["TELEGRAM_CHAT_ID"]?.trim() || null,
      retryDelaysMs: [5_000],
    });
    if (!alerts.enabled) return;
    await alertStartupRefusal(redactSecrets(message, process.env), {
      readRecord: readRecordFile,
      writeRecord: writeRecordFile,
      send: (text) => alerts.send(`[${label}] ${text}`),
      nowMs: Date.now,
    });
  } catch {
    // The refusal is already logged; an alert failure must not mask it.
  }
}
