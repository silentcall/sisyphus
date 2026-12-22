import { test } from "node:test";
import assert from "node:assert/strict";

import { suggestBounds, renderEnv, runSetup, type SetupIO } from "./setup.js";
import { buildConfig } from "./config.js";

test("suggestBounds: tidy ±5% range that passes the bot's own validation", () => {
  const { lower, upper } = suggestBounds(64265);
  assert.equal(lower, 61000);
  assert.equal(upper, 67500);
  // The suggestion must be a startable config out of the box.
  const cfg = buildConfig({ lowerBound: lower, upperBound: upper });
  assert.equal(cfg.lowerBound, 61000);
});

test("suggestBounds scales with price magnitude", () => {
  const btc = suggestBounds(100000);
  assert.equal((btc.upper - btc.lower) % 500, 0, "BTC-scale prices round to 500s");
  const small = suggestBounds(2.51);
  assert.ok(small.lower < 2.51 && small.upper > 2.51);
  assert.ok(
    Math.abs(small.lower / 0.05 - Math.round(small.lower / 0.05)) < 1e-9,
    "small prices round to 0.05s",
  );
  assert.throws(() => suggestBounds(0));
  assert.throws(() => suggestBounds(NaN));
});

test("renderEnv writes exactly the four expected variables", () => {
  const env = renderEnv({
    apiKey: "KEY123",
    apiSecret: "SEC456",
    telegramBotToken: "12:tok",
    telegramChatId: "777",
  });
  assert.ok(env.split("\n")[0]!.startsWith("#"), "leads with the never-commit warning");
  assert.ok(env.includes("BINANCE_API_KEY=KEY123"));
  assert.ok(env.includes("BINANCE_API_SECRET=SEC456"));
  assert.ok(env.includes("TELEGRAM_BOT_TOKEN=12:tok"));
  assert.ok(env.includes("TELEGRAM_CHAT_ID=777"));
  assert.ok(env.endsWith("\n"), "trailing newline for --env-file parsing");
});

test("renderEnv: absent telegram values become empty, not 'null'", () => {
  const env = renderEnv({ apiKey: "k", apiSecret: "s" });
  assert.ok(env.includes("TELEGRAM_BOT_TOKEN=\n"));
  assert.ok(!env.includes("null") && !env.includes("undefined"));
});

// ---------------------------------------------------------------------------
// Full wizard flow with scripted I/O
// ---------------------------------------------------------------------------

interface ScriptedIO extends SetupIO {
  output: string[];
  written: Map<string, { content: string; mode?: number }>;
}

/** Answers are matched by prompt substring; unmatched prompts take the default. */
function scriptedIO(opts: {
  answers?: Record<string, string>;
  secrets?: string[];
  mid?: number | null;
  existingFiles?: string[];
  /** Existing file contents; keys also count as existing files. */
  files?: Record<string, string>;
}): ScriptedIO {
  const secrets = [...(opts.secrets ?? [])];
  const written = new Map<string, { content: string; mode?: number }>();
  const output: string[] = [];
  return {
    output,
    written,
    ask: async (question, def) => {
      for (const [needle, answer] of Object.entries(opts.answers ?? {})) {
        // "" means the user pressed Enter: the default applies, like realAsk.
        if (question.includes(needle)) return answer === "" ? (def ?? "") : answer;
      }
      return def ?? "";
    },
    askSecret: async () => secrets.shift() ?? "",
    out: (line) => output.push(line),
    fetchMid: async () => {
      if (opts.mid === null || opts.mid === undefined) throw new Error("no price feed");
      return opts.mid;
    },
    fileExists: (p) => (opts.existingFiles ?? []).includes(p) || p in (opts.files ?? {}),
    readFile: (p) => {
      const content = (opts.files ?? {})[p];
      if (content === undefined) throw new Error(`no scripted content for ${p}`);
      return content;
    },
    writeFile: (path, content, mode) => {
      written.set(path, { content, mode });
    },
  };
}

test("wizard happy path: defaults + suggested bounds -> valid config and 0600 .env", async () => {
  const io = scriptedIO({
    answers: { "Shadow mode": "y" },
    secrets: ["my-key", "my-secret"],
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");

  const config = JSON.parse(io.written.get("gridbot.config.json")!.content) as Record<string, unknown>;
  assert.equal(config["useTestnet"], true);
  assert.equal(config["shadowMode"], true);
  assert.equal(config["lowerBound"], 61000);
  assert.equal(config["upperBound"], 67500);
  assert.equal(config["telegramEnabled"], false);
  assert.doesNotThrow(() => buildConfig(config), "written config must start the bot");

  const env = io.written.get(".env")!;
  assert.equal(env.mode, 0o600);
  assert.ok(env.content.includes("BINANCE_API_KEY=my-key"));
  assert.ok(!io.output.join("\n").includes("my-secret"), "secrets never appear in wizard output");
});

test("wizard refuses live trading without the typed confirmation", async () => {
  const io = scriptedIO({
    answers: { "Use the Binance Spot TESTNET": "n", 'Type "LIVE"': "yes please" },
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "aborted");
  assert.equal(io.written.size, 0, "nothing written on abort");
});

test("wizard accepts live trading only with the exact confirmation", async () => {
  const io = scriptedIO({
    answers: { "Use the Binance Spot TESTNET": "n", 'Type "LIVE"': "LIVE", "Telegram chat id": "42" },
    secrets: ["123:telegram-token", "k", "s"], // the Telegram token is asked first
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  const config = JSON.parse(io.written.get("gridbot.config.json")!.content) as Record<string, unknown>;
  assert.equal(config["useTestnet"], false);
  assert.equal(config["telegramEnabled"], true, "live defaults Telegram on");
});

test("wizard: live does not ask about Telegram, it is required", async () => {
  const asked: string[] = [];
  const io = scriptedIO({
    answers: { "Use the Binance Spot TESTNET": "n", 'Type "LIVE"': "LIVE", "Telegram chat id": "42" },
    secrets: ["123:telegram-token", "k", "s"],
    mid: 64265,
  });
  const ask = io.ask.bind(io);
  io.ask = async (q: string, d?: string) => {
    asked.push(q);
    return ask(q, d);
  };
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.ok(
    !asked.some((q) => q.includes("Enable Telegram alerts")),
    "no question that offers a refused answer",
  );
  assert.equal(
    (JSON.parse(io.written.get("gridbot.config.json")!.content) as Record<string, unknown>)[
      "telegramEnabled"
    ],
    true,
  );
});

test("wizard refuses a config the bot would refuse, writing nothing", async () => {
  const io = scriptedIO({
    answers: { "Grid lower bound": "64000", "Grid upper bound": "64500" }, // spacing violation
    secrets: ["k", "s"],
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "refused");
  assert.ok(result.status === "refused" && result.errors.some((e) => e.includes("fee-aware spacing")));
  assert.equal(io.written.size, 0);
});

test("wizard keeps an existing .env untouched when asked to", async () => {
  const io = scriptedIO({
    answers: { ".env already exists": "y" },
    mid: 64265,
    existingFiles: [".env"],
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.equal(result.status === "written" && result.envWritten, false);
  assert.ok(io.written.has("gridbot.config.json"));
  assert.ok(!io.written.has(".env"));
});

test("wizard aborts on empty credentials instead of writing a broken .env", async () => {
  const io = scriptedIO({ secrets: ["", ""], mid: 64265 });
  const result = await runSetup(io);
  assert.equal(result.status, "aborted");
  assert.equal(io.written.size, 0);
});

test("a base-only symbol like 'btc' is caught AT ITS PROMPT and the USDT pair suggested", async () => {
  const io = scriptedIO({
    // First answer is "btc"; the re-ask ("full pair" prompt) takes its default,
    // which must now be the suggested BTCUSDT.
    answers: { "Symbol (full pair)": "", Symbol: "btc" },
    secrets: ["k", "s"],
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.ok(
    io.output.some((l) => l.includes('"BTC" is only a base asset')),
    io.output.join("|"),
  );
  const config = JSON.parse(io.written.get("gridbot.config.json")!.content) as Record<string, unknown>;
  assert.equal(config["symbol"], "BTCUSDT");
});

test("a hopeless symbol aborts after 5 attempts instead of looping or refusing at the end", async () => {
  const io = scriptedIO({
    answers: { "Symbol (full pair)": "b!", Symbol: "b!" },
    mid: 64265,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "aborted");
  assert.equal(io.written.size, 0);
});

test("rewrite preserves hand-added keys the wizard does not ask about", async () => {
  const io = scriptedIO({
    answers: { ".env already exists": "y" },
    mid: 64265,
    existingFiles: [".env"],
    files: {
      "gridbot.config.json": JSON.stringify({
        symbol: "LINKUSDT",
        lowerBound: 8.131,
        upperBound: 8.845,
        pauseBuysOnRangeExit: true,
        autopilotEnabled: true,
        staleDataHaltSec: 30,
      }),
    },
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  const config = JSON.parse(io.written.get("gridbot.config.json")!.content) as Record<string, unknown>;
  assert.equal(config["symbol"], "BTCUSDT", "asked values win over the old file");
  assert.equal(config["autopilotEnabled"], true, "unasked keys survive the rewrite");
  assert.equal(config["pauseBuysOnRangeExit"], true);
  assert.equal(config["staleDataHaltSec"], 30);
  assert.ok(
    io.output.some((l) => l.includes("kept existing keys")),
    io.output.join("|"),
  );
  assert.doesNotThrow(() => buildConfig(config), "merged config must start the bot");
});

test("changing the symbol with bot state present warns and aborts unless confirmed", async () => {
  const files = { "gridbot.config.json": JSON.stringify({ symbol: "LINKUSDT" }) };
  const declined = scriptedIO({
    mid: 64265,
    files,
    existingFiles: ["gridbot.db"],
  });
  const r1 = await runSetup(declined);
  assert.equal(r1.status, "aborted", "default answer must refuse the config-only pair switch");
  assert.ok(
    declined.output.some((l) => l.includes("npm run rotate -- --to BTCUSDT")),
    declined.output.join("|"),
  );
  assert.equal(declined.written.size, 0);

  const confirmed = scriptedIO({
    answers: { "Write BTCUSDT anyway": "y" },
    secrets: ["k", "s"],
    mid: 64265,
    files,
    existingFiles: ["gridbot.db"],
  });
  const r2 = await runSetup(confirmed);
  assert.equal(r2.status, "written");
});

test("same symbol with bot state present does not warn", async () => {
  const io = scriptedIO({
    answers: { Symbol: "LINKUSDT", "Grid lower bound": "61000", "Grid upper bound": "67500" },
    secrets: ["k", "s"],
    mid: 64265,
    files: { "gridbot.config.json": JSON.stringify({ symbol: "LINKUSDT" }) },
    existingFiles: ["gridbot.db"],
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.ok(!io.output.some((l) => l.includes("WARNING")), io.output.join("|"));
});

test("a corrupt existing config file is warned about, not fatal", async () => {
  const io = scriptedIO({
    secrets: ["k", "s"],
    mid: 64265,
    files: { "gridbot.config.json": "{not json" },
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.ok(
    io.output.some((l) => l.includes("not valid JSON")),
    io.output.join("|"),
  );
});

test("price feed failure falls back to manual bounds", async () => {
  const io = scriptedIO({
    answers: { "Grid lower bound": "61000", "Grid upper bound": "67500" },
    secrets: ["k", "s"],
    mid: null,
  });
  const result = await runSetup(io);
  assert.equal(result.status, "written");
  assert.ok(io.output.some((l) => l.includes("could not fetch")));
});
