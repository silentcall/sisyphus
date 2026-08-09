// Chaos-drill harness (BUILD_SPEC.md Section 17.1, step 24): scripted deliberate
// kill/restart drills against the running TESTNET bot. Each drill SIGKILLs the
// real process inside one of four windows, restarts it, and asserts that the
// startup reconcile passes — turning Phase 1's "≥10 deliberate kill/restart
// cycles reconcile cleanly" into a repeatable procedure. Results append to the
// events table (kind "chaos") as auditable evidence.
//
// The four windows:
//   mid-order     — SIGKILL right after the engine reports an order placement
//   mid-reconcile — SIGKILL during startup, in the reconcile step's window
//   mid-rotation  — drive a re-range via the 11.7 machine, SIGKILL after
//                   FLATTENED (the cancel/reconcile half every rotation shares)
//   mid-rerange   — same drive, SIGKILL in the reconfigure/finalize window
// The rotation windows use --rerange so the drill never leaves the incumbent
// symbol; the state machine exercised is the same one full rotations run.
// Disposal is pre-authorized (--dispose): flatten strands inventory by design,
// and a drill that pauses on the human-authorization stop proves nothing.
//
// usage: npm run chaos-drill -- [--window <name>|all] [--count N]
// Refuses to run unless useTestnet is true, shadowMode is false, no rotation
// is pending, no bot heartbeat is fresh, and the exchange is carrying no open
// orders this drill's database does not recognise (another bot on the same
// API key — see foreignOrderRefusal).

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { loadConfigFile, loadCredentials, type GridBotConfig } from "./config.js";
import { BinanceRest } from "./binanceRest.js";
import { GridStore } from "./state.js";
import { FileLogger } from "./logger.js";

export type KillWindow = "mid-order" | "mid-reconcile" | "mid-rotation" | "mid-rerange";
export const ALL_WINDOWS: readonly KillWindow[] = [
  "mid-order",
  "mid-reconcile",
  "mid-rotation",
  "mid-rerange",
];

/** Stdout markers the drill keys off — each is a line the bot/rotate CLI
 *  already prints; the drill adds no instrumentation to production code. */
export const MARKERS = {
  /** Headless bot reached the running state (printed after engine.start). */
  botReady: /no TTY — running headless/,
  /** Startup sequence rejected — reconcile or validation failed. */
  botRefused: /REFUSING TO START/,
  /** Engine write-ahead -> REST -> ack window for a just-placed order. */
  orderPlaced: /\[gridbot\] order: .+ placed as /,
  /** Startup step 4 done — the reconcile REST exchange is what runs next. */
  preReconcile: /inside \[.+\] with margin/,
  /** Rotation machine persisted FLATTENED; reconcile of the old symbol is next. */
  rotateFlattened: /flattened .+ order\(s\) canceled/,
  /** Rotation machine persisted RECONFIGURED; finalize/clear is next. */
  rotateReconfigured: /config now points at /,
  /** Rotation/re-range machine ran to completion. */
  rotateComplete: /complete — start the bot with npm start/,
} as const;

/** null = safe to drill; otherwise the reason to refuse. */
export function drillRefusal(config: Pick<GridBotConfig, "useTestnet" | "shadowMode">): string | null {
  if (!config.useTestnet) return "chaos drills run ONLY against testnet — useTestnet is false";
  if (config.shadowMode)
    return "shadowMode places no real orders — there is nothing to reconcile; drill on testnet instead";
  return null;
}

/**
 * Refuse when the exchange is carrying orders this drill's database has never
 * seen — the signature of a SECOND bot trading the same symbol on the same API
 * key.
 *
 * Every other preflight check reads the local database, which cannot see
 * another instance at all. That gap bit for real on 2026-08-08: the drill ran
 * on the host against the same testnet key as the containerised canary, and
 * its `flatten` step cancelled the canary's live grid, then left its own
 * orders behind for the canary to adopt. The engine recovered cleanly — it
 * recognised a stale generation and re-armed — but the drill had reached into
 * another bot's position, and on a live key that is not a near-miss.
 *
 * Orders the drill placed itself ARE in its database, so a resumed or repeated
 * drill is never blocked by its own leftovers.
 */
export function foreignOrderRefusal(
  exchangeClientOrderIds: readonly string[],
  knownLocally: (clientOrderId: string) => boolean,
  symbol: string,
): string | null {
  const foreign = exchangeClientOrderIds.filter((id) => !knownLocally(id));
  if (foreign.length === 0) return null;
  return (
    `${foreign.length} open ${symbol} order(s) on the exchange are not in this drill's database ` +
    `(${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? ", …" : ""}) — another bot is using ` +
    `these API keys. The drill flattens and cancels, so it would reach into that bot's position. ` +
    `Stop it, or point the drill at a different key or symbol.`
  );
}

export interface DrillProc {
  onLine(cb: (line: string) => void): void;
  kill(signal: "SIGKILL" | "SIGTERM"): void;
  /** Resolves with the exit code (null = killed by signal). */
  exited: Promise<number | null>;
}

export interface DrillDeps {
  spawnBot(): DrillProc;
  spawnScan(): DrillProc;
  /** Spawns dist/rotate.js; the implementation answers the confirm prompt. */
  spawnRotate(args: readonly string[]): DrillProc;
  /** True while meta rotationState is set (read fresh from the db). */
  rotationPending(): boolean;
  /** ms since the last engine heartbeat (Infinity when none). */
  heartbeatAgeMs(): number;
  /** Appends one kind-"chaos" row to the events table. */
  addEvent(message: string): void;
  out(line: string): void;
  sleep(ms: number): Promise<void>;
  random(): number;
  /** How long to wait for the kill-window marker (gate may be red a while). */
  markerTimeoutMs: number;
  /** How long a restarted bot gets to reach the running state. */
  readyTimeoutMs: number;
}

export interface DrillResult {
  window: KillWindow;
  green: boolean;
  detail: string;
}

type WaitOutcome =
  { kind: "matched"; line: string } | { kind: "exited"; code: number | null } | { kind: "timeout" };

/** Resolves on the first line matching re, or process exit, or timeout. */
export function waitForLine(proc: DrillProc, re: RegExp, timeoutMs: number): Promise<WaitOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (o: WaitOutcome): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(o);
      }
    };
    const timer = setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
    timer.unref?.();
    proc.onLine((line) => {
      if (re.test(line)) settle({ kind: "matched", line });
    });
    void proc.exited.then((code) => settle({ kind: "exited", code }));
  });
}

/** Restart the bot after a kill and assert its own startup reconcile passes.
 *  Green = the headless-ready marker; the bot is then stopped gracefully. */
async function assertCleanRestart(
  deps: DrillDeps,
  window: KillWindow,
  killDetail: string,
): Promise<DrillResult> {
  const bot = deps.spawnBot();
  const refused: string[] = [];
  bot.onLine((line) => {
    if (MARKERS.botRefused.test(line)) refused.push(line);
  });
  const outcome = await waitForLine(bot, MARKERS.botReady, deps.readyTimeoutMs);
  if (outcome.kind === "matched") {
    bot.kill("SIGTERM");
    await bot.exited;
    return {
      window,
      green: true,
      detail: `${killDetail}; restart reconciled clean and reached running state`,
    };
  }
  bot.kill("SIGKILL");
  await bot.exited;
  const why =
    outcome.kind === "exited"
      ? `restart exited (code ${outcome.code})${refused.length > 0 ? `: ${refused[0]}` : ""}`
      : `restart did not reach running state within ${deps.readyTimeoutMs}ms`;
  return { window, green: false, detail: `${killDetail}; ${why}` };
}

/** SIGKILL the bot inside a startup/engine window, then assert a clean restart. */
async function botWindowDrill(deps: DrillDeps, window: KillWindow, marker: RegExp): Promise<DrillResult> {
  const bot = deps.spawnBot();
  const outcome = await waitForLine(bot, marker, deps.markerTimeoutMs);
  if (outcome.kind !== "matched") {
    bot.kill("SIGKILL");
    await bot.exited;
    const why =
      outcome.kind === "exited"
        ? `bot exited (code ${outcome.code}) before the window`
        : `window not reached within ${deps.markerTimeoutMs}ms (gate red?)`;
    return { window, green: false, detail: why };
  }
  await deps.sleep(deps.random() * 150); // vary the exact kill point inside the window
  bot.kill("SIGKILL");
  await bot.exited;
  return assertCleanRestart(deps, window, `SIGKILL at "${outcome.line.trim()}"`);
}

/** Drive a re-range through the real 11.7 machine and SIGKILL it at marker;
 *  resume with the CLI's crash-safe path, then assert a clean bot restart. */
async function rotateWindowDrill(deps: DrillDeps, window: KillWindow, marker: RegExp): Promise<DrillResult> {
  const scan = deps.spawnScan();
  const scanCode = await scan.exited;
  if (scanCode !== 0)
    return { window, green: false, detail: `scan failed (code ${scanCode}) — re-range has no fresh target` };

  // rotate refuses on a fresh heartbeat; the bot we stopped wrote one <90s ago.
  while (deps.heartbeatAgeMs() < 95_000) {
    deps.out(`waiting for the heartbeat to go stale (${Math.round(deps.heartbeatAgeMs() / 1000)}s old)...`);
    await deps.sleep(5_000);
  }

  const rotate = deps.spawnRotate(["--rerange", "--dispose"]);
  const outcome = await waitForLine(rotate, marker, deps.markerTimeoutMs);
  if (outcome.kind !== "matched") {
    rotate.kill("SIGKILL");
    await rotate.exited;
    const why =
      outcome.kind === "exited"
        ? `rotate exited (code ${outcome.code}) before the window`
        : `window not reached within ${deps.markerTimeoutMs}ms`;
    return { window, green: false, detail: why };
  }
  await deps.sleep(deps.random() * 100);
  rotate.kill("SIGKILL");
  await rotate.exited;
  const killDetail = `SIGKILL at "${outcome.line.trim()}"`;

  // Resume ONLY if state survived — a kill that landed after clearRotation
  // means the machine finished; rerunning would plan a brand-new rotation.
  if (deps.rotationPending()) {
    const resume = deps.spawnRotate([]);
    const done = await waitForLine(resume, MARKERS.rotateComplete, deps.markerTimeoutMs);
    if (done.kind === "timeout") resume.kill("SIGKILL");
    const code = await resume.exited;
    if (done.kind !== "matched" || code !== 0) {
      if (done.kind !== "timeout") resume.kill("SIGKILL");
      return { window, green: false, detail: `${killDetail}; resume did not complete (code ${code})` };
    }
    return assertCleanRestart(deps, window, `${killDetail}; resumed to completion`);
  }
  return assertCleanRestart(deps, window, `${killDetail}; machine had already completed`);
}

export async function runDrill(window: KillWindow, deps: DrillDeps): Promise<DrillResult> {
  switch (window) {
    case "mid-order":
      return botWindowDrill(deps, window, MARKERS.orderPlaced);
    case "mid-reconcile":
      return botWindowDrill(deps, window, MARKERS.preReconcile);
    case "mid-rotation":
      return rotateWindowDrill(deps, window, MARKERS.rotateFlattened);
    case "mid-rerange":
      return rotateWindowDrill(deps, window, MARKERS.rotateReconfigured);
  }
}

/** Run the window list `count` times; every result becomes an events row. */
export async function runDrillSeries(
  windows: readonly KillWindow[],
  count: number,
  deps: DrillDeps,
): Promise<DrillResult[]> {
  const results: DrillResult[] = [];
  const total = windows.length * count;
  for (let pass = 0; pass < count; pass++) {
    for (const window of windows) {
      const n = results.length + 1;
      deps.out(`drill ${n}/${total}: ${window}`);
      const r = await runDrill(window, deps);
      results.push(r);
      const verdict = r.green ? "GREEN" : "RED";
      deps.addEvent(`[drill ${n}/${total}] ${window} ${verdict}: ${r.detail}`);
      deps.out(`  ${verdict}: ${r.detail}`);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

function realProc(cmd: string, args: string[], stdinLine?: string): DrillProc {
  const child = spawn(cmd, args, { stdio: [stdinLine !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
  if (stdinLine !== undefined) child.stdin?.end(`${stdinLine}\n`);
  const cbs: ((line: string) => void)[] = [];
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", (line) => {
      for (const cb of cbs) cb(line);
    });
  }
  return {
    onLine: (cb) => cbs.push(cb),
    kill: (signal) => void child.kill(signal),
    exited: new Promise((resolve) => child.on("exit", (code) => resolve(code))),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const windowIdx = args.indexOf("--window");
  const windowArg = windowIdx >= 0 ? args[windowIdx + 1] : "all";
  const countIdx = args.indexOf("--count");
  const count = countIdx >= 0 ? Number(args[countIdx + 1]) : 1;
  if (!Number.isInteger(count) || count < 1) throw new Error("--count must be a positive integer");
  const windows: readonly KillWindow[] =
    windowArg === "all" || windowArg === undefined ? ALL_WINDOWS : [windowArg as KillWindow];
  if (!windows.every((w) => ALL_WINDOWS.includes(w))) {
    throw new Error(`unknown --window ${windowArg} (valid: ${ALL_WINDOWS.join(", ")}, all)`);
  }

  const config = loadConfigFile();
  const refusal = drillRefusal(config);
  if (refusal) throw new Error(refusal);

  const store = new GridStore("gridbot.db");
  const logger = new FileLogger();
  const out = (line: string): void => {
    console.log(`[chaos] ${line}`);
    logger.line("chaos", line);
  };
  const heartbeatAgeMs = (): number => {
    const ts = store.getMeta("heartbeatTs");
    return ts === undefined ? Infinity : Date.now() - Number(ts);
  };
  if (heartbeatAgeMs() < 95_000) {
    throw new Error("a bot heartbeat is fresh — quit the running bot first; the drill spawns its own");
  }
  if (store.getMeta("rotationState")) {
    throw new Error("a rotation is in progress — finish it with npm run rotate before drilling");
  }

  // The only check that can see a second bot on the same API key: ask the
  // exchange what is actually resting, and refuse anything this database does
  // not recognise.
  const credentials = loadCredentials(config);
  const rest = new BinanceRest({
    apiKey: credentials.apiKey,
    apiSecret: credentials.apiSecret,
    useTestnet: config.useTestnet,
  });
  const open = (await rest.signed("GET", "/api/v3/openOrders", {
    symbol: config.symbol,
  })) as { clientOrderId?: string }[];
  const foreign = foreignOrderRefusal(
    open.map((o) => o.clientOrderId ?? "").filter((id) => id !== ""),
    (id) => store.getOrder(id) !== undefined,
    config.symbol,
  );
  if (foreign) throw new Error(foreign);

  const deps: DrillDeps = {
    spawnBot: () => realProc(process.execPath, ["--env-file-if-exists=.env", "dist/index.js"]),
    spawnScan: () => realProc(process.execPath, ["--env-file-if-exists=.env", "dist/scan.js"]),
    // The confirm prompt wants the target symbol; a re-range keeps the incumbent.
    spawnRotate: (a) =>
      realProc(
        process.execPath,
        ["--env-file-if-exists=.env", "dist/rotate.js", ...a],
        loadConfigFile().symbol,
      ),
    rotationPending: () => Boolean(store.getMeta("rotationState")),
    heartbeatAgeMs,
    addEvent: (m) => store.addEvent("chaos", m),
    out,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: Math.random,
    markerTimeoutMs: 5 * 60_000,
    readyTimeoutMs: 90_000,
  };

  try {
    const results = await runDrillSeries(windows, count, deps);
    const green = results.filter((r) => r.green).length;
    out(`done: ${green}/${results.length} green`);
    for (const r of results) out(`  ${r.green ? "GREEN" : "RED  "} ${r.window} — ${r.detail}`);
    if (green < results.length) process.exitCode = 1;
  } finally {
    store.close();
  }
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`[chaos] drill FAILED: ${(e as Error).message}`);
    new FileLogger().line("fatal", `chaos drill FAILED: ${(e as Error).message}`);
    process.exit(1);
  });
}
