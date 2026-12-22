// Interactive setup wizard: `npm run setup`. Walks through every config value,
// fetches the current price to suggest grid bounds, validates with the SAME
// rules the bot enforces at startup (buildConfig), and writes
// gridbot.config.json + .env. Zero new dependencies (node:readline).
//
// Security: secrets are read with masked input, never echoed, never logged,
// and .env is written with 0600 permissions. Existing .env values are never
// read or displayed — only kept or replaced.
//
// The flow lives in runSetup(io) with all I/O injected, so tests drive the
// whole wizard without a terminal; main() wires real readline/fs/REST.

import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { buildConfig, configFingerprint, ConfigError, writeFileAtomic } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { modeLabel } from "./state.js";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Suggest a grid range around the current price (±pct), rounded to a tidy step. */
export function suggestBounds(price: number, pct = 0.05): { lower: number; upper: number } {
  if (!(price > 0) || !Number.isFinite(price)) throw new Error(`cannot suggest bounds for price ${price}`);
  const step = 5 * 10 ** (Math.floor(Math.log10(price)) - 2); // e.g. 64265 -> 500, 2.51 -> 0.05
  const lower = Math.floor((price * (1 - pct)) / step) * step;
  const upper = Math.ceil((price * (1 + pct)) / step) * step;
  return { lower: Number(lower.toPrecision(12)), upper: Number(upper.toPrecision(12)) };
}

export interface EnvValues {
  apiKey: string;
  apiSecret: string;
  telegramBotToken?: string | null;
  telegramChatId?: string | null;
}

/** Render the .env file content. Callers must never log the result. */
export function renderEnv(v: EnvValues): string {
  return [
    "# GridBot credentials — written by `npm run setup`. NEVER commit this file.",
    `BINANCE_API_KEY=${v.apiKey}`,
    `BINANCE_API_SECRET=${v.apiSecret}`,
    `TELEGRAM_BOT_TOKEN=${v.telegramBotToken ?? ""}`,
    `TELEGRAM_CHAT_ID=${v.telegramChatId ?? ""}`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The wizard flow (I/O injected, fully testable)
// ---------------------------------------------------------------------------

export interface SetupIO {
  ask(question: string, def?: string): Promise<string>;
  /** Masked input; the answer must never be written anywhere visible. */
  askSecret(question: string): Promise<string>;
  out(line: string): void;
  /** Current mid price for the symbol; throw when unavailable. */
  fetchMid(symbol: string, useTestnet: boolean): Promise<number>;
  fileExists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, content: string, mode?: number): void;
}

export type SetupResult =
  | { status: "written"; fingerprint: string; envWritten: boolean }
  | { status: "aborted"; reason: string }
  | { status: "refused"; errors: readonly string[] };

async function askBool(io: SetupIO, question: string, def: boolean): Promise<boolean> {
  const a = (await io.ask(`${question} (y/n)`, def ? "y" : "n")).toLowerCase();
  return a === "y" || a === "yes" || a === "true";
}

/** Same rule buildConfig enforces — checked HERE so a bad symbol is caught at
 *  its own prompt, not at the end of the wizard after everything else is typed. */
const SYMBOL_RE = /^[A-Z0-9]{5,20}$/;

/** Ask for the trading pair until it passes the bot's symbol rule. A base-only
 *  answer like "btc" suggests the USDT pair as the next default. */
async function askSymbol(io: SetupIO): Promise<string | null> {
  let def = "BTCUSDT";
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = (await io.ask(attempt === 0 ? "Symbol" : "Symbol (full pair)", def)).toUpperCase();
    if (SYMBOL_RE.test(raw)) return raw;
    if (/^[A-Z0-9]{2,4}$/.test(raw)) {
      def = `${raw}USDT`;
      io.out(`  "${raw}" is only a base asset — a full pair looks like ${def} (Enter accepts it)`);
    } else {
      io.out(`  "${raw}" is not a valid pair — expected an uppercase pair like BTCUSDT`);
    }
  }
  return null;
}

async function askNum(io: SetupIO, question: string, def: number): Promise<number> {
  const a = await io.ask(question, String(def));
  const n = Number(a);
  if (!Number.isFinite(n)) {
    io.out(`  "${a}" is not a number — using ${def}`);
    return def;
  }
  return n;
}

export async function runSetup(io: SetupIO): Promise<SetupResult> {
  io.out("GridBot setup — answers in [brackets] are defaults, Enter accepts them.\n");

  // --- environment / mode ---
  const useTestnet = await askBool(
    io,
    "Use the Binance Spot TESTNET (strongly recommended until validation passes)",
    true,
  );
  if (!useTestnet) {
    io.out("\n  LIVE trading uses real money. The spec's validation gates (BUILD_SPEC.md");
    io.out("  Section 9) require testnet + shadow phases to pass FIRST.");
    const confirm = await io.ask('  Type "LIVE" to confirm live trading, anything else aborts');
    if (confirm !== "LIVE") {
      io.out("aborted — staying safe.");
      return { status: "aborted", reason: "live trading not confirmed" };
    }
  }
  const shadowMode = await askBool(
    io,
    "Shadow mode (full engine on live data, but NO orders are placed)",
    false,
  );

  // Existing config: its unasked keys are preserved on rewrite, and its symbol
  // guards against the config-only "pair switch" that startup would refuse.
  let existing: Record<string, unknown> = {};
  if (io.fileExists("gridbot.config.json")) {
    try {
      existing = JSON.parse(io.readFile("gridbot.config.json")) as Record<string, unknown>;
    } catch {
      io.out("\nwarning: existing gridbot.config.json is not valid JSON — writing a fresh file");
    }
  }

  // --- market ---
  const symbol = await askSymbol(io);
  if (symbol === null) {
    io.out("no valid symbol after 5 attempts — nothing was written.");
    return { status: "aborted", reason: "invalid symbol" };
  }

  const prevSymbol = typeof existing["symbol"] === "string" ? existing["symbol"] : null;
  if (prevSymbol !== null && prevSymbol !== symbol && io.fileExists("gridbot.db")) {
    io.out(`\nWARNING: the bot has state for ${prevSymbol} (gridbot.db). Changing the config`);
    io.out("symbol does NOT move exchange orders or inventory — startup will refuse to trade");
    io.out(`until the old pair is cleanly closed. The supported path is: npm run rotate -- --to ${symbol}`);
    if (!(await askBool(io, `Write ${symbol} anyway`, false))) {
      io.out("aborted — use npm run rotate to switch pairs.");
      return { status: "aborted", reason: "symbol change declined" };
    }
  }

  let suggested: { lower: number; upper: number } | null = null;
  try {
    const mid = await io.fetchMid(symbol, useTestnet);
    suggested = suggestBounds(mid);
    io.out(
      `\ncurrent ${symbol} price: ${mid.toFixed(2)} — suggested range ±5%: [${suggested.lower}, ${suggested.upper}]`,
    );
  } catch {
    io.out("\n(could not fetch the current price — enter bounds manually)");
  }
  const lowerBound = await askNum(io, "Grid lower bound", suggested?.lower ?? 0);
  const upperBound = await askNum(io, "Grid upper bound", suggested?.upper ?? 0);

  // --- sizing ---
  const numGrids = await askNum(io, "Number of grid intervals", 10);
  const quotePerOrder = await askNum(io, "Quote (USDT) per order", 10);
  const defaultCap = Math.ceil(numGrids * quotePerOrder * 1.2);
  const totalQuoteCapital = await askNum(io, "Total capital cap (USDT)", defaultCap);
  io.out("\nFees: 0.001 = standard 0.10%/side. The BNB discount (0.00075) is NOT recommended");
  io.out("yet — BNB-denominated fees are not converted into PnL (known limitation).");
  const feePctPerSide = await askNum(io, "Fee per side (fraction)", 0.001);

  // --- telegram ---
  // On live it is mandatory (config.ts): a halt reaches the operator through
  // Telegram and nothing else. Asking would only offer an answer the bot refuses.
  const telegramRequired = !useTestnet && !shadowMode;
  if (telegramRequired)
    io.out("\nTelegram alerts are required on live trading (halts reach you only there).");
  const telegramEnabled =
    telegramRequired || (await askBool(io, "\nEnable Telegram alerts (halts, gate changes)", false));
  let telegramBotToken: string | null = null;
  let telegramChatId: string | null = null;
  if (telegramEnabled) {
    telegramBotToken = await io.askSecret("Telegram bot token (from @BotFather, input hidden): ");
    telegramChatId = await io.ask("Telegram chat id");
  }

  // --- validate with the bot's own startup rules ---
  // Keys the wizard doesn't ask about (autopilotEnabled, pauseBuysOnRangeExit,
  // staleDataHaltSec, ...) are carried over from the existing file, never
  // silently dropped by a rewrite.
  const asked = {
    useTestnet,
    shadowMode,
    symbol,
    lowerBound,
    upperBound,
    numGrids,
    quotePerOrder,
    totalQuoteCapital,
    feePctPerSide,
    telegramEnabled,
  };
  const carried = Object.keys(existing).filter((k) => !(k in asked));
  const rawConfig: Record<string, unknown> = { ...existing, ...asked };
  let fingerprint: string;
  try {
    fingerprint = configFingerprint(buildConfig(rawConfig));
  } catch (e) {
    if (e instanceof ConfigError) {
      io.out(`\nThis configuration would be REFUSED at startup:\n${e.message}`);
      io.out("\nNothing was written. Adjust the values and run `npm run setup` again.");
      return { status: "refused", errors: e.errors };
    }
    throw e;
  }

  // --- credentials ---
  let writeEnv = true;
  if (io.fileExists(".env")) {
    writeEnv = !(await askBool(io, "\n.env already exists — keep the existing credentials", true));
  }
  let env: EnvValues | null = null;
  if (writeEnv) {
    io.out(
      shadowMode
        ? "\nShadow mode places no orders — dummy values are fine here."
        : `\n${useTestnet ? "Testnet keys: https://testnet.binance.vision" : "LIVE keys: spot-only, withdrawals DISABLED, IP-whitelisted (see README)"}`,
    );
    const apiKey = await io.askSecret("Binance API key (input hidden): ");
    const apiSecret = await io.askSecret("Binance API secret (input hidden): ");
    if (!apiKey || !apiSecret) {
      io.out("empty credentials — nothing was written. Run `npm run setup` again.");
      return { status: "aborted", reason: "empty credentials" };
    }
    env = { apiKey, apiSecret, telegramBotToken, telegramChatId };
  } else if (telegramEnabled && telegramBotToken) {
    io.out("note: keeping existing .env — your new Telegram values were NOT saved to it.");
  }

  // --- write files ---
  io.writeFile("gridbot.config.json", JSON.stringify(rawConfig, null, 2) + "\n");
  if (env) io.writeFile(".env", renderEnv(env), 0o600);

  const mode = modeLabel({ useTestnet, shadowMode });
  io.out(
    `\nwritten: gridbot.config.json (fingerprint ${fingerprint})${env ? " and .env (0600, secrets hidden)" : ""}`,
  );
  if (carried.length > 0) io.out(`kept existing keys the wizard doesn't ask about: ${carried.join(", ")}`);
  io.out(
    `mode ${mode} · ${symbol} · range [${lowerBound}, ${upperBound}] · ${numGrids} grids x ${quotePerOrder} USDT · cap ${totalQuoteCapital}`,
  );
  io.out("\nstart the bot with: npm start");
  return { status: "written", fingerprint, envWritten: env !== null };
}

// ---------------------------------------------------------------------------
// Real I/O wiring
// ---------------------------------------------------------------------------

/** One readline interface PER QUESTION, closed before the next opens: a second
 *  interface on the same stdin echoes every keystroke itself, which used to
 *  print secrets in clear right next to the mask during askSecret. */
function realAsk(question: string, def?: string): Promise<string> {
  const suffix = def !== undefined && def !== "" ? ` [${def}]` : "";
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      const a = answer.trim();
      resolve(a === "" && def !== undefined ? def : a);
    });
  });
}

/** Masked input: echoes * per keystroke, never the secret itself. */
function realAskSecret(query: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const internals = rl as unknown as { _writeToOutput?: (s: string) => void };
    let printedPrompt = false;
    internals._writeToOutput = (s: string) => {
      if (!printedPrompt && s.includes(query)) {
        printedPrompt = true;
        process.stdout.write(query);
        return;
      }
      process.stdout.write(s.includes("\n") ? "\n" : "*");
    };
    rl.question(query, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error("setup needs an interactive terminal — run it directly, not piped.");
    process.exit(1);
  }
  const io: SetupIO = {
    ask: realAsk,
    askSecret: realAskSecret,
    out: (line) => console.log(line),
    fetchMid: async (symbol, useTestnet) => {
      const rest = new BinanceRest({ apiKey: "", apiSecret: "", useTestnet });
      const book = (await rest.publicGet("/api/v3/ticker/bookTicker", { symbol })) as {
        bidPrice: string;
        askPrice: string;
      };
      return (Number(book.bidPrice) + Number(book.askPrice)) / 2;
    },
    fileExists: existsSync,
    readFile: (path) => readFileSync(path, "utf8"),
    writeFile: (path, content, mode) => writeFileAtomic(path, content, mode),
  };
  const result = await runSetup(io);
  process.exit(result.status === "written" ? 0 : 1);
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`setup failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
