// Standalone kill switch (BUILD_SPEC.md Sections 4 and 6): cancel ALL open
// orders for the configured symbol and exit. `npm run flatten` must work even
// if the main process is dead — so this deliberately depends on nothing but
// the exchange: no SQLite, no engine. The local DB is reconciled at next start.

import { pathToFileURL } from "node:url";

import { loadConfigFile, loadCredentials } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { TelegramAlerts } from "./alerts.js";
import { FileLogger } from "./logger.js";

interface ExchangeOpenOrder {
  clientOrderId: string;
  orderId: number;
  side: string;
  price: string;
  origQty: string;
  status: string;
}

export interface FlattenDeps {
  /** Test seam for the paper-pin refusal; defaults to process.env. */
  env?: Record<string, string | undefined>;
  rest: Pick<BinanceRest, "signed">;
  symbol: string;
  out: (line: string) => void;
  alert?: (text: string) => Promise<boolean>;
}

/** Cancel everything open on the symbol. Returns how many orders were canceled. */
export async function runFlatten(deps: FlattenDeps): Promise<number> {
  const { rest, symbol, out } = deps;
  // The guard lives HERE, not only in flatten's CLI main: rotate.ts reaches
  // cancel-all through this same function, and the paper container must
  // refuse on every entry point (ultrareview 2026-09-15).
  const refusal = flattenRefusalUnderPaperPin(deps.env);
  if (refusal !== null) {
    out(refusal);
    throw new Error(refusal);
  }

  const open = (await rest.signed("GET", "/api/v3/openOrders", { symbol })) as ExchangeOpenOrder[];
  if (!Array.isArray(open)) throw new Error("unexpected openOrders response shape");

  if (open.length === 0) {
    out(`${symbol}: no open orders — nothing to cancel.`);
    return 0;
  }

  out(`${symbol}: canceling ${open.length} open order(s)...`);
  for (const o of open) {
    out(`  ${o.side.padEnd(4)} ${o.origQty} @ ${o.price}  ${o.clientOrderId} (${o.status})`);
  }

  // One call cancels every open order on the symbol — including any placed
  // manually outside the bot. That is intentional: this is a kill switch.
  const canceled = (await rest.signed("DELETE", "/api/v3/openOrders", { symbol })) as unknown[];
  const n = Array.isArray(canceled) ? canceled.length : open.length;
  out(`${symbol}: cancel-all issued — exchange confirmed ${n} order(s) canceled.`);
  const ownershipWarning =
    `WARNING: ${n} canceled order(s) had unknown order ownership because standalone flatten ` +
    "does not consult SQLite; cancel-all is intentional emergency-brake behavior.";
  out(ownershipWarning);
  out("Local DB was not touched; the next startup reconcile will absorb this.");

  // Alerting is strictly best-effort. Never await it: a wedged Telegram
  // request must not delay successful emergency cancellation or make the
  // command report failure after the exchange has already canceled orders.
  void deps
    .alert?.(`FLATTEN executed on ${symbol}: ${n} open order(s) canceled. ${ownershipWarning}`)
    .catch(() => {});
  return n;
}

/**
 * Amendment 2026-09-15: the paper container has no exchange orders of its own
 * to brake, and the only orders its key could reach are the LIVE bot's on the
 * same symbol. Flatten is cancel-all by design, so under the paper pin it
 * refuses before loading a key. The read-only key is the second guard.
 */
export function flattenRefusalUnderPaperPin(
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env["SISYPHUS_FORCE_SHADOW"] !== "true") return null;
  return (
    "flatten refused: SISYPHUS_FORCE_SHADOW is set, so this is the paper instance — it places no orders, " +
    "and cancel-all here could only reach the live bot's orders on the same symbol. Run flatten in the live container."
  );
}

async function main(): Promise<void> {
  const refusal = flattenRefusalUnderPaperPin();
  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 2;
    return;
  }
  const config = loadConfigFile();
  const creds = loadCredentials({ telegramEnabled: false }); // flatten needs only the API keys
  const rest = new BinanceRest({
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    useTestnet: config.useTestnet,
  });

  // Telegram is best-effort here: use it if the env has it, never require it.
  const alerts = new TelegramAlerts({
    enabled: config.telegramEnabled,
    botToken: process.env["TELEGRAM_BOT_TOKEN"]?.trim() || null,
    chatId: process.env["TELEGRAM_CHAT_ID"]?.trim() || null,
  });

  const logger = new FileLogger();
  const out = (line: string): void => {
    console.log(line);
    logger.line("flatten", line);
  };
  out(`GridBot flatten — ${config.useTestnet ? "TESTNET" : "LIVE"} ${config.symbol}`);
  if (config.shadowMode) out("note: shadowMode is on; any real orders on the exchange are canceled anyway.");
  await runFlatten({
    rest,
    symbol: config.symbol,
    out,
    alert: (text) => alerts.send(text),
  });
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`flatten FAILED: ${(e as Error).message}`);
    console.error("Open orders may still be resting — check the exchange UI directly.");
    new FileLogger().line("fatal", `flatten FAILED: ${(e as Error).message}`);
    process.exit(1);
  });
}
