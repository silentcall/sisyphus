// The control page for the trend trader (BUILD_SPEC.md Amendments 2026-12-24c and 2026-12-25). One
// service that stays up: it runs the hourly check and the daily message, prepares the list of coins,
// and serves the page that starts, pauses and sells. It uses the same commands, lock and record as `npm run trend`.
//
// Private by design: it listens on the server only, and Tailscale Serve is the way in.

import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { writeFileAtomic } from "./config.js";
import { BinanceHaltError, type BinanceRest } from "./binanceRest.js";
import {
  count,
  formatTotal,
  inBots,
  loadTotal,
  pointOf,
  sharedLimit,
  TOTAL_LIMIT,
  worth,
  type Prices,
} from "./botTotal.js";
import {
  analyse,
  followUp,
  scanCoins,
  score,
  SCORE_DAYS,
  type Analysis,
  type CoinFacts,
  type PastPick,
} from "./coins.js";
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
import {
  checkTotal,
  connect,
  GIVE_WAY_MS,
  MAX_COINS,
  runCommand,
  sellEverything,
  type Command,
  type CommandDeps,
  type TrendDeps,
} from "./trend.js";
import {
  activeAssets,
  DIP_BUYS,
  DIP_GAP,
  formatPrice,
  formatTrends,
  isActive,
  isAsset,
  loadTrend,
  symbolOf,
  trendAssets,
  type TrendState,
} from "./trendState.js";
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
/** After a failure, a coin may be unprotected or unsold: do not wait for the next hour. */
const RETRY_MS = 5 * MINUTE_MS;
const MARKET_MAX_AGE_MS = 30_000;
const DAILY_META = "dailyMessageSent";
const DAILY_FAILED_META = "dailyFailuresSent";
const COINS_META = "coins";
const PICKS_META = "aiPicks";
const AI_TRIES_PER_DAY = 3;

export const nextCheck = (now: number): number => {
  const at = Math.floor(now / HOUR_MS) * HOUR_MS + CHECK_AT_MS;
  return at > now ? at : at + HOUR_MS;
};

export interface Headline {
  title: string;
  detail: string;
  tone: "ok" | "quiet" | "warn" | "alarm";
}

/** The state of one coin in a line: the most urgent thing that is true. */
export function headline(
  trader: TrendState | Error,
  signal: GridSignal | null,
  problem: string | null,
  now: number,
  selling = false,
): Headline {
  if (trader instanceof Error)
    return { title: "Check Binance yourself", detail: trader.message, tone: "alarm" };
  if (selling)
    return { title: "Selling", detail: "Leave it to finish. The result appears here.", tone: "warn" };
  const { asset } = trader;
  const holding = trader.stopAt !== null;
  if (holding && trader.stop === null) {
    return {
      title: `Your ${asset} has no stop-loss`,
      detail: "The next check tries to set it. Look on Binance if this stays here.",
      tone: "alarm",
    };
  }
  if (problem !== null) return { title: "The last check failed", detail: problem, tone: "alarm" };
  if (trader.stopped !== null) {
    return holding
      ? {
          title: `Stopped, but still holding ${asset}`,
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
      title: `Holding ${asset}`,
      detail:
        (trader.dip
          ? `It has made ${trader.dip.buys} of ${DIP_BUYS} buys${trader.dip.buys < DIP_BUYS && !trader.paused && trader.waitUntil <= now ? ` and makes the next one at ${formatPrice(trader.dip.last * (1 - DIP_GAP))}` : ""}. `
          : "") + "It sells on a daily close below the average, or at the stop-loss.",
      tone: "ok",
    };
  }
  if (trader.paused) {
    return {
      title: "New buys are paused",
      detail: `It holds no ${asset} and buys nothing until you resume.`,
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
      : { title: "Buying at the next check", detail: `${asset} is above its average.`, tone: "ok" };
  }
  return {
    title: "Waiting to buy",
    detail: `It buys after two days in a row close above the ${AVERAGE_DAYS}-day average.`,
    tone: "quiet",
  };
}

export interface TraderHead extends Headline {
  asset: string;
  /** Stopped and empty: old news while another coin still trades. */
  over: boolean;
}

/** The one line the page opens with. `problem` belongs to no single coin. */
export function overview(heads: readonly TraderHead[], problem: string | null): Headline {
  const now = heads.some((h) => !h.over) ? heads.filter((h) => !h.over) : heads;
  const urgent = now.find((h) => h.tone === "alarm") ?? now.find((h) => h.tone === "warn");
  if (urgent?.tone !== "alarm" && problem !== null)
    return { title: "The last check failed", detail: problem, tone: "alarm" };
  if (now.length === 0)
    return { title: "Not started", detail: "Choose a coin and an amount of USDT to trade.", tone: "quiet" };
  if (now.length > 1 && now.every((h) => h.over)) {
    const detail = `${now.map((h) => h.asset).join(", ")}: nothing is bought until you start them again.`;
    return { title: "Everything is stopped", detail, tone: "warn" };
  }
  const one = now.length === 1 ? now[0] : urgent;
  if (one) {
    const named = now.length === 1 || one.title.includes(one.asset);
    return { title: named ? one.title : `${one.asset}: ${one.title}`, detail: one.detail, tone: one.tone };
  }
  return {
    title: `Trading ${now.length} coins`,
    detail: now.map((h) => `${h.asset}: ${h.title}.`).join("\n"),
    tone: now.some((h) => h.tone === "ok") ? "ok" : "quiet",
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
export function outlastBans(make: () => BinanceRest, now: () => number): DeskDeps["rest"] {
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
    publicGet: (...a) => call((r) => r.publicGet(...a)),
  };
}

export interface DeskDeps {
  rest: TrendDeps["rest"] & Pick<BinanceRest, "publicGet">;
  store: GridStore;
  send: (text: string) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Tells the outside watchdog that the check went well; null when there is none. */
  ping: (() => Promise<void>) | null;
  /** The AI's view of the coins; null without a key. */
  analyse: ((coins: readonly CoinFacts[]) => Promise<Analysis>) | null;
}

/** The list of one day, kept in the store so that a restart neither loses it nor pays for it again. */
interface CoinList {
  day: string;
  coins: CoinFacts[];
  ai: Analysis | null;
  aiTries: number;
  aiProblem: string | null;
}

export type UserCommand = Exclude<Command, "run">;

/** What a job is for when it is for every coin: only "sell-all" can be. */
const EVERYTHING = "";
const REPLACED = "you chose to sell instead";

interface Job {
  id: number;
  command: UserCommand;
  asset: string;
  at: number;
  /** Waits for a check or another command: nothing is changed, stopped or sold yet. */
  waiting: boolean;
  cancelled: string | null;
  /** For a sale: the waiting commands it cancelled, in words. */
  replaced: string[];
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

const read = <T>(load: () => T): T | Error => {
  try {
    return load();
  } catch (e) {
    return e as Error;
  }
};

/** Everything the page can do and show. All commands take turns on one lock, so they may be given at any time. */
export class Desk {
  #jobs = new Set<Job>();
  #lastJob = 0;
  #jobWork = new Set<Promise<void>>();
  #outcomes = new Map<string, { command: UserCommand; at: number; problem: string | null }>();
  #checking = false;
  #checkWork: Promise<void> = Promise.resolve();
  #nextCheck = 0; // the first tick checks at once
  /** Problems by coin; "" is for what belongs to no coin. */
  #lastCheck: { at: number; problems: Map<string, string> } | null = null;
  #markets = new Map<string, { at: number; candles: Candle[] }>();
  #hours: Candle[] = [];
  #marketError: string | null = null;
  #refreshing = false;
  #scanning = false;
  #nextScan = 0;
  #scanProblem: string | null = null;
  #told = new Map<string, string>();
  #stopping = false;
  #limitReached = { at: 0 };

  constructor(readonly d: DeskDeps) {}

  note(kind: string, text: string): void {
    try {
      this.d.store.addEvent(kind, text, this.d.now());
    } catch (e) {
      console.error(`history not written: ${message(e)}`); // a full disk must not hold back a message or a sale
    }
  }

  #commandDeps(sleep: CommandDeps["sleep"], gotTurn: () => void): CommandDeps {
    return {
      rest: this.d.rest,
      send: async (text, asset) => {
        // A failed check comes back every 5 minutes: the same words go out once a day.
        const told = `${Math.floor(this.d.now() / DAY_MS)} ${text}`;
        if (told === this.#told.get(asset)) return true;
        this.note("trader", `${asset || "All bots"}: ${text}`);
        const delivered = await this.d.send(
          `${asset === EVERYTHING ? "All bots" : `Trend trader ${asset}`}: ${text}`,
        );
        if (delivered) this.#told.set(asset, told);
        return delivered;
      },
      log: () => {},
      tell: () => {},
      sleep,
      gotTurn,
      limit: this.#limitReached,
    };
  }

  /** Called twice a minute. */
  tick(): void {
    if (this.d.now() >= this.#nextCheck) this.check();
    if (this.d.now() >= this.#nextScan) this.scan();
  }

  /** The hourly check. False when one is already running. */
  check(): boolean {
    if (this.#checking || this.#stopping) return false;
    this.#checking = true;
    this.#checkWork = this.#check()
      .catch((e: unknown) => {
        // Nothing may escape: an unhandled error ends the service, perhaps halfway through a sale.
        this.#lastCheck = { at: this.d.now(), problems: new Map([[EVERYTHING, message(e)]]) };
        this.#retrySoon();
      })
      .finally(() => (this.#checking = false));
    return true;
  }

  async #check(): Promise<void> {
    this.#nextCheck = nextCheck(this.d.now());
    await this.refresh();
    const problems = new Map<string, string>();
    let skipped = false;
    for (const [i, asset] of activeAssets().entries()) {
      if (i > 0) await this.d.sleep(GIVE_WAY_MS);
      if (this.#stopping) return;
      let turn = false;
      let problem: string | null;
      try {
        problem = await runCommand(
          "run",
          asset,
          0,
          this.#commandDeps(this.d.sleep, () => void (turn = true)),
        );
      } catch (e) {
        problem = message(e);
        if (!turn && problem.includes("already held")) {
          skipped = true; // a command from the page or the terminal has its turn
          problem = this.#lastCheck?.problems.get(asset) ?? null;
        }
      }
      if (problem !== null) problems.set(asset, problem);
      else if (this.#outcomes.get(asset)?.problem) this.#outcomes.delete(asset); // repaired
    }
    // What belongs to no single coin. The first problem is the one that is shown.
    const add = (problem: string): void => void (problems.has("") || problems.set("", problem));
    try {
      await this.d.sleep(GIVE_WAY_MS);
      if (this.#stopping) return;
      const deps = this.#commandDeps(this.d.sleep, () => {});
      const problem = await checkTotal(deps).catch(async (e: unknown) => {
        const why = message(e);
        if (why.includes("already held")) {
          skipped = true;
          return null;
        }
        const text = `PROBLEM: the shared loss limit or the result of all bots could not be checked: ${why}`;
        // A damaged record is already told by its own coin.
        if (![...problems.values()].some((p) => p.includes(why))) await deps.send(text, EVERYTHING);
        return text;
      });
      if (problem !== null) add(problem);
    } catch (e) {
      add(message(e));
    }
    try {
      if (!(await this.#dailyMessage())) add("the daily message was not sent, or its check failed");
    } catch (e) {
      add(message(e));
    }
    this.#lastCheck = { at: this.d.now(), problems };
    if (problems.size > 0) this.#retrySoon();
    else if (skipped) this.#nextCheck = this.d.now() + MINUTE_MS;
    // No ping on a problem: then the outside watchdog speaks up too.
    else await this.d.ping?.().catch((e: unknown) => this.note("page", `watchdog: ${message(e)}`));
  }

  /** Prepares today's list of coins, when it is due. It never touches a trader or its checks. */
  scan(): void {
    const now = this.d.now();
    const list = read(() => this.#coins());
    if (list instanceof Error) {
      this.#scanProblem = list.message;
      this.#nextScan = now + RETRY_MS;
      return;
    }
    const day = new Date(Math.floor(now / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);
    const listed = list?.day === day;
    const askAi =
      this.d.analyse !== null && !(listed && (list.ai !== null || list.aiTries >= AI_TRIES_PER_DAY));
    if (this.#scanning || this.#stopping || now % DAY_MS < CHECK_AT_MS || (listed && !askAi)) return;
    this.#scanning = true;
    this.#nextScan = now + HOUR_MS;
    this.#scan(listed ? list : null, day, now)
      .then(
        () => (this.#scanProblem = null),
        (e: unknown) => {
          this.#scanProblem = message(e);
          this.#nextScan = this.d.now() + RETRY_MS;
        },
      )
      .finally(() => (this.#scanning = false));
  }

  async #scan(list: CoinList | null, day: string, now: number): Promise<void> {
    const save = (l: CoinList): void => this.d.store.setMeta(COINS_META, JSON.stringify(l));
    if (list === null) {
      list = { day, coins: await scanCoins(this.d.rest, now), ai: null, aiTries: 0, aiProblem: null };
      save(list);
      this.#savePicks(await followUp(this.d.rest, this.#picks(), now));
    }
    if (this.d.analyse === null) return;
    // Counted before the call: a crash or a restart cannot ask, and pay, without end.
    list = { ...list, aiTries: list.aiTries + 1 };
    save(list);
    try {
      const ai = await this.d.analyse(list.coins);
      save({ ...list, ai, aiProblem: null });
      this.#savePicks([...this.#picks(), ...ai.picks.map((p) => ({ day, coin: p.coin }))]);
      this.note("ai", `Picks for ${day}: ${ai.picks.map((p) => p.coin).join(", ") || "none"}. ${ai.summary}`);
    } catch (e) {
      save({ ...list, aiProblem: message(e) });
    }
  }

  #coins(): CoinList | null {
    const list = JSON.parse(this.d.store.getMeta(COINS_META) ?? "null") as CoinList | null;
    // One from before the dip buyer lacks its numbers: make it anew.
    return list?.coins.some((c) => (c as Partial<CoinFacts>).dip === undefined) ? null : list;
  }
  #picks(): PastPick[] {
    return JSON.parse(this.d.store.getMeta(PICKS_META) ?? "[]") as PastPick[];
  }
  #savePicks(picks: readonly PastPick[]): void {
    this.d.store.setMeta(PICKS_META, JSON.stringify(picks.slice(-730)));
  }

  /** What the page may start: BTC, today's list, and coins that already have a record. */
  offers(asset: string): boolean {
    const listed = this.#coins()?.coins.some((c) => c.coin === asset) ?? false;
    return asset === "BTC" || listed || trendAssets().includes(asset);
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
        const total = read(() => formatTotal(loadTotal()));
        const trends = formatTrends(now) ?? "has not been started yet";
        if (total === null) return trends;
        return `${trends}. ${total instanceof Error ? total.message : total}`;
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

  /** A command from the page. False when one for this coin is already on its way; only a sale may still join. */
  command(command: UserCommand, asset: string, amount = 0): boolean {
    const clash = (j: Job): boolean =>
      command === "sell-all"
        ? j.command === "sell-all" && j.asset === asset
        : j.asset === asset || j.asset === EVERYTHING;
    if (this.#stopping || [...this.#jobs].some(clash)) return false;
    // A start that already waits would go first and hold up the sale. A pause is quick: see #run.
    const replaced = [...this.#jobs].filter(
      (j) =>
        command === "sell-all" &&
        (j.command.startsWith("start") || j.command === "resume") &&
        (asset === EVERYTHING || j.asset === asset) &&
        this.#cancel(j, REPLACED),
    );
    const job: Job = {
      id: ++this.#lastJob,
      command,
      asset,
      at: this.d.now(),
      waiting: true,
      cancelled: null,
      replaced: replaced.map((j) => `${j.asset}: ${j.command} was cancelled too.`),
    };
    this.#jobs.add(job);
    this.#outcomes.delete(asset);
    const work = this.#run(job, amount).finally(() => {
      this.#jobs.delete(job);
      this.#jobWork.delete(work);
    });
    this.#jobWork.add(work);
    return true;
  }

  sellEverything(): boolean {
    return this.command("sell-all", EVERYTHING);
  }

  async #run(job: Job, amount: number): Promise<void> {
    const { command, asset } = job;
    const deps = this.#commandDeps(
      async (ms) => {
        await this.d.sleep(ms);
        if (job.cancelled === null) return;
        const nothing = command === "sell-all" ? "NOTHING WAS STOPPED OR SOLD." : "Nothing was changed.";
        throw new Error(`Cancelled (${job.cancelled}). ${nothing}`);
      },
      () => {
        job.waiting = false;
        if (command !== "sell-all") return;
        // What still waits must not follow the sale. A pause not earlier: the sale itself can be
        // cancelled until now, and then the pause must still happen.
        for (const j of this.#jobs)
          if (j.command !== "sell-all" && (asset === EVERYTHING || j.asset === asset))
            this.#cancel(j, REPLACED);
      },
    );
    let results: Map<string, string | null>;
    try {
      results =
        asset === EVERYTHING
          ? await sellEverything(deps)
          : new Map([[asset, await runCommand(command, asset, amount, deps)]]);
      if (results.size === 0) results.set(EVERYTHING, null); // nothing was held
    } catch (e) {
      const problem = [message(e), ...(job.waiting ? job.replaced : [])].join(" ");
      results = new Map([[asset, problem]]);
      this.note("page", `${asset || "everything"}: ${command}: ${problem}`);
      if (job.cancelled === REPLACED) return; // the sale's own result is the one to show
      // They may have closed the page while it waited.
      if (command === "sell-all" && job.cancelled !== "by you") {
        await this.d.send(`Sell ${asset === EVERYTHING ? "everything" : `all ${asset}`}: ${problem}`);
      }
    }
    for (const [coin, problem] of results) {
      this.#outcomes.set(coin, { command, at: this.d.now(), problem });
      if (problem !== null && command === "sell-all") this.#retrySoon();
      // Started or sold after a failed check: that failure is over.
      if (problem === null && command !== "pause") this.#lastCheck?.problems.delete(coin);
    }
  }

  #cancel(job: Job, why: string): boolean {
    if (job.waiting) job.cancelled ??= why;
    return job.waiting;
  }

  /** Only while it waits; once it has its turn a sale is not cut off. */
  cancel(id: number): boolean {
    const job = [...this.#jobs].find((j) => j.id === id);
    return job !== undefined && this.#cancel(job, "by you");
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

  /** Public prices for the page: BTC, every coin it trades and the one on the chart. A failure keeps
   *  the old ones, with their time. */
  async refresh(view = "BTC"): Promise<void> {
    if (this.#refreshing) return;
    this.#refreshing = true;
    let problem: string | null = null;
    const keep = async (work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (e) {
        problem = message(e);
      }
    };
    try {
      await Promise.all([
        ...[...new Set(["BTC", view, ...activeAssets()])].map((asset) =>
          keep(async () => {
            const raw = await this.d.rest.klines(symbolOf(asset), "1d", CHART_DAYS + AVERAGE_DAYS);
            this.#markets.set(asset, { at: this.d.now(), candles: parseKlines(raw) });
          }),
        ),
        keep(async () => {
          const tracks = read(loadTracks); // damaged: shown by status()
          const grid = !(tracks instanceof Error) && tracks.grid !== null;
          this.#hours = grid ? parseKlines(await this.d.rest.klines(SYMBOL, "1h", 1000)) : [];
        }),
      ]);
      this.#marketError = problem;
    } finally {
      this.#refreshing = false;
    }
  }

  /** `view` is the coin on the chart. */
  status(view = "BTC"): Record<string, unknown> {
    const now = this.d.now();
    if (!this.offers(view)) view = "BTC";
    const assets = trendAssets();
    const active = activeAssets();
    if (["BTC", view, ...active].some((a) => now - (this.#markets.get(a)?.at ?? 0) > MARKET_MAX_AGE_MS))
      void this.refresh(view);
    const market = (asset: string) => {
      const m = this.#markets.get(asset);
      const signal = read(() => (m ? gridSignal(m.candles, now) : null));
      return {
        at: m?.at ?? null,
        price: m?.candles.at(-1)?.close ?? null,
        signal: signal instanceof Error ? null : signal,
        error: this.#marketError ?? (signal instanceof Error ? signal.message : null),
      };
    };
    const heads: TraderHead[] = [];
    const states = assets.map((asset) => read(() => loadTrend(asset)!));
    const prices: Prices = new Map(["BTC", ...assets].map((a) => [a, market(a).price ?? 0]));
    const traders = assets.map((asset, i) => {
      const s = states[i]!;
      const { signal } = market(asset);
      const problem = this.#lastCheck?.problems.get(asset) ?? null;
      const selling = [...this.#jobs].some(
        (j) => j.command === "sell-all" && !j.waiting && (j.asset === asset || j.asset === EVERYTHING),
      );
      const head = headline(s, signal, problem, now, selling && active.includes(asset));
      heads.push({ asset, ...head, over: !(s instanceof Error) && !isActive(s) });
      if (s instanceof Error) return { asset, headline: head, unreadable: true };
      const value = read(() => worth(s, prices));
      return {
        asset,
        headline: head,
        unreadable: false,
        over: !isActive(s),
        points: isActive(s) ? chartPoints(this.#markets.get(asset)?.candles ?? []) : [],
        startedAt: s.startedAt,
        money: s.money,
        cash: s.cash,
        coin: s.coin,
        holding: s.stopAt !== null,
        stopAt: s.stopAt,
        stopSet: s.stop !== null,
        pending: s.pending !== null,
        paused: s.paused === true,
        dip: s.dip ? { buys: s.dip.buys, most: DIP_BUYS } : null,
        stopped: s.stopped,
        waitUntil: s.waitUntil > now ? s.waitUntil : null,
        value: value instanceof Error ? null : value,
      };
    });
    const tracks = read(loadTracks);
    const btc = market("BTC");
    const { problems } = this.#lastCheck ?? {};
    const readable = states.filter((s): s is TrendState => !(s instanceof Error));
    const all = readable.length === states.length ? readable : null; // no sum without all its parts
    return {
      now,
      headline: overview(heads, problems?.get("") ?? null),
      market: { asset: view, ...market(view) },
      traders,
      total: this.#total(all, prices, now),
      limit: this.#limit(all, prices),
      maxCoins: MAX_COINS,
      dip: { buys: DIP_BUYS, gap: DIP_GAP },
      maxLoss: TOTAL_LIMIT,
      check: {
        running: this.#checking,
        last: this.#lastCheck && { at: this.#lastCheck.at, problem: [...problems!.values()][0] ?? null },
        next: Math.max(this.#nextCheck, now),
      },
      jobs: [...this.#jobs].map(({ id, asset, command, waiting, at }) => ({
        id,
        asset,
        command,
        waiting,
        at,
      })),
      // A failure stays while its coin is traded, because a check can still repair it. Others are old news.
      outcomes: [...this.#outcomes]
        // What went wrong stays until it is repaired; what went well is news for a few minutes.
        .filter(([asset, o]) =>
          o.problem === null ? now - o.at < 5 * MINUTE_MS : active.includes(asset) || now - o.at < HOUR_MS,
        )
        .map(([asset, o]) => ({ asset, ...o })),
      coins: this.#coinStatus(view),
      grid: this.#grid(tracks, btc.signal, btc.price, now),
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

  /** What all bots earned together; null before the first start. The numbers are null while a price or a
   *  record is missing. */
  #total(states: readonly TrendState[] | null, prices: Prices, now: number): Record<string, unknown> | null {
    const t = read(loadTotal);
    if (t === null) return null;
    if (t instanceof Error) return { error: t.message };
    const point = read(() => (states === null ? null : pointOf(count(t, states, prices, now), now)));
    const known = point instanceof Error ? null : point;
    return {
      error: null,
      since: t.since,
      earned: known && known.earned,
      held: known && known.held,
      inBots: known && inBots(states!, prices),
      points: known ? [...t.log, known] : t.log,
    };
  }

  /** The shared loss limit in USDT and how much the bots are down; null when none runs. */
  #limit(states: readonly TrendState[] | null, prices: Prices): Record<string, unknown> | null {
    const l = read(() => (states === null ? null : sharedLimit(states, prices)));
    if (l === null || l instanceof Error) return { at: null, down: null };
    return l.limit > 0 ? { at: l.limit, down: l.down } : null;
  }

  #coinStatus(view: string): Record<string, unknown> {
    const list = this.#coins();
    const picks = this.#picks();
    return {
      day: list?.day ?? null,
      list: (list?.coins ?? []).map((c) => ({ ...c, curve: undefined })),
      curve: list?.coins.find((c) => c.coin === view)?.curve ?? [],
      ai: list?.ai ?? null,
      aiProblem: list?.aiProblem ?? null,
      aiReady: this.d.analyse !== null,
      busy: this.#scanning,
      problem: this.#scanProblem,
      picks: picks.length,
      score: score(picks),
      scoreDays: SCORE_DAYS,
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
      const checks = tracks.grid ? { grid: checkPosition(tracks.grid, this.#hours, now) } : {};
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
    for (const job of this.#jobs) this.#cancel(job, "the service is restarting");
    await Promise.allSettled([this.#checkWork, ...this.#jobWork]);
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

  if (url.pathname === "/api/status" && req.method === "GET") {
    return json(200, desk.status(url.searchParams.get("coin") ?? "BTC"));
  }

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
  const { coin } = body;
  if (coin !== undefined && !(typeof coin === "string" && isAsset(coin)))
    return errorResponse(400, "bad request");
  const accepted = (ok: boolean): WebResponse =>
    ok
      ? json(202, { ok: true })
      : errorResponse(409, "Something is already on its way. Wait until it has finished.");

  // Money starts moving, everything is sold, or earlier results are forgotten: the password again.
  const sensitive =
    action === "start" ||
    action === "start-dip" ||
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
      return desk.cancel(Number(args[0]))
        ? json(202, { ok: true })
        : errorResponse(409, "It is no longer waiting, so it cannot be cancelled.");
    case "start":
    case "start-dip": {
      const amount = Number(args[0]);
      if (!/^\d+(\.\d{1,2})?$/.test(args[0] ?? "") || !(amount > 0)) return errorResponse(400, WRONG_AMOUNT);
      if (coin === undefined || !desk.offers(coin))
        return errorResponse(400, "Choose a coin from today's list. Nothing was started.");
      return accepted(desk.command(action, coin, amount));
    }
    case "sell-all":
      if (coin === undefined) return accepted(desk.sellEverything());
    // falls through
    case "pause":
    case "resume":
      if (coin === undefined || !trendAssets().includes(coin)) return errorResponse(400, "bad request");
      return accepted(desk.command(action, coin));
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
  const apiKey = process.env["OPENAI_API_KEY"]?.trim();
  const desk = new Desk({
    rest,
    store,
    send,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ping,
    analyse: apiKey ? (coins) => analyse(coins, { apiKey, store, nowMs: Date.now() }) : null,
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
