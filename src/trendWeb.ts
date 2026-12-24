// The control page for the trend trader (BUILD_SPEC.md Amendment 2026-12-24c). One service that
// stays up: it runs the hourly check and the daily message, and serves the page that starts,
// pauses and sells. It uses the same commands, lock and record as `npm run trend`.
//
// Private by design: it listens on the server only, and Tailscale Serve is the way in.

import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { writeFileAtomic } from "./config.js";
import { BinanceHaltError, type BinanceRest } from "./binanceRest.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import {
  advise,
  AVERAGE_DAYS,
  DAYS_NEEDED,
  gridSettings,
  gridSignal,
  runGridSignal,
  type GridSignal,
} from "./gridSignal.js";
import { parseKlines, resolveTrustedProxyPeer, resolveWebControlBindAddress } from "./index.js";
import type { Candle } from "./regime.js";
import { GridStore } from "./state.js";
import {
  applyCommand,
  checkPosition,
  formatResult,
  loadTracks,
  SYMBOL,
  TRACKS_FILE,
  type Tracks,
} from "./tracks.js";
import { connect, runCommand, type Command, type TrendDeps } from "./trend.js";
import { formatTrend, loadTrend, type TrendState } from "./trendState.js";
import { hasCsrfHeader, synchronizeControlToken, validateControlToken, WebAuth } from "./webAuth.js";
import {
  createGuardedServer,
  errorResponse,
  guard,
  json,
  parseJsonBody,
  readBody,
  type GuardDeps,
  type WebResponse,
  clientIp,
} from "./webServer.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CHART_DAYS = 90;
const PORT = 8790;
/** The hourly check runs at this minute, well after the daily candle has closed. */
const CHECK_AT_MS = 7 * MINUTE_MS;
/** After a failure, BTC may be unprotected or unsold: do not wait for the next hour. */
const RETRY_MS = 5 * MINUTE_MS;
const MARKET_MAX_AGE_MS = 30_000;
const DAILY_META = "dailyMessageSent";
const DAILY_FAILED_META = "dailyFailuresSent";

export const nextCheck = (now: number): number => {
  const at = Math.floor(now / HOUR_MS) * HOUR_MS + CHECK_AT_MS;
  return at > now ? at : at + HOUR_MS;
};

export interface Headline {
  title: string;
  detail: string;
  tone: "ok" | "quiet" | "warn" | "alarm";
}

/** The one line the page opens with: the most urgent thing that is true. */
export function headline(
  trader: TrendState | null | Error,
  signal: GridSignal | null,
  problem: string | null,
  now: number,
  selling = false,
): Headline {
  if (trader instanceof Error)
    return { title: "Check Binance yourself", detail: trader.message, tone: "alarm" };
  if (selling)
    return { title: "Selling", detail: "Leave it to finish. The result appears here.", tone: "warn" };
  const holding = trader !== null && trader.stopAt !== null;
  if (holding && trader.stop === null) {
    return {
      title: "Your BTC has no stop-loss",
      detail: "The next check tries to set it. Look on Binance if this stays here.",
      tone: "alarm",
    };
  }
  if (problem !== null) return { title: "The last check failed", detail: problem, tone: "alarm" };
  if (trader === null) {
    return { title: "Not started", detail: "Give it an amount of USDT to trade.", tone: "quiet" };
  }
  if (trader.stopped !== null) {
    return holding
      ? {
          title: "Stopped, but still holding BTC",
          detail: "The next check tries again to sell it.",
          tone: "alarm",
        }
      : {
          title: "Stopped",
          detail: `It buys nothing until you start it again. Reason: ${trader.stopped}.`,
          tone: "warn",
        };
  }
  if (holding) {
    return {
      title: "Holding BTC",
      detail: `It sells when a day closes below the ${AVERAGE_DAYS}-day average, or at the stop-loss.`,
      tone: "ok",
    };
  }
  if (trader.paused) {
    return {
      title: "New buys are paused",
      detail: "It holds no BTC and buys nothing until you resume.",
      tone: "warn",
    };
  }
  if (trader.waitUntil > now) {
    return {
      title: "Waiting after a stop-loss",
      detail: "It buys nothing for 7 days after a stop-loss.",
      tone: "quiet",
    };
  }
  if (signal?.signal === "START" || signal?.signal === "KEEP RUNNING") {
    return trader.boughtDay === signal.day
      ? { title: "Waiting to buy", detail: "It buys at most once per signal day.", tone: "quiet" }
      : { title: "Buying at the next check", detail: "BTC is above its average.", tone: "ok" };
  }
  return {
    title: "Waiting to buy",
    detail: `It buys after two days in a row close above the ${AVERAGE_DAYS}-day average.`,
    tone: "quiet",
  };
}

export interface ChartPoint {
  day: string;
  close: number;
  average: number;
}

export function chartPoints(candles: readonly Candle[]): ChartPoint[] {
  return candles.slice(AVERAGE_DAYS - 1).map((c, i) => {
    const sum = candles.slice(i, i + AVERAGE_DAYS).reduce((n, x) => n + x.close, 0);
    return {
      day: new Date(c.openTime).toISOString().slice(0, 10),
      close: c.close,
      average: sum / AVERAGE_DAYS,
    };
  });
}

/** A BinanceRest refuses for good after an IP ban (418), which is right for one run but not for a
 *  service that stays up. This one sends nothing until the ban is over, then starts afresh. */
export function outlastBans(make: () => BinanceRest, now: () => number): TrendDeps["rest"] {
  let rest = make();
  let until = 0;
  const blocked = (): Error =>
    new Error(
      `Binance has blocked this server's IP address until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC, ` +
        "after too many requests. It tries again after that. If you cannot wait, act on Binance yourself",
    );
  const call = async (request: (r: BinanceRest) => Promise<unknown>): Promise<unknown> => {
    if (now() < until) throw blocked();
    const used = rest;
    try {
      return await request(used);
    } catch (e) {
      if (!(e instanceof BinanceHaltError)) throw e;
      until = Math.max(until, used.banEndsAtMs ?? now() + HOUR_MS);
      if (rest === used) rest = make();
      throw blocked();
    }
  };
  return {
    signed: (...a) => call((r) => r.signed(...a)),
    exchangeInfo: (...a) => call((r) => r.exchangeInfo(...a)),
    klines: (...a) => call((r) => r.klines(...a)),
  };
}

export interface DeskDeps {
  rest: TrendDeps["rest"];
  store: GridStore;
  send: (text: string) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Tells the outside watchdog that the check went well; null when there is none. */
  ping: (() => Promise<void>) | null;
}

export type UserCommand = Exclude<Command, "run">;

interface Job {
  command: UserCommand;
  at: number;
  /** Waits for a check that is still running: nothing is stopped or sold yet. */
  waiting: boolean;
  cancelled: string | null;
}

/** What the operator recorded, in words. */
const recorded = ([what, a, b, c, d]: readonly string[]): string => {
  if (what === "open") return `Grid started: lower ${b}, upper ${c}, stop-loss ${d}`;
  if (what === "close") return "Grid closed";
  if (what === "stop") return "Grid sold by its stop-loss";
  if (what === "value") return `Total ${a} USDT`;
  if (what === "add") return `Added ${a} USDT, total ${b} USDT`;
  if (what === "take") return `Took out ${a} USDT, total ${b} USDT`;
  return `Counting starts again from ${a} USDT`;
};

const message = (e: unknown): string => (e as Error).message;

/** Everything the page can do and show. Never two orders at once: every command takes the same lock. */
export class Desk {
  #job: Job | null = null;
  #jobWork: Promise<void> = Promise.resolve();
  #outcome: { command: UserCommand; at: number; problem: string | null } | null = null;
  #checking = false;
  #checkWork: Promise<void> = Promise.resolve();
  #nextCheck = 0; // the first tick checks at once
  #lastCheck: { at: number; problem: string | null } | null = null;
  #market: { at: number; candles: Candle[]; hours: Candle[] } | null = null;
  #marketError: string | null = null;
  #refreshing = false;
  #told = "";
  #stopping = false;

  constructor(readonly d: DeskDeps) {}

  note(kind: string, text: string): void {
    try {
      this.d.store.addEvent(kind, text, this.d.now());
    } catch (e) {
      console.error(`history not written: ${message(e)}`); // a full disk must not hold back a message or a sale
    }
  }

  #commandDeps(sleep: (ms: number) => Promise<void>, gotTurn: () => void): Parameters<typeof runCommand>[2] {
    return {
      rest: this.d.rest,
      send: async (text) => {
        // A failed check comes back every 5 minutes: the same words go out once a day.
        const told = `${Math.floor(this.d.now() / DAY_MS)} ${text}`;
        if (told === this.#told) return true;
        this.note("trader", text);
        const delivered = await this.d.send(`Trend trader: ${text}`);
        if (delivered) this.#told = told;
        return delivered;
      },
      log: () => {},
      tell: () => {},
      sleep,
      gotTurn,
    };
  }

  /** Called twice a minute. */
  tick(): void {
    if (this.d.now() >= this.#nextCheck && !(this.#job && !this.#job.waiting)) this.check();
  }

  /** The hourly check. False when one is already running. */
  check(): boolean {
    if (this.#checking || this.#stopping) return false;
    this.#checking = true;
    this.#checkWork = this.#check().finally(() => (this.#checking = false));
    return true;
  }

  async #check(): Promise<void> {
    this.#nextCheck = nextCheck(this.d.now());
    await this.refresh();
    let started = true;
    try {
      started = loadTrend() !== null;
    } catch {
      // Damaged: the command itself reports it.
    }
    let problem: string | null = null;
    if (started) {
      let turn = false;
      try {
        problem = await runCommand(
          "run",
          0,
          this.#commandDeps(this.d.sleep, () => void (turn = true)),
        );
      } catch (e) {
        if (!turn && message(e).includes("already held")) {
          this.#nextCheck = this.d.now() + MINUTE_MS;
          return;
        }
        problem = message(e);
      }
    }
    try {
      if (!(await this.#dailyMessage())) problem ??= "the daily message was not sent, or its check failed";
    } catch (e) {
      problem ??= message(e);
    }
    this.#lastCheck = { at: this.d.now(), problem };
    if (problem !== null) this.#retrySoon();
    else if (this.#outcome?.problem) this.#outcome = null; // whatever failed before is repaired
    // No ping on a problem: then the outside watchdog speaks up too.
    if (problem === null)
      await this.d.ping?.().catch((e: unknown) => this.note("page", `watchdog: ${message(e)}`));
  }

  #retrySoon(): void {
    this.#nextCheck = Math.min(this.#nextCheck, this.d.now() + RETRY_MS);
  }

  /** Once a day, after the first check that follows the daily close. False when it went wrong: then
   *  the next check tries again, and each kind of failure is told once a day. */
  async #dailyMessage(): Promise<boolean> {
    const now = this.d.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (now % DAY_MS < CHECK_AT_MS || this.d.store.getMeta(DAILY_META) === today) return true;
    return runGridSignal({
      klines: () => this.d.rest.klines(SYMBOL, "1d", DAYS_NEEDED + 1),
      hourly: () => this.d.rest.klines(SYMBOL, "1h", 1000),
      tracks: loadTracks,
      auto: () => {
        const s = loadTrend();
        return s ? formatTrend(s, now) : "has not been started yet";
      },
      send: async (text, checked) => {
        const before = this.d.store.getMeta(DAILY_FAILED_META) ?? "";
        const kind = `${today} ${text.split(/[(\n]/)[0]}`; // the signal, or CHECK FAILED
        if (!checked && before.split("\n").includes(kind)) return true;
        const delivered = await this.d.send(text);
        if (delivered) {
          if (checked) this.d.store.setMeta(DAILY_META, today);
          else
            this.d.store.setMeta(DAILY_FAILED_META, before.startsWith(today) ? `${before}\n${kind}` : kind);
          this.note("daily", text);
        }
        return delivered;
      },
      nowMs: now,
      log: () => {},
    });
  }

  /** A command from the page. False while another one is not finished. */
  command(command: UserCommand, amount = 0): boolean {
    if (this.#job || this.#stopping) return false;
    const job: Job = { command, at: this.d.now(), waiting: true, cancelled: null };
    this.#job = job;
    this.#outcome = null;
    this.#jobWork = this.#run(job, amount).finally(() => (this.#job = null));
    return true;
  }

  async #run(job: Job, amount: number): Promise<void> {
    let problem: string | null;
    try {
      problem = await runCommand(
        job.command,
        amount,
        this.#commandDeps(
          async (ms) => {
            await this.d.sleep(ms);
            if (job.cancelled !== null)
              throw new Error(`Cancelled (${job.cancelled}). NOTHING WAS STOPPED OR SOLD.`);
          },
          () => void (job.waiting = false),
        ),
      );
    } catch (e) {
      problem = message(e);
      this.note("page", `${job.command}: ${problem}`);
      // They may have closed the page while it waited.
      if (job.command === "sell-all" && job.cancelled !== "by you") {
        await this.d.send(`Sell everything: ${problem}`);
      }
    }
    this.#outcome = { command: job.command, at: this.d.now(), problem };
    if (problem !== null && job.command === "sell-all") this.#retrySoon();
    // Started or sold after a failed check: that failure is over.
    if (problem === null && this.#lastCheck && job.command !== "pause") this.#lastCheck.problem = null;
  }

  /** Only while it waits; once it has its turn a sale is not cut off. */
  cancel(why = "by you"): boolean {
    if (!this.#job?.waiting) return false;
    this.#job.cancelled = why;
    return true;
  }

  /** Records what the operator did by hand on Binance. */
  async record(args: readonly string[]): Promise<void> {
    const btc = parseKlines(await this.d.rest.klines(SYMBOL, "1m", 1))[0]?.close;
    if (!(btc !== undefined && btc > 0)) throw new Error("no BTC price from Binance; nothing was saved");
    const next = applyCommand(loadTracks(), args, btc, this.d.now());
    writeFileAtomic(TRACKS_FILE, `${JSON.stringify(next, null, 2)}\n`);
    this.note("record", recorded(args));
    if (args[0] === "open") await this.refresh();
  }

  /** Public prices for the page. A failure keeps the old ones, with their time. */
  async refresh(): Promise<void> {
    if (this.#refreshing) return;
    this.#refreshing = true;
    try {
      const candles = parseKlines(await this.d.rest.klines(SYMBOL, "1d", CHART_DAYS + AVERAGE_DAYS));
      let grid = false;
      try {
        grid = loadTracks().grid !== null;
      } catch {
        // Shown as damaged by status().
      }
      const hours = grid ? parseKlines(await this.d.rest.klines(SYMBOL, "1h", 1000)) : [];
      this.#market = { at: this.d.now(), candles, hours };
      this.#marketError = null;
    } catch (e) {
      this.#marketError = message(e);
    } finally {
      this.#refreshing = false;
    }
  }

  status(): Record<string, unknown> {
    const now = this.d.now();
    if (now - (this.#market?.at ?? 0) > MARKET_MAX_AGE_MS) void this.refresh();
    const read = <T>(load: () => T): T | Error => {
      try {
        return load();
      } catch (e) {
        return e as Error;
      }
    };
    const trader = read(loadTrend);
    const tracks = read(loadTracks);
    const price = this.#market?.candles.at(-1)?.close ?? null;
    const signal = read(() => (this.#market ? gridSignal(this.#market.candles, now) : null));
    const s = signal instanceof Error ? null : signal;
    return {
      now,
      headline: headline(
        trader,
        s,
        this.#lastCheck?.problem ?? null,
        now,
        this.#job?.command === "sell-all" && !this.#job.waiting,
      ),
      market: {
        at: this.#market?.at ?? null,
        price,
        error: this.#marketError ?? (signal instanceof Error ? signal.message : null),
        signal: s,
        points: this.#market ? chartPoints(this.#market.candles) : [],
      },
      unreadable: trader instanceof Error,
      trader:
        trader === null || trader instanceof Error
          ? null
          : {
              startedAt: trader.startedAt,
              money: trader.money,
              cash: trader.cash,
              coin: trader.coin,
              holding: trader.stopAt !== null,
              stopAt: trader.stopAt,
              stopSet: trader.stop !== null,
              pending: trader.pending !== null,
              paused: trader.paused === true,
              stopped: trader.stopped,
              waitUntil: trader.waitUntil > now ? trader.waitUntil : null,
              value: price === null ? null : trader.cash + trader.coin * price,
            },
      check: { running: this.#checking, last: this.#lastCheck, next: Math.max(this.#nextCheck, now) },
      job: this.#job && { command: this.#job.command, waiting: this.#job.waiting, at: this.#job.at },
      outcome: this.#outcome,
      grid: this.#grid(tracks, s, price, now),
      results:
        tracks instanceof Error
          ? null
          : {
              started: tracks.log.length > 0,
              due: tracks.log.length > 0 && now - tracks.log.at(-1)!.at > 7 * DAY_MS,
              lines: tracks.log.length > 0 ? formatResult(tracks).split("\n") : [],
            },
      watchdog: this.d.ping !== null,
    };
  }

  #grid(
    tracks: Tracks | Error,
    signal: GridSignal | null,
    price: number | null,
    now: number,
  ): Record<string, unknown> {
    if (tracks instanceof Error) return { error: tracks.message, open: null, advice: null, settings: null };
    let advice: string | null = null;
    let error: string | null = null;
    try {
      const checks = tracks.grid ? { grid: checkPosition(tracks.grid, this.#market?.hours ?? [], now) } : {};
      if (signal) advice = advise("grid", { signal, tracks, checks, nowMs: now, auto: null });
    } catch (e) {
      error = `The position check failed (${message(e)}). Look at the stop-loss and the upper limit yourself.`;
      if (signal) advice = advise("grid", { signal, tracks, checks: null, nowMs: now, auto: null });
    }
    return { error, open: tracks.grid, advice, settings: price === null ? null : gridSettings(price) };
  }

  /** Lets an order that is under way finish; a sale that still waits is cancelled and reported. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.cancel("the service is restarting");
    await Promise.allSettled([this.#checkWork, this.#jobWork]);
  }
}

const GRID_AND_RESULTS = new Set(["open grid", "close grid", "stop grid", "value", "add", "take", "start"]);
const WRONG_AMOUNT = "Enter plain amounts, such as 1200 or 1,200.50. Nothing was saved.";

export interface PageDeps extends GuardDeps {
  desk: Desk;
  store: GridStore;
}

export async function handlePage(deps: PageDeps, req: IncomingMessage): Promise<WebResponse> {
  const session = await guard(deps, req);
  if ("status" in session) return session;
  const url = new URL(req.url ?? "/", "http://localhost");
  const { desk } = deps;

  if (url.pathname === "/api/status" && req.method === "GET") return json(200, desk.status());

  if (url.pathname === "/api/history" && req.method === "GET") {
    const before = Number(url.searchParams.get("before") ?? NaN);
    const events = deps.store.eventsPage({
      limit: 30,
      ...(Number.isSafeInteger(before) && before > 0 ? { beforeId: before } : {}),
    });
    return json(200, { events });
  }

  if (url.pathname !== "/api/do") return errorResponse(404, "not found");
  if (req.method !== "POST") return errorResponse(405, "method not allowed");
  if (!hasCsrfHeader(req.headers)) return errorResponse(403, "forbidden");
  const body = parseJsonBody(await readBody(req));
  if (body === null) return errorResponse(400, "bad request");
  const action = body["action"];
  const args = Array.isArray(body["args"]) ? body["args"].map(String) : [];
  const accepted = (ok: boolean): WebResponse =>
    ok
      ? json(202, { ok: true })
      : errorResponse(409, "Something else is still running. Try again in a moment.");

  // Money starts moving, everything is sold, or earlier results are forgotten: the password again.
  const sensitive =
    action === "start" ||
    action === "resume" ||
    action === "sell-all" ||
    (action === "record" && args[0] === "start");
  if (sensitive) {
    const password = typeof body["password"] === "string" ? body["password"] : "";
    const checked = deps.auth.verify(password, clientIp(req, deps.trustedProxyPeer), "password check");
    if (!checked.ok) {
      return checked.reason === "locked"
        ? errorResponse(429, "Too many wrong passwords. Wait 15 minutes, or act on Binance directly.")
        : errorResponse(403, "Wrong password. Nothing was done.");
    }
  }

  switch (action) {
    case "check":
      return accepted(desk.check());
    case "cancel":
      return desk.cancel()
        ? json(202, { ok: true })
        : errorResponse(409, "It is no longer waiting, so it cannot be cancelled.");
    case "start": {
      const amount = Number(args[0]);
      if (!/^\d+(\.\d{1,2})?$/.test(args[0] ?? "") || !(amount > 0)) return errorResponse(400, WRONG_AMOUNT);
      return accepted(desk.command("start", amount));
    }
    case "pause":
    case "resume":
    case "sell-all":
      return accepted(desk.command(action));
    case "record": {
      const name =
        args[0] === "open" || args[0] === "close" || args[0] === "stop"
          ? args.slice(0, 2).join(" ")
          : args[0];
      if (!GRID_AND_RESULTS.has(name ?? "")) return errorResponse(400, "bad request");
      try {
        await desk.record(args);
        return json(200, { ok: true });
      } catch (e) {
        const why = message(e);
        return errorResponse(400, why.startsWith("Usage") ? WRONG_AMOUNT : why);
      }
    }
    default:
      return errorResponse(400, "bad request");
  }
}

/** Null when not set; throws when it is not an https address. */
export function watchdogPing(url: string | undefined): (() => Promise<void>) | null {
  if (!url?.trim()) return null;
  if (!URL.canParse(url.trim()) || new URL(url.trim()).protocol !== "https:") {
    throw new Error("WATCHDOG_URL must be an https:// address");
  }
  return async () => {
    const res = await fetch(url.trim(), { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`the ping was answered with ${res.status}`);
  };
}

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    throw new Error(
      "NOTHING WAS DONE. This starts the control page; for commands run dist/trend.js (see README)",
    );
  }
  const token = validateControlToken(process.env["WEB_CONTROL_TOKEN"]?.trim());
  const ping = watchdogPing(process.env["WATCHDOG_URL"]);
  const { alerts } = connect();
  const rest = outlastBans(() => connect().rest, Date.now);
  acquireDatabaseLock("panel.db"); // held until exit: one page per record
  const store = new GridStore("panel.db");
  synchronizeControlToken(store, token);
  const send = (text: string): Promise<boolean> => alerts.send(text);
  const desk = new Desk({
    rest,
    store,
    send,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ping,
  });
  const trustedProxyPeer = resolveTrustedProxyPeer();
  const deps: PageDeps = {
    desk,
    store,
    auth: new WebAuth({ store, token, alert: (text) => send(`Control page: ${text}`) }),
    staticDir: resolve(import.meta.dirname, "..", "web"),
    indexPath: "/trend.html",
    ...(trustedProxyPeer === undefined ? {} : { trustedProxyPeer }),
  };
  const server = createGuardedServer(
    (req) => handlePage(deps, req),
    (_req, e) => console.error((e as Error).stack),
  );
  const address = resolveWebControlBindAddress();
  await new Promise<void>((ready, failed) => {
    server.once("error", failed).listen(PORT, address, ready);
  });
  console.log(`control page on http://${address}:${PORT}`);
  desk.tick();
  const timer = setInterval(() => desk.tick(), 30_000);
  const stop = (): void => {
    clearInterval(timer);
    server.close();
    void desk.stop().then(() => {
      store.close();
      process.exit(0);
    });
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(message(e));
    process.exitCode = 1;
  });
}
