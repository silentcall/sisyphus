import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

import { BinanceRest } from "./binanceRest.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { saveTotal } from "./botTotal.js";
import { GridStore } from "./state.js";
import { loadTracks } from "./tracks.js";
import { loadTrend as load, saveTrend, trendAssets, trendFile, type TrendState } from "./trendState.js";
import {
  chartPoints,
  Desk,
  handlePage,
  headline,
  nextCheck,
  outlastBans,
  overview,
  watchdogPing,
  type DeskDeps,
} from "./trendWeb.js";
import { WebAuth } from "./webAuth.js";
import { createGuardedServer } from "./webServer.js";

const web = resolve(import.meta.dirname, "..", "web");
const TREND_FILE = trendFile("BTC");
const loadTrend = (asset = "BTC") => load(asset);
process.chdir(mkdtempSync(join(tmpdir(), "trend-web-"))); // trend.json and tracks.json live here

const DAY = 86_400_000;
const PASSWORD = "a-long-test-password-0123456789-abcdef";
const idle: TrendState = {
  asset: "BTC",
  startedAt: 1,
  money: 100,
  cash: 100,
  coin: 0,
  stopAt: null,
  stop: null,
  pending: null,
  boughtDay: "",
  waitUntil: 0,
  stopped: null,
  warned: "",
};
const holding: TrendState = { ...idle, cash: 0, coin: 0.001, stopAt: 75_000, stop: "trend-stop-1" };

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

/** A desk whose Binance serves prices but refuses every signed request. */
function desk(
  o: { now?: number; store?: GridStore; pricesDown?: boolean; analyse?: DeskDeps["analyse"] } = {},
) {
  const told: string[] = [];
  let pings = 0;
  const x = { now: o.now ?? Date.now(), pricesDown: o.pricesDown ?? false };
  const store = o.store ?? new GridStore(":memory:");
  const d = new Desk({
    rest: {
      exchangeInfo: async () => {
        throw new Error("Binance is down");
      },
      signed: async () => {
        throw new Error("Binance is down");
      },
      publicGet: async () => {
        if (x.pricesDown) throw new Error("Binance is down");
        return ["BTC", "SOL", "USDC"].map((c, i) => ({ symbol: `${c}USDT`, quoteVolume: String(9 - i) }));
      },
      klines: async (symbol, interval, limit, end) => {
        if (x.pricesDown) throw new Error("Binance is down");
        const size = interval === "1d" ? DAY : interval === "1h" ? DAY / 24 : 60_000;
        const last = Math.floor((end ?? x.now) / size) * size;
        return Array.from({ length: limit ?? 1 }, (_, i) => {
          const price = limit === 500 && !symbol.startsWith("USDC") && i % 2 ? "103000" : "100000";
          return [last - ((limit ?? 1) - 1 - i) * size, price, price, price, price, "1", 0, "5000000"];
        });
      },
    },
    store,
    send: async (text) => told.push(text) > 0,
    now: () => x.now,
    sleep: () => new Promise((r) => setTimeout(r, 5)),
    ping: async () => void pings++,
    analyse: o.analyse ?? null,
  });
  return { d, x, store, told, pings: () => pings };
}

async function page(d: ReturnType<typeof desk>) {
  const auth = new WebAuth({ store: d.store, token: PASSWORD, alert: async () => true });
  const server = createGuardedServer(
    (req) => handlePage({ desk: d.d, store: d.store, auth, staticDir: web, indexPath: "/trend.html" }, req),
    (_req, e) => assert.fail(e as Error),
  );
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { "X-Requested-With": "sisyphus-web", Cookie: "" };
  const post = async (path: string, body: unknown, h: Record<string, string> = headers) => {
    const res = await fetch(base + path, { method: "POST", headers: h, body: JSON.stringify(body) });
    return { status: res.status, error: ((await res.json()) as { error?: string }).error, res };
  };
  const login = await post("/api/login", { token: PASSWORD });
  headers.Cookie = login.res.headers.get("set-cookie")!.split(";")[0]!;
  return { base, headers, post, act: (body: unknown) => post("/api/do", body) };
}

const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; !ok(); i++) {
    assert.ok(i < 400, "waited too long");
    await new Promise((r) => setTimeout(r, 5));
  }
};
type Row = { id: number; asset: string; command: string; waiting: boolean; problem: string | null };
const find = (d: Desk, what: string, asset: string) =>
  (d.status()[what] as Row[]).find((r) => r.asset === asset) ?? null;
const outcome = (d: Desk, asset = "BTC") => find(d, "outcomes", asset);
const job = (d: Desk, asset = "BTC") => find(d, "jobs", asset);
const reset = (s?: TrendState): void => {
  for (const asset of trendAssets()) rmSync(trendFile(asset));
  rmSync("tracks.json", { force: true });
  rmSync("bots.json", { force: true });
  if (s) saveTrend(s);
};

test("trend page: money actions are refused by the server without the right password", async () => {
  reset({ ...holding, paused: true });
  const p = await page(desk());
  for (const body of [
    { action: "sell-all", coin: "BTC" },
    { action: "start", coin: "BTC", args: ["50"] },
    { action: "resume", coin: "BTC" },
    { action: "record", args: ["start", "50"] },
  ]) {
    const { status, error } = await p.act({ ...body, password: "" });
    assert.equal(status, 403, JSON.stringify(body));
    assert.match(error!, /Nothing was done/);
  }
  assert.deepEqual(loadTrend(), { ...holding, paused: true });
  assert.equal(existsSync("tracks.json"), false);
  // The fifth wrong one locks it, also for the right password.
  assert.equal((await p.act({ action: "sell-all", coin: "BTC", password: "wrong" })).status, 403);
  assert.equal((await p.act({ action: "sell-all", coin: "BTC", password: PASSWORD })).status, 429);
  assert.equal(loadTrend()!.stopped, null);
});

test("trend page: nothing is served or done without a session, or from another site", async () => {
  reset(idle);
  const p = await page(desk());
  assert.equal((await fetch(`${p.base}/api/status`)).status, 401);
  assert.equal((await fetch(`${p.base}/api/history`)).status, 401);
  const noCookie = { "X-Requested-With": "sisyphus-web" };
  assert.equal((await p.post("/api/do", { action: "pause", coin: "BTC" }, noCookie)).status, 401);
  assert.equal(
    (await p.post("/api/do", { action: "pause", coin: "BTC" }, { Cookie: p.headers.Cookie })).status,
    403,
  );
  assert.equal(loadTrend()!.paused, undefined);
  const root = await fetch(p.base);
  assert.match(await root.text(), /<title>Trading bots<\/title>/);
  assert.match(root.headers.get("content-security-policy")!, /script-src 'self'/);
});

test("trend page: pause and resume change only that, and are told on Telegram", async () => {
  reset(holding);
  const t = desk();
  const p = await page(t);
  assert.equal((await p.act({ action: "pause", coin: "BTC" })).status, 202);
  await until(() => job(t.d) === null);
  assert.deepEqual(loadTrend(), { ...holding, paused: true });
  assert.equal((await p.act({ action: "resume", coin: "BTC", password: PASSWORD })).status, 202);
  await until(() => job(t.d) === null);
  assert.deepEqual(loadTrend(), { ...holding, paused: false });
  assert.match(t.told.join("\n"), /paused new buys[^]*resumed new buys/);
});

test("trend page: a sale waits for a busy check, can be cancelled, and otherwise goes ahead", async () => {
  reset(holding);
  const t = desk();
  const p = await page(t);
  let lock = acquireDatabaseLock(TREND_FILE);
  assert.equal((await p.act({ action: "sell-all", coin: "BTC", password: PASSWORD })).status, 202);
  await until(() => job(t.d)?.waiting === true);
  assert.equal((await p.act({ action: "sell-all", coin: "BTC", password: PASSWORD })).status, 409, "once");
  const { id } = job(t.d)!;
  assert.equal((await p.act({ action: "cancel", args: [String(id)] })).status, 202);
  await until(() => job(t.d) === null);
  lock.release();
  assert.match(outcome(t.d)!.problem!, /NOTHING WAS STOPPED OR SOLD/);
  assert.equal(loadTrend()!.stopped, null);
  assert.equal((await p.act({ action: "cancel", args: [String(id)] })).status, 409);

  lock = acquireDatabaseLock(TREND_FILE);
  await p.act({ action: "sell-all", coin: "BTC", password: PASSWORD });
  await until(() => job(t.d)?.waiting === true);
  lock.release();
  await until(() => job(t.d) === null);
  assert.equal(loadTrend()!.stopped, "you ran sell-all", "stopped although Binance is down");
  assert.match(outcome(t.d)!.problem!, /The next check tries again to sell it/);
});

test("trend page: a restart while a sale waits says on Telegram that nothing was sold", async () => {
  reset(holding);
  const t = desk();
  const lock = acquireDatabaseLock(TREND_FILE);
  t.d.command("sell-all", "BTC");
  await until(() => job(t.d)?.waiting === true);
  await t.d.stop();
  lock.release();
  assert.match(t.told.join("\n"), /service is restarting.*NOTHING WAS STOPPED OR SOLD/);
  assert.equal(loadTrend()!.stopped, null);
  assert.equal(t.d.command("sell-all", "BTC"), false, "a sale begun now would be cut off");
});

test("trend page: the same problem goes out once a day, not every 5 minutes", async () => {
  reset();
  writeFileSync(TREND_FILE, "{"); // damaged: the record itself cannot remember what was sent
  const t = desk({ now: Date.UTC(2026, 11, 24, 3, 20) });
  const problems = async (now: number): Promise<number> => {
    t.x.now = now;
    t.d.tick();
    await until(() => !(t.d.status()["check"] as { running: boolean }).running);
    return t.told.filter((m) => m.includes("PROBLEM")).length;
  };
  assert.equal(await problems(t.x.now), 1);
  assert.equal(await problems(t.x.now + 5 * 60_000), 1);
  assert.equal(await problems(t.x.now + DAY), 2);
  reset();
});

test("trend page: a failed check is shown, retried in 5 minutes and not pinged", async () => {
  reset(holding);
  const t = desk({ now: Date.UTC(2026, 11, 24, 3, 20) });
  const check = async () => {
    t.d.tick();
    await until(() => !(t.d.status()["check"] as { running: boolean }).running);
    return t.d.status()["check"] as { next: number; last: { problem: string | null } };
  };
  const failed = await check();
  assert.match(failed.last.problem!, /Binance is down/);
  assert.equal(failed.next, t.x.now + 5 * 60_000);
  assert.equal((t.d.status()["headline"] as { tone: string }).tone, "alarm");
  assert.equal(t.pings(), 0);
  reset(); // not started: the check has nothing to do, and the service is alive
  t.x.now = failed.next;
  const good = await check();
  assert.equal(good.last.problem, null);
  assert.equal(good.next, Date.UTC(2026, 11, 24, 4, 7));
  assert.equal(t.pings(), 1);
});

test("trend page: the daily message goes out once a day, also after a restart", async () => {
  reset();
  const store = new GridStore(":memory:");
  const run = async (now: number): Promise<number> => {
    const t = desk({ now, store });
    t.d.tick();
    await until(() => !(t.d.status()["check"] as { running: boolean }).running);
    return t.told.filter((m) => m.startsWith("BTC signal")).length;
  };
  const midnight = Date.UTC(2026, 11, 24);
  assert.equal(await run(midnight + 60_000), 0, "the daily candle may not be there yet");
  assert.equal(await run(midnight + 8 * 60_000), 1);
  assert.equal(await run(midnight + 9 * 60_000), 0);
  assert.equal(await run(midnight + DAY + 8 * 60_000), 1);
});

test("trend page: a failed daily check is told once, and the real signal still follows", async () => {
  reset();
  const t = desk({ now: Date.UTC(2026, 11, 24, 0, 8), pricesDown: true });
  const check = async (): Promise<string[]> => {
    t.d.tick();
    await until(() => !(t.d.status()["check"] as { running: boolean }).running);
    t.x.now += 5 * 60_000;
    return t.told.map((m) => m.split(/[(\n]/)[0]!.trim());
  };
  assert.deepEqual(await check(), ["BTC signal: CHECK FAILED"]);
  assert.equal((await check()).length, 1, "the same failure is not repeated");
  t.x.pricesDown = false;
  writeFileSync("tracks.json", "{"); // the signal is known again, the position check is not
  assert.deepEqual((await check()).slice(1), ["BTC signal: WAIT"]);
  assert.match(t.told.at(-1)!, /POSITION CHECK FAILED/);
  assert.equal((await check()).length, 2);
  reset();
  assert.equal((await check()).length, 3);
  assert.doesNotMatch(t.told.at(-1)!, /FAILED/);
  assert.equal((await check()).length, 3, "a good one ends the day");
});

test("trend page: after an IP ban it waits as long as Binance says, then works again", async () => {
  const x = { now: Date.UTC(2026, 11, 24, 3), status: 418, wait: "120" as string | null, calls: 0 };
  const rest = outlastBans(
    () =>
      new BinanceRest({
        useTestnet: false,
        apiKey: "k",
        apiSecret: "s",
        nowFn: () => x.now,
        fetchFn: async () => {
          x.calls++;
          return new Response("[]", { status: x.status, headers: x.wait ? { "retry-after": x.wait } : {} });
        },
      }),
    () => x.now,
  );
  const ask = () => rest.klines("BTCUSDT", "1d", 1);
  // Two at once: the one refused by the client itself must not lengthen the wait.
  const both = await Promise.allSettled([ask(), ask()]);
  for (const r of both)
    assert.match(String((r as PromiseRejectedResult).reason), /until 2026-12-24 03:02 UTC/);
  const { calls } = x;
  x.status = 200;
  x.now += 119_000;
  await assert.rejects(rest.signed("GET", "/api/v3/account"), /blocked/);
  assert.equal(x.calls, calls, "nothing is sent during the ban");
  x.now += 1_000;
  assert.deepEqual(await ask(), []);
  x.status = 418;
  x.wait = null;
  await assert.rejects(rest.exchangeInfo("BTCUSDT"), /until 2026-12-24 04:02 UTC/);
  x.status = 200;
  x.now += 3_600_000;
  assert.deepEqual(await rest.signed("GET", "/api/v3/account"), []);
});

test("trend page: a decimal comma is refused, never read as a larger amount", async () => {
  const js = readFileSync(join(web, "trend.js"), "utf8");
  const code = js.match(/const plainAmount = ([^;]+);/)![1]!;
  const plain = runInNewContext(code) as (s: string) => string;
  for (const [typed, sent] of [
    ["1,200.50", "1200.50"],
    ["1,234,567", "1234567"],
    ["50", "50"],
    ["20,50", "20,50"],
    ["97,5", "97,5"],
    ["1,2000", "1,2000"],
    ["1.200,50", "1.200,50"],
  ] as const) {
    assert.equal(plain(typed), sent);
  }
  reset();
  const p = await page(desk());
  const act = (action: string, ...args: string[]) => p.act({ action, args, password: PASSWORD });
  assert.equal((await act("record", "start", "700")).status, 200);
  for (const r of [await act("start", "20,50"), await act("record", "take", "97,50", "700")]) {
    assert.equal(r.status, 400);
    assert.match(r.error!, /plain amounts/);
  }
  assert.equal(loadTracks().log.length, 1);
  assert.equal(loadTrend(), null);
});

test("trend page: a hand-run grid and totals are recorded; bad amounts save nothing", async () => {
  reset();
  const p = await page(desk());
  const record = (...args: string[]) => p.act({ action: "record", args, password: PASSWORD });
  assert.equal((await record("open", "grid", "80000", "140,000", "75000")).status, 200);
  assert.equal(loadTracks().grid!.upper, 140_000);
  assert.equal((await record("start", "1000")).status, 200);
  const bad = await record("value", "1e9");
  assert.equal(bad.status, 400);
  assert.match(bad.error!, /plain amounts/);
  assert.equal((await record("open", "trend", "75000")).status, 400, "that track is automatic");
  assert.equal(loadTracks().log.length, 1);
  assert.equal((await p.act({ action: "start", coin: "BTC", args: ["-5"], password: PASSWORD })).status, 400);
});

test("trend page: a damaged record is an alarm, never 'not started'", async () => {
  reset();
  writeFileSync(TREND_FILE, "{");
  const s = desk().d.status();
  assert.equal((s["traders"] as { unreadable: boolean }[])[0]!.unreadable, true);
  assert.equal((s["headline"] as { title: string }).title, "Check Binance yourself");
  reset();
});

test("trend page: the shared limit stops the bots, and without its count the check fails", async () => {
  const old = { earned: -10, held: 5, from: 100, btc: 1, ended: true };
  const mine = { earned: 0, held: 0, from: 100, btc: 200_000, ended: false };
  const problem = (d: Desk) => (d.status().check as { last: { problem: string | null } }).last.problem;
  // Waiting to buy with 100 of its 100 USDT; an earlier bot lost 10. BTC is at 100,000.
  reset(idle);
  saveTotal({ since: 1, bots: { "ETH-0": old, "BTC-1": mine }, log: [] });
  const { d, told, pings } = desk({ now: Date.UTC(2026, 11, 25, 12) });
  d.d.rest.signed = async () => ({ balances: [{ asset: "USDT", free: "100", locked: "0" }] });
  d.d.rest.exchangeInfo = async () => ({
    symbols: [
      {
        symbol: "BTCUSDT",
        status: "TRADING",
        orderTypes: ["MARKET", "STOP_LOSS"],
        quoteOrderQtyMarketAllowed: true,
        filters: [
          { filterType: "PRICE_FILTER", tickSize: "0.01", minPrice: "0.01", maxPrice: "1000000" },
          { filterType: "LOT_SIZE", stepSize: "0.00001", minQty: "0.00001", maxQty: "9000" },
          { filterType: "NOTIONAL", minNotional: "5" },
        ],
      },
    ],
  });
  const check = async () => {
    assert.equal(d.check(), true);
    await until(() => !(d.status().check as { running: boolean }).running);
  };
  await check();
  assert.equal(problem(d), null);
  assert.equal(pings(), 1);
  assert.ok(told.some((t) => t.includes("Together the bots lost 10 USDT since 1970-01-01")));
  await d.refresh();
  const total = d.status().total as Record<string, unknown>;
  assert.deepEqual([total.earned, total.held, total.inBots], [-10, -45, 100]);
  assert.equal((total.points as unknown[]).length, 2, "the check and now");

  assert.deepEqual(d.status().limit, { at: 40, down: 0 });
  saveTrend({ ...idle, cash: 60 });
  await check();
  assert.match(loadTrend()!.stopped!, /all bots together reached their loss limit of -40%/);
  assert.ok(told.some((t) => t.includes("all bots together")));

  reset({ ...idle, startedAt: Date.now() + 1 }); // later than that limit
  writeFileSync("bots.json", "{");
  await check();
  assert.match(problem(d)!, /bots\.json is damaged/);
  const warnings = () => told.filter((t) => t.startsWith("All bots: PROBLEM: the shared loss limit")).length;
  assert.equal(warnings(), 1);
  await check();
  assert.equal(warnings(), 1, "once a day");
  assert.equal(pings(), 2, "no ping while the shared limit does not work");
  assert.match((d.status().total as { error: string }).error, /is damaged/);
  assert.equal(loadTrend()!.stopped, null);
  assert.deepEqual(d.status().limit, { at: 40, down: 0 }, "the limit does not need the count");
  writeFileSync("trend-ETH.json", "{");
  assert.deepEqual(d.status().limit, { at: null, down: null }, "unknown is not zero");
  reset({ ...holding, stopped: "you ran sell-all" });
  assert.equal(d.status().limit, null, "it does not run, although it still holds BTC");
  reset();
  assert.equal(d.status().limit, null);
});

test("trend page: a pause survives a sale that was cancelled, and never follows one that was not", async () => {
  const both = async (cancel: boolean) => {
    reset(idle);
    const { d } = desk();
    const waiting = () => (d.status().jobs as { asset: string; id: number }[]).length;
    const lock = acquireDatabaseLock(TREND_FILE);
    assert.equal(d.command("pause", "BTC"), true);
    assert.equal(d.command("start", "ETH", 50), true);
    assert.equal(d.sellEverything(), true);
    await until(() => waiting() === 2);
    assert.equal(job(d, "ETH"), null, "a start gives way at once");
    if (cancel) {
      assert.equal(d.cancel(job(d, "")!.id as number), true);
      await until(() => waiting() === 1);
      assert.match(outcome(d, "")!.problem!, /NOTHING WAS STOPPED OR SOLD\. ETH: start was cancelled too\.$/);
    }
    lock.release();
    await until(() => waiting() === 0);
    return loadTrend()!;
  };
  const kept = await both(true);
  assert.deepEqual([kept.paused, kept.stopped], [true, null]);
  assert.equal((await both(false)).stopped, "you ran sell-all");
  reset();
});

test("trend page: a sale that never gets its turn says which start it cancelled", async () => {
  reset(idle);
  const { d, told } = desk();
  const lock = acquireDatabaseLock(TREND_FILE);
  assert.equal(d.command("start", "ETH", 50), true);
  assert.equal(d.sellEverything(), true);
  await until(() => job(d, "ETH") === null);
  rmSync(lock.lockPath);
  mkdirSync(lock.lockPath); // now the lock cannot be opened at all
  await until(() => job(d, "") === null);
  lock.release();
  rmSync(lock.lockPath, { recursive: true });
  assert.match(outcome(d, "")!.problem!, /^NOTHING WAS STOPPED OR SOLD.*ETH: start was cancelled too\.$/);
  assert.match(told.at(-1)!, /^Sell everything: NOTHING.*ETH: start was cancelled too\.$/);
  reset();
});

test("trend page: the headline names the most urgent thing", () => {
  const title = (s: TrendState, problem: string | null = null) => headline(s, null, problem, 1000).title;
  assert.equal(title({ ...holding, asset: "ETH" }), "Holding ETH");
  assert.equal(title(idle), "Waiting to buy");
  assert.equal(title(holding), "Holding BTC");
  assert.equal(title({ ...holding, stop: null }, "x"), "Your BTC has no stop-loss");
  assert.equal(title(holding, "x"), "The last check failed");
  assert.equal(title({ ...holding, stopped: "x" }), "Stopped, but still holding BTC");
  assert.equal(title({ ...idle, stopped: "x", paused: true }), "Stopped");
  assert.equal(title({ ...idle, paused: true }), "New buys are paused");
  assert.equal(title({ ...idle, waitUntil: 2000 }), "Waiting after a stop-loss");
  const signal = {
    signal: "START",
    day: "2026-12-23",
    close: 2,
    average: 1,
    firstCloseAbove: false,
  } as const;
  assert.equal(headline(idle, signal, null, 0).title, "Buying at the next check");
  assert.equal(headline({ ...idle, boughtDay: signal.day }, signal, null, 0).title, "Waiting to buy");
});

test("trend page: check times, chart averages and the watchdog address", () => {
  const hour = 3_600_000;
  assert.equal(nextCheck(10 * hour), 10 * hour + 7 * 60_000);
  assert.equal(nextCheck(10 * hour + 7 * 60_000), 11 * hour + 7 * 60_000);
  const candles = Array.from({ length: 52 }, (_, i) => ({
    openTime: i * DAY,
    open: 0,
    high: 0,
    low: 0,
    close: i,
    volume: 0,
  }));
  const points = chartPoints(candles);
  assert.deepEqual(
    points.map((x) => [x.close, x.average]),
    [
      [49, 24.5],
      [50, 25.5],
      [51, 26.5],
    ],
  );
  assert.equal(watchdogPing(" "), null);
  assert.throws(() => watchdogPing("http://example.com/x"), /https/);
});

test("trend page: its files fit the strict CSP and each other", () => {
  const read = (f: string) => readFileSync(join(web, f), "utf8");
  const html = read("trend.html");
  const js = read("trend.js");
  assert.doesNotMatch(html, /\sstyle=|<style|\son\w+=|<script>/);
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of js.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.has(id), `#${id} is not on the page`);
});

test("trend page: the opening line with several coins", () => {
  const head = (s: TrendState) => ({
    asset: s.asset,
    ...headline(s, null, null, 0),
    over: s.stopped !== null && s.stopAt === null,
  });
  const eth = { ...holding, asset: "ETH" };
  const old = { ...idle, asset: "ADA", stopped: "you ran sell-all" };
  assert.equal(overview([], null).title, "Not started");
  assert.equal(overview([], "x").title, "The last check failed");
  assert.equal(overview([head(old)], null).title, "Stopped");
  assert.equal(overview([head(old), head(eth)], null).title, "Holding ETH", "an old stop is no news");
  assert.equal(overview([head(old), head({ ...old, asset: "XRP" })], null).title, "Everything is stopped");
  const both = overview([head(idle), head(eth)], null);
  assert.equal(both.title, "Trading 2 coins");
  assert.equal(both.detail, "BTC: Waiting to buy.\nETH: Holding ETH.");
  assert.equal(overview([head(idle), head({ ...eth, stop: null })], "x").title, "Your ETH has no stop-loss");
  assert.equal(
    overview([head(eth), head({ ...idle, paused: true })], null).title,
    "BTC: New buys are paused",
  );
});

test("trend page: coins are checked and reported apart; selling everything leaves none out", async () => {
  reset(holding);
  saveTrend({ ...holding, asset: "ETH" });
  saveTrend({ ...idle, asset: "SOL" });
  const t = desk({ now: Date.UTC(2026, 11, 24, 3, 20) });
  const p = await page(t);
  t.d.tick();
  await until(() => !(t.d.status()["check"] as { running: boolean }).running);
  const problems = t.told.filter((m) => m.includes("PROBLEM"));
  assert.deepEqual(problems.map((m) => m.split(":")[0]).sort(), [
    "Trend trader BTC",
    "Trend trader ETH",
    "Trend trader SOL",
  ]);

  // Something else has its turn, and a pause and a start are waiting for theirs.
  const busy = acquireDatabaseLock(TREND_FILE);
  assert.equal((await p.act({ action: "pause", coin: "ETH" })).status, 202);
  const start = { action: "start", coin: "BTC", args: ["50"], password: PASSWORD };
  assert.equal((await p.act(start)).status, 202);
  await until(() => job(t.d)?.waiting === true && job(t.d, "ETH")?.waiting === true);
  assert.equal((await p.act({ action: "sell-all", password: PASSWORD })).status, 202);
  assert.equal((await p.act({ action: "sell-all", password: PASSWORD })).status, 409, "already on its way");
  assert.equal(job(t.d, "")!.command, "sell-all");
  await until(() => job(t.d) === null); // nothing has let go of the lock yet
  assert.equal(job(t.d, "ETH")!.command, "pause", "a pause waits on: the sale can still be cancelled");
  busy.release();
  await until(() => job(t.d, "") === null && job(t.d) === null && job(t.d, "ETH") === null);
  for (const asset of ["BTC", "ETH", "SOL"]) {
    assert.equal(loadTrend(asset)!.stopped, "you ran sell-all", asset);
    assert.match(outcome(t.d, asset)!.problem!, /The next check tries again to sell it/, asset);
  }
  assert.equal((await p.act({ action: "pause", coin: "DOGE" })).status, 400, "never started");
  assert.equal((await p.act({ action: "pause", coin: "../x" })).status, 400);
  reset();
});

test("trend page: a sold coin that Binance removed fails no check, and old failures leave the page", async () => {
  reset({ ...idle, asset: "SOL", stopped: "you ran sell-all", cash: 90 });
  const t = desk({ now: Date.UTC(2026, 11, 24, 3, 20) });
  t.d.tick();
  await until(() => !(t.d.status()["check"] as { running: boolean }).running);
  const { last } = t.d.status()["check"] as { last: { problem: string | null } };
  assert.equal(last.problem, null);
  assert.equal(t.pings(), 1);
  t.d.command("start", "BTC", 50);
  await until(() => job(t.d) === null);
  assert.match(outcome(t.d)!.problem!, /Binance is down/);
  t.x.now += 61 * 60_000;
  assert.equal(outcome(t.d), null);
  reset();
});

test("trend page: a failing database or folder is a failed check, never the end of the service", async () => {
  reset();
  const t = desk({ now: Date.UTC(2026, 11, 24, 3, 20) });
  const getMeta = t.store.getMeta.bind(t.store);
  t.store.getMeta = () => {
    throw new Error("disk I/O error");
  };
  t.d.tick();
  await new Promise((r) => setTimeout(r, 50));
  t.store.getMeta = getMeta;
  const { last } = t.d.status()["check"] as { last: { problem: string } };
  assert.match(last.problem, /disk I\/O error/);
  assert.match(String((t.d.status()["coins"] as { problem: string }).problem), /disk I\/O error/);
  reset();
});

test("trend page: the list and the AI's view are made once a day and only inform", async () => {
  reset();
  const store = new GridStore(":memory:");
  let calls = 0;
  let fail = true;
  const analyse: DeskDeps["analyse"] = async (coins) => {
    calls++;
    if (fail) throw new Error("HTTP 500");
    return { summary: "Quiet.", picks: [{ coin: coins[1]!.coin, why: "w", risk: "r" }] };
  };
  const now = Date.UTC(2026, 11, 24, 3, 20);
  const t = desk({ now, store, analyse });
  type Coins = Record<string, unknown> & { list: { coin: string }[]; busy: boolean };
  const coins = (d = t.d) => d.status()["coins"] as Coins;
  const scan = async () => {
    t.d.scan();
    await until(() => !coins().busy);
  };
  const p = await page(t);
  const start = (coin: string) => p.act({ action: "start", coin, args: ["50"], password: PASSWORD });
  assert.equal((await start("SOL")).status, 400, "not on a list yet");
  await scan();
  assert.deepEqual(
    coins().list.map((c) => c.coin),
    ["BTC", "SOL"],
    "a stablecoin is no choice",
  );
  assert.equal(coins()["aiProblem"], "HTTP 500");
  assert.equal(coins()["problem"], null);
  for (let i = 0; i < 5; i++) await scan();
  assert.equal(calls, 3, "a failing call is not paid for all day");
  assert.equal(t.told.length, 0, "and nobody is woken for it");
  fail = false;
  t.x.now += DAY;
  await scan();
  await scan();
  assert.equal(calls, 4);
  const again = desk({ now: t.x.now, store, analyse });
  again.d.scan();
  assert.equal(coins(again.d).busy, false, "a restart does not pay again");
  assert.equal(coins(again.d)["picks"], 1);
  assert.deepEqual(trendAssets(), [], "a pick starts nothing");
  assert.equal((await start("SOL")).status, 202);
  await until(() => job(t.d, "SOL") === null);
  assert.equal((await start("DOGE")).status, 400);
  // Without Binance the old list stays, and says so.
  t.x.now += DAY;
  t.x.pricesDown = true;
  await scan();
  assert.match(String(coins()["problem"]), /Binance is down/);
  assert.equal(coins().list.length, 2);
  // 31 days after the pick it is compared with BTC.
  t.x.pricesDown = false;
  t.x.now += 40 * DAY;
  await scan();
  assert.deepEqual(coins()["score"], { picks: 1, coin: 0, btc: 0 });
  reset();
});
