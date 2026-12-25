import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { BinanceApiError, type RequestParams } from "./binanceRest.js";
import { allCounted, count, loadTotal, pointOf, sharedLimit, withPoint, type Total } from "./botTotal.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import {
  checkStart,
  checkTotal,
  runCommand,
  sellEverything,
  takeTurn,
  Trend,
  type CommandDeps,
} from "./trend.js";
import {
  activeAssets,
  formatTrend,
  formatTrends,
  loadTrend,
  saveTrend,
  trendAssets,
  type TrendState,
} from "./trendState.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 24, 0, 5);
const idleBot: TrendState = {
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
const refuse = (code: number, msg: string, status = 400) =>
  new BinanceApiError(status, code, msg, "/api/v3/order");

interface FakeOrder {
  orderId: number;
  clientOrderId: string;
  status: string;
  side: string;
  type: string;
  origQty: number;
  executedQty: string;
  trades: { qty: string; quoteQty: string; commission: string; commissionAsset: string }[];
}

/** A small Binance: balances, market orders, one kind of resting order, 0.1% fee in the received coin. */
class Exchange {
  constructor(readonly asset = "BTC") {}
  now = T0;
  price = 100_000;
  /** Whether the last closed days are above the average. */
  up = true;
  usdt = { free: 1000, locked: 0 };
  btc = { free: 0, locked: 0 };
  orders: FakeOrder[] = [];
  /** Runs before a placement: throw to refuse it; return "lost" to place it but lose the answer. */
  onPlace: (p: RequestParams) => "lost" | void = () => {};
  key: Record<string, boolean> = {
    enableWithdrawals: false,
    ipRestrict: true,
    enableReading: true,
    enableSpotAndMarginTrading: true,
    enableMargin: false,
    enableFutures: false,
    enableVanillaOptions: false,
    permitsUniversalTransfer: false,
    enableInternalTransfer: false,
    enableFixApiTrade: false, // a field the shared credential check does not know
  };
  klinesFail = false;

  fill(o: FakeOrder, qty: number, price: number): void {
    const buy = o.side === "BUY";
    const quote = qty * price;
    const from = o.type === "STOP_LOSS" ? "locked" : "free";
    if (buy) {
      this.usdt.free -= quote;
      this.btc.free += qty * 0.999;
    } else {
      this.btc[from] -= qty;
      this.usdt.free += quote * 0.999;
    }
    o.executedQty = String(Number(o.executedQty) + qty);
    o.trades.push({
      qty: String(qty),
      quoteQty: String(quote),
      commission: String((buy ? qty : quote) * 0.001),
      commissionAsset: buy ? this.asset : "USDT",
    });
  }
  resting = () => this.orders.filter((o) => o.status === "NEW");
  placed = (side: string, type = "MARKET") => this.orders.filter((o) => o.side === side && o.type === type);
  triggerStop(): void {
    const o = this.resting()[0]!;
    this.fill(o, o.origQty, this.price);
    o.status = "FILLED";
  }

  exchangeInfo = async (): Promise<unknown> => ({
    symbols: [
      {
        symbol: `${this.asset}USDT`,
        status: "TRADING",
        orderTypes: ["LIMIT", "MARKET", "STOP_LOSS"],
        quoteOrderQtyMarketAllowed: true,
        filters: [
          { filterType: "PRICE_FILTER", tickSize: "0.01", minPrice: "0.01", maxPrice: "1000000" },
          { filterType: "LOT_SIZE", stepSize: "0.00001", minQty: "0.00001", maxQty: "9000" },
          { filterType: "NOTIONAL", minNotional: "5" },
        ],
      },
    ],
  });

  klines = async (_s: string, interval: string): Promise<unknown> => {
    if (this.klinesFail) throw new BinanceApiError(0, null, "network error", "/api/v3/klines");
    if (interval === "1m") return [[this.now, "1", "1", "1", String(this.price)]];
    const today = Math.floor(this.now / DAY) * DAY;
    return Array.from({ length: 53 }, (_, i) => {
      const close = i === 52 ? this.price : i >= 49 ? (this.up ? 110 : 90) : 100;
      return [today - (52 - i) * DAY, "1", "1", "1", String(close)];
    });
  };

  signed = async (method: string, path: string, p: RequestParams = {}): Promise<unknown> => {
    if (/order|myTrades/i.test(path)) assert.equal(p["symbol"], `${this.asset}USDT`);
    if (path === "/sapi/v1/account/apiRestrictions") return this.key;
    if (path === "/api/v3/order/test") return {};
    if (path === "/api/v3/account") {
      const row = (asset: string, b: { free: number; locked: number }) => ({
        asset,
        free: b.free.toFixed(8),
        locked: b.locked.toFixed(8),
      });
      return { balances: [row("USDT", this.usdt), row(this.asset, this.btc)] };
    }
    if (path === "/api/v3/openOrders") return this.resting();
    if (path === "/api/v3/myTrades") return this.orders.find((o) => o.orderId === p["orderId"])!.trades;
    assert.equal(path, "/api/v3/order");
    if (method === "POST") {
      const answer = this.onPlace(p);
      const o: FakeOrder = {
        orderId: this.orders.length + 1,
        clientOrderId: String(p["newClientOrderId"]),
        status: "NEW",
        side: String(p["side"]),
        type: String(p["type"]),
        origQty: Number(p["quantity"] ?? 0),
        executedQty: "0",
        trades: [],
      };
      if (o.side === "SELL" && o.origQty > this.btc.free + 1e-9) {
        throw refuse(-2010, "Account has insufficient balance for requested action.");
      }
      this.orders.push(o);
      if (o.type === "MARKET") {
        const qty =
          o.side === "BUY" ? Math.floor((Number(p["quoteOrderQty"]) / this.price) * 1e5) / 1e5 : o.origQty;
        this.fill(o, qty, this.price);
        o.status = "FILLED";
      } else {
        this.btc.free -= o.origQty;
        this.btc.locked += o.origQty;
      }
      if (answer === "lost") throw new BinanceApiError(0, null, "outcome unknown", path);
      return o;
    }
    const found = this.orders.find((o) => o.clientOrderId === p["origClientOrderId"]);
    if (!found) throw refuse(-2013, "Order does not exist.");
    if (method === "DELETE") {
      if (found.status !== "NEW") throw refuse(-2011, "Unknown order sent.");
      found.status = "CANCELED";
      const left = found.origQty - Number(found.executedQty);
      this.btc.locked -= left;
      this.btc.free += left;
    }
    return found;
  };
}

async function setup(money = 500, asset = "BTC", dip = false) {
  const x = new Exchange(asset);
  let saved: TrendState = await checkStart(x, asset, null, money, 0, x.now, dip);
  const said: string[] = [];
  /** A fresh object from the saved record each time, as a new process would be. */
  const load = () =>
    new Trend(
      {
        rest: x,
        save: (s) => (saved = structuredClone(s)),
        say: (t) => said.push(t),
        now: () => x.now,
        sleep: async (ms) => void (x.now += ms),
      },
      structuredClone(saved),
    );
  return {
    x,
    said,
    state: () => saved,
    pause: (paused: boolean) => void (saved = { ...saved, paused }),
    run: async (hours = 1) => {
      x.now += hours * 3_600_000;
      await load().run();
    },
    sellAll: () => {
      const trend = load();
      trend.stop("you ran sell-all");
      return trend.sellAll();
    },
  };
}

test("dip buyer: five equal buys at most, each 4% lower, always under one stop-loss for all of it", async () => {
  const t = await setup(500, "BTC", true);
  const covered = () => {
    assert.equal(t.x.resting().length, 1);
    assert.equal(t.x.resting()[0]!.origQty, Math.floor(t.state().coin * 1e5 + 1e-6) / 1e5);
    assert.equal(t.state().stopAt, 75_000, "the stop-loss price stays where the first buy put it");
  };
  await t.run();
  covered();
  for (const [price, buys] of [
    [97_000, 1],
    [96_000, 2],
    [96_000, 2],
    [120_000, 2],
    [92_000, 3],
    [88_000, 4],
    [84_000, 5],
    [80_000, 5],
  ] as const) {
    t.x.price = price;
    await t.run();
    assert.equal(t.x.placed("BUY").length, buys, `at ${price}`);
    covered();
  }
  const spent = t.x.placed("BUY").map((o) => Number(o.trades[0]!.quoteQty));
  assert.ok(
    spent.every((q) => q <= 100 && q > 98),
    "equal parts, never a bigger one",
  );
  assert.ok(t.state().cash >= 0 && Math.abs(t.state().cash - (t.x.usdt.free - 500)) < 0.01);
  t.x.up = false;
  await t.run();
  assert.equal(t.state().stopAt, null);
  assert.equal(t.x.resting().length, 0);
  assert.equal(t.x.placed("SELL").length, 1, "all of it is sold at once");
  t.x.up = true;
  await t.run(24);
  assert.deepEqual(t.state().dip!.buys, 1, "the next round begins again with one part");
  assert.ok(t.state().dip!.part < 100);
});

test("dip buyer: pause, a stop-loss sale and too little money allow no further buy", async () => {
  await assert.rejects(setup(49, "BTC", true), /at least 50 USDT/);
  await assert.rejects(setup(500, "BNB", true), /cannot trade BNB/);
  const t = await setup(500, "BTC", true);
  await t.run();
  t.x.price = 95_000;
  t.pause(true);
  await t.run();
  assert.equal(t.x.placed("BUY").length, 1);
  t.pause(false);
  t.x.price = 74_000;
  t.x.triggerStop();
  await t.run();
  assert.equal(t.x.placed("BUY").length, 1);
  assert.equal(t.state().stopAt, null);
  assert.ok(t.state().waitUntil > t.x.now);
});

test("dip buyer: a stop-loss that could not grow after a buy is replaced at the next run", async () => {
  for (const answer of ["refused", "lost"] as const) {
    const t = await setup(500, "BTC", true);
    await t.run();
    t.x.price = 95_000;
    let broken = true;
    t.x.onPlace = (p) => {
      if (p["type"] !== "STOP_LOSS" || !broken) return;
      if (answer === "lost") return "lost";
      throw refuse(-1013, "Filter failure");
    };
    if (answer === "refused") await assert.rejects(t.run(), /NO STOP-LOSS IS SET/);
    else await t.run();
    broken = false;
    await t.run();
    assert.equal(t.x.placed("BUY").length, 2, "the buy is not repeated");
    assert.equal(t.x.resting().length, 1);
    assert.ok(Math.abs(t.x.resting()[0]!.origQty - t.state().coin) < 1.1e-5);
  }
});

test("dip buyer: the old stop-loss sells while the second buy is made; the rest is sold too", async () => {
  const t = await setup(500, "BTC", true);
  await t.run();
  t.x.price = 95_000;
  t.x.onPlace = (p) => {
    if (p["side"] !== "BUY") return;
    t.x.onPlace = () => {};
    const o = t.x.resting()[0]!;
    t.x.fill(o, o.origQty, 74_900);
    o.status = "FILLED";
  };
  t.x.price = 95_000;
  await t.run();
  t.x.price = 74_000;
  if (t.x.resting().length > 0) t.x.triggerStop();
  await t.run();
  assert.equal(t.state().stopAt, null);
  assert.ok(t.x.btc.free + t.x.btc.locked < 5e-5, "nothing is left without protection");
  assert.ok(Math.abs(t.state().cash - (t.x.usdt.free - 500)) < 0.01);
});

test("trend: buys once on the signal, protects it, and sells only its own BTC on CLOSE", async () => {
  const t = await setup();
  t.x.btc.free = 0.5; // the operator's own BTC
  for (let i = 0; i < 5; i++) await t.run();
  assert.equal(t.x.placed("BUY").length, 1);
  assert.ok(Math.abs(t.x.usdt.free - 500) < 1.01, "never more than the 500 it was given");
  assert.deepEqual(
    t.x.resting().map((o) => [o.type, o.origQty]),
    [["STOP_LOSS", 0.00499]],
  );
  assert.equal(t.state().stopAt, 75_000);
  t.x.up = false;
  t.x.price = 120_000;
  for (let i = 0; i < 3; i++) await t.run();
  assert.equal(t.x.placed("SELL").length, 1);
  assert.equal(t.x.resting().length, 0);
  assert.ok(t.x.btc.free >= 0.5 && t.x.btc.free < 0.50001, "the operator's BTC is untouched");
  assert.ok(Math.abs(t.state().cash - (t.x.usdt.free - 500)) < 0.01, "the record matches the account");
  assert.match(t.said.join("\n"), /Bought[^]*stop-loss at 75,000 is on Binance[^]*Sold/);
});

test("trend: a lost answer or a crash never leads to a second order", async () => {
  const t = await setup();
  t.x.onPlace = (p) => (p["side"] === "BUY" ? "lost" : undefined);
  await t.run();
  await t.run();
  assert.equal(t.x.placed("BUY").length, 1);
  assert.equal(t.x.resting().length, 1);

  // Sent, but Binance does not show it for a while: wait, then book it.
  const u = await setup();
  const signed = u.x.signed;
  let hidden = true;
  u.x.signed = async (m, path, p = {}) => {
    if (hidden && m === "GET" && path === "/api/v3/order") throw refuse(-2013, "Order does not exist.");
    return signed(m, path, p);
  };
  await assert.rejects(u.run(), /not known yet/);
  assert.notEqual(u.state().pending, null);
  hidden = false;
  await u.run();
  assert.equal(u.x.placed("BUY").length, 1);
  assert.equal(u.x.resting().length, 1, "and it is protected");
  assert.equal(u.state().pending, null);
});

test("trend: a refused order is tried again; one that never arrived too", async () => {
  for (const error of [
    refuse(-2010, "Account has insufficient balance for requested action."),
    refuse(-1013, "Filter failure: NOTIONAL"),
    new BinanceApiError(0, null, "network error", "/api/v3/order"),
  ]) {
    const t = await setup();
    t.x.onPlace = () => {
      throw error;
    };
    await assert.rejects(t.run());
    assert.equal(t.x.orders.length, 0);
    t.x.onPlace = () => {};
    await t.run();
    assert.equal(t.x.placed("BUY").length, 1);
  }
});

test("trend: the stop-loss sells, waits 7 days, and then follows the signal again", async () => {
  const t = await setup();
  await t.run();
  t.x.price = 74_900;
  t.x.triggerStop();
  await t.run();
  assert.equal(t.state().stopAt, null);
  assert.match(t.said.join("\n"), /That was the stop-loss/);
  const again = await checkStart(t.x, "BTC", t.state(), 500, 0, t.x.now);
  assert.equal(again.waitUntil, t.state().waitUntil, "a new start keeps the wait");
  await t.run(24 * 7 - 1);
  assert.equal(t.x.placed("BUY").length, 1);
  await t.run(2);
  assert.equal(t.x.placed("BUY").length, 2);
});

test("trend: a stop-loss that vanished is put back; a price already through it is sold", async () => {
  const t = await setup();
  await t.run();
  const cancel = () =>
    t.x.signed("DELETE", "/api/v3/order", {
      symbol: "BTCUSDT",
      origClientOrderId: t.x.resting()[0]!.clientOrderId,
    });
  await cancel();
  await t.run();
  assert.equal(t.x.resting().length, 1);
  await cancel();
  t.x.price = 70_000;
  await t.run();
  assert.equal(t.x.placed("SELL").length, 1);
  assert.ok(t.state().waitUntil > t.x.now + 6 * DAY, "counts as a stop-loss");
});

test("trend: failing to protect the BTC is loud, and a lost stop answer does not place two", async () => {
  const t = await setup();
  t.x.onPlace = (p) => {
    if (p["type"] === "STOP_LOSS") throw refuse(-1013, "Filter failure: X");
  };
  await assert.rejects(t.run(), /NO STOP-LOSS IS SET/);
  t.x.klinesFail = true;
  t.x.onPlace = (p) => (p["type"] === "STOP_LOSS" ? "lost" : undefined);
  await assert.rejects(t.run(), /network error/);
  assert.equal(t.x.resting().length, 1, "protected even without a signal");
  t.x.klinesFail = false;
  await t.run();
  assert.equal(t.x.placed("SELL", "STOP_LOSS").length, 1);
});

test("trend: a refused sale puts the stop-loss back", async () => {
  const t = await setup();
  await t.run();
  t.x.up = false;
  t.x.onPlace = (p) => {
    if (p["type"] === "MARKET") throw refuse(-2010, "This action is disabled on this account.");
  };
  await assert.rejects(t.run(), /disabled/);
  assert.equal(t.x.resting().length, 1);
  t.x.onPlace = () => {};
  await t.run();
  assert.equal(t.state().stopAt, null);
});

test("trend: BTC left over from a partial sale gets its stop-loss back at once", async () => {
  for (const part of [0, 0.002]) {
    const t = await setup();
    await t.run();
    t.x.up = false;
    const fill = t.x.fill.bind(t.x);
    let fills = part > 0 ? 1 : 0;
    t.x.fill = (o, _qty, price) => (fills-- > 0 ? fill(o, part, price) : undefined);
    await assert.rejects(t.run(), /still unsold/);
    assert.deepEqual(
      t.x.resting().map((o) => o.origQty),
      [part > 0 ? 0.00299 : 0.00499],
    );
    t.x.fill = fill;
    await t.run();
    assert.equal(t.state().stopAt, null);
    assert.equal(t.x.resting().length, 0);
  }
});

/** Make the next matching requests fail, as a dropped connection or a slow Binance would. */
function failing(
  x: Exchange,
  match: (method: string, path: string, p: RequestParams) => boolean,
  times: number,
) {
  const signed = x.signed;
  x.signed = async (method, path, p = {}) => {
    if (times > 0 && match(method, path, p)) {
      times -= 1;
      throw new BinanceApiError(0, null, "network error", path);
    }
    return signed(method, path, p);
  };
}

test("trend: a slow or failing answer after a buy does not leave the BTC without a stop-loss", async () => {
  for (const path of ["/api/v3/order", "/api/v3/myTrades", "/api/v3/openOrders"]) {
    const t = await setup();
    failing(t.x, (m, p) => m === "GET" && p === path, 8);
    await t.run();
    assert.equal(t.x.resting().length, 1, path);
    assert.equal(t.x.placed("BUY").length, 1);
  }
  // Binance lists the trade late.
  const u = await setup();
  const signed = u.x.signed;
  let late = 8;
  u.x.signed = async (m, path, p = {}) =>
    path === "/api/v3/myTrades" && late-- > 0 ? [] : signed(m, path, p);
  await u.run();
  assert.equal(u.x.resting().length, 1);
});

test("trend: a lost request during a sale ends sold or protected, in the same run", async () => {
  const cases: [string, (m: string, path: string, p: RequestParams) => boolean][] = [
    ["the cancel", (m) => m === "DELETE"],
    ["reading the stop", (m, path) => m === "GET" && path === "/api/v3/order"],
    ["the sale", (m, _p, p) => m === "POST" && p["type"] === "MARKET"],
    ["its trades", (_m, path) => path === "/api/v3/myTrades"],
  ];
  for (const [name, match] of cases) {
    for (const times of [1, 8]) {
      const t = await setup();
      await t.run();
      t.x.up = false;
      // Only from the cancel on: before it, the stop-loss is still resting.
      const signed = t.x.signed;
      let armed = false;
      t.x.signed = async (m, path, p = {}) => {
        if (m === "DELETE" && !armed) {
          armed = true;
          failing(t.x, match, times);
          return t.x.signed(m, path, p);
        }
        return signed(m, path, p);
      };
      const before = t.x.now;
      await t.run().catch(() => {});
      assert.ok(t.x.now - before < 3_600_000 + 15 * 60_000, "well before the next run");
      const sold = t.state().stopAt === null;
      assert.ok(sold || t.x.resting().length === 1, `${name}, ${times} times`);
      assert.equal(t.state().pending, null, name);
      t.x.signed = signed;
      await t.run();
      assert.equal(t.state().stopAt, null, "sold by the next run at the latest");
      assert.ok(Math.abs(t.x.btc.free + t.x.btc.locked) < 1e-5);
    }
  }
});

test("trend: a stop-loss that sold part before the cancel is booked, and the rest sold", async () => {
  const t = await setup();
  await t.run();
  const stop = t.x.resting()[0]!;
  t.x.up = false;
  const signed = t.x.signed;
  t.x.signed = async (m, path, p = {}) => {
    if (m === "DELETE") t.x.fill(stop, 0.002, 90_000);
    return signed(m, path, p);
  };
  await t.run();
  assert.equal(t.x.placed("SELL")[0]!.origQty, 0.00299);
  assert.equal(t.state().stopAt, null);
  assert.ok(Math.abs(t.state().cash - (t.x.usdt.free - 500)) < 0.01);
});

test("trend: the loss limit and sell-all sell and end it; missing BTC ends it too", async () => {
  const t = await setup();
  await t.run();
  await t.sellAll();
  assert.equal(t.x.resting().length, 0);
  await t.run(48);
  assert.equal(t.x.placed("BUY").length, 1, "stays stopped");
  assert.match(formatTrend(t.state(), t.x.now), /holds no BTC.*STOPPED: you ran sell-all/);

  // Binance is down when sell-all is run: it still stops, and the next run sells.
  const w = await setup();
  await w.run();
  const { exchangeInfo } = w.x;
  w.x.exchangeInfo = async () => {
    throw new BinanceApiError(503, null, "maintenance", "/api/v3/exchangeInfo");
  };
  await assert.rejects(w.sellAll(), /maintenance/);
  assert.equal(w.state().stopped, "you ran sell-all");
  w.x.exchangeInfo = exchangeInfo;
  await w.run();
  assert.equal(w.state().stopAt, null);

  const u = await setup();
  await u.run();
  u.x.price = 49_000; // jumped over the stop, which has not traded yet
  await u.run();
  assert.match(u.said.join("\n"), /LOSS LIMIT REACHED/);
  assert.equal(u.state().stopAt, null);
  await u.run(24 * 30);
  assert.equal(u.x.placed("BUY").length, 1);

  const v = await setup();
  await v.run();
  await v.x.signed("DELETE", "/api/v3/order", {
    symbol: "BTCUSDT",
    origClientOrderId: v.x.resting()[0]!.clientOrderId,
  });
  v.x.btc.free = 0;
  await v.run();
  assert.match(v.said.join("\n"), /sold or moved outside/);
  await v.run(48);
  assert.equal(v.x.placed("BUY").length, 1);
  assert.equal(v.x.placed("SELL").length, 0);
});

test("trend: it does not buy with less money than recorded, or in a WAIT", async () => {
  const t = await setup();
  t.x.usdt.free = 300;
  await assert.rejects(t.run(), /only 300 USDT is free/);
  t.x.usdt.free = 1000;
  t.x.up = false;
  await t.run();
  assert.equal(t.x.orders.length, 0);
});

test("trend: start refuses an unsafe key, too little money or an open position", async () => {
  const t = await setup();
  const start = (old: TrendState | null = null, money = 500, reserved = 0) =>
    checkStart(t.x, "BTC", old, money, reserved, T0);
  await assert.rejects(start(null, 19), /at least 20/);
  await assert.rejects(start(null, 5000), /only 1,000 USDT/);
  await assert.rejects(start(null, 500, 501), /only 1,000 USDT.*other coins may still spend 501/);
  for (const [name, value, message] of [
    ["enableWithdrawals", true, /withdrawals OFF/],
    ["ipRestrict", false, /IP address/],
    ["enableFutures", true, /turn off enableFutures/],
    ["permitsUniversalTransfer", true, /turn off permitsUniversalTransfer/],
    ["enableSomethingNew", true, /turn off enableSomethingNew/],
    ["enableSpotAndMarginTrading", false, /Spot trading/],
  ] as const) {
    const before = t.x.key;
    t.x.key = { ...before, [name]: value };
    await assert.rejects(start(), message);
    t.x.key = before;
  }
  await t.run();
  await assert.rejects(start(t.state()), /sell it first/);
  await assert.rejects(start(null, 100), /still open on Binance/, "even when its record was lost");
});

test("trend: commands wait for a busy hourly run; the run itself and real errors do not", async () => {
  const turn = async (command: string, busyFor: number, error = "database lock is already held for x") => {
    let tries = 0;
    const told: string[] = [];
    const acquire = () => {
      if (tries++ < busyFor) throw new Error(error);
      return "lock";
    };
    const got = await takeTurn(
      command,
      acquire,
      async () => {},
      (t) => told.push(t),
    ).catch((e: unknown) => (e as Error).message);
    return { got, tries, told };
  };
  const waited = await turn("sell-all", 400);
  assert.equal(waited.got, "lock");
  assert.equal(waited.told.length, 1);
  assert.match(waited.told[0]!, /NOTHING IS STOPPED YET/);
  assert.match((await turn("sell-all", Infinity)).got, /^NOTHING WAS STOPPED OR SOLD\. another/);
  const broken = await turn("sell-all", Infinity, "flock utility unavailable");
  assert.equal(broken.tries, 1);
  assert.match(broken.got, /^NOTHING WAS STOPPED OR SOLD\. cannot start/);
  const run = await turn("run", Infinity);
  assert.equal(run.tries, 1);
  assert.match(run.got, /^another command is running/);
  const pause = await turn("pause", 3);
  assert.equal(pause.got, "lock");
  assert.match(pause.told[0]!, /Nothing is changed yet/);
});

test("trend: Ctrl-C cancels a sell-all that is still waiting for its turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "trend-"));
  const lock = acquireDatabaseLock("trend.json", { cwd });
  const { state } = await setup();
  for (const [file, asset] of [
    ["trend.json", "BTC"],
    ["trend-ETH.json", "ETH"],
  ]) {
    writeFileSync(join(cwd, file!), JSON.stringify({ ...state(), asset }));
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL("./trend.js", import.meta.url)), "sell-all"], {
    cwd,
    env: {
      ...process.env,
      BINANCE_API_KEY: "k",
      BINANCE_API_SECRET: "s",
      TELEGRAM_BOT_TOKEN: "t",
      TELEGRAM_CHAT_ID: "c",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    let text = "";
    for await (const chunk of child.stderr) {
      if (!text.includes("Waiting") && String(chunk).includes("Waiting")) child.kill("SIGINT");
      text += String(chunk);
    }
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    assert.equal(child.exitCode, 130);
    assert.match(text, /Cancelled\. NOTHING WAS STOPPED OR SOLD/);
    assert.equal(JSON.parse(readFileSync(join(cwd, "trend-ETH.json"), "utf8")).stopped, null);
  } finally {
    child.kill("SIGKILL");
    lock.release();
  }
});

test("trend: another coin is bought, protected and sold under its own name", async () => {
  const t = await setup(500, "SOL");
  t.x.price = 0.0000123; // and a price far below a dollar keeps its digits
  t.x.exchangeInfo = async () => ({
    symbols: [
      {
        symbol: "SOLUSDT",
        status: "TRADING",
        orderTypes: ["MARKET", "STOP_LOSS"],
        quoteOrderQtyMarketAllowed: true,
        filters: [
          { filterType: "PRICE_FILTER", tickSize: "0.00000001", minPrice: "0.00000001", maxPrice: "1000" },
          { filterType: "LOT_SIZE", stepSize: "1.00", minQty: "1.00", maxQty: "9000000000" },
          { filterType: "NOTIONAL", minNotional: "5" },
        ],
      },
    ],
  });
  await t.run();
  assert.equal(t.state().asset, "SOL");
  assert.equal(t.state().stopAt, 0.00000922);
  assert.equal(t.x.resting().length, 1);
  assert.match(formatTrend(t.state(), t.x.now), /^holds [\d,.]+ SOL, stop-loss 0\.00000922/);
  t.x.up = false;
  await t.run();
  assert.equal(t.state().stopAt, null);
  assert.match(t.said.join("\n"), /Bought [\d.]+ SOL at 0\.0000123 for[^]*Sold [\d.]+ SOL at/);
  assert.doesNotMatch(t.said.join("\n"), /BTC/);
});

test("trend: what is left below one step is dust, also when that step is worth more than 5 USDT", async () => {
  const t = await setup(500, "SOL");
  t.x.price = 320;
  const { exchangeInfo } = t.x;
  t.x.exchangeInfo = async () =>
    JSON.parse(JSON.stringify(await exchangeInfo()).replace('"stepSize":"0.00001"', '"stepSize":"0.1"'));
  await t.run();
  assert.ok((t.state().coin % 0.1) * 320 > 5, "the rest of a step is worth more than the minimum order");
  t.x.up = false;
  await t.run();
  assert.equal(t.state().stopAt, null);
  assert.equal(t.x.placed("SELL").length, 1);
});

test("trend: records are kept per coin; a damaged or swapped one is refused, a missing one is null", async () => {
  const before = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), "trend-")));
  try {
    assert.equal(loadTrend("BTC"), null);
    assert.deepEqual(trendAssets(), []);
    for (const bad of ["", "null", "{}", "[]", '{"cash":1}']) {
      writeFileSync("trend.json", bad);
      assert.throws(() => loadTrend("BTC"), /damaged/, bad);
    }
    const state = (await setup(500, "ETH")).state();
    saveTrend(state);
    saveTrend({ ...state, asset: "ADA" });
    saveTrend({ ...state, asset: "BTC" });
    writeFileSync("trend-ETH.json.lock", "");
    assert.deepEqual(trendAssets(), ["BTC", "ADA", "ETH"]);
    assert.deepEqual(loadTrend("ETH"), state);
    const { asset: _, ...old } = state; // from before a coin could be chosen
    writeFileSync("trend.json", JSON.stringify(old));
    assert.equal(loadTrend("BTC")!.asset, "BTC");
    writeFileSync("trend-SOL.json", JSON.stringify(old));
    assert.throws(() => loadTrend("SOL"), /damaged: check your SOL/);
    writeFileSync("trend-SOL.json", JSON.stringify(state));
    assert.throws(() => loadTrend("SOL"), /damaged/, "ETH's record is not SOL's");
  } finally {
    process.chdir(before);
  }
});

test("trend: at most three coins, and no USDT is promised twice", async () => {
  const before = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), "trend-")));
  try {
    const x = new Exchange("SOL"); // 1,000 USDT free
    const deps = {
      rest: x,
      send: async () => true,
      log: () => {},
      tell: () => {},
      sleep: async () => {},
      gotTurn: () => {},
    };
    const base = (await setup(400, "BTC")).state();
    saveTrend(base);
    saveTrend({ ...base, asset: "ETH" });
    await assert.rejects(start("SOL", 201), /other coins may still spend 800/);
    assert.equal(loadTrend("SOL"), null);
    saveTrend({ ...base, asset: "ADA", stopped: "you ran sell-all" }); // its money is free again
    saveTrend({ ...base, asset: "XRP", cash: 0, coin: 5, stopAt: 1, stop: "trend-stop-1" });
    await assert.rejects(start("SOL", 100), /already trades BTC, ETH, XRP, and 3 coins is the most/);
    saveTrend({ ...base, asset: "XRP", stopped: "you ran sell-all" });
    assert.equal(await start("SOL", 200), null);
    assert.equal(loadTrend("SOL")!.money, 200);
    async function start(asset: string, amount: number): Promise<string | null> {
      return runCommand("start", asset, amount, deps);
    }
  } finally {
    process.chdir(before);
  }
});

const near = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const bot = (asset: string, startedAt: number, money: number, cash: number, coin = 0): TrendState => ({
  ...idleBot,
  asset,
  startedAt,
  money,
  cash,
  coin,
  ...(coin > 0 ? { stopAt: 1, stop: "trend-stop-1" } : {}),
});
const at = (btc: number, sol = 0) =>
  new Map([
    ["BTC", btc],
    ["SOL", sol],
  ]);

test("trend: every bot counts once in the total, next to its own money in BTC", () => {
  // 100 USDT in a SOL bot, started at BTC 100. It holds 10 SOL at 6: down 40. BTC rose to 120: up 20.
  let t = count(null, [bot("SOL", 1, 100, 100)], at(100), 1);
  const down = bot("SOL", 1, 100, 0, 10);
  t = count(t, [down], at(120, 6), 2);
  assert.deepEqual(pointOf(t, 2), { at: 2, earned: -40, held: pointOf(t, 2).held });
  near(pointOf(t, 2).held, 20);
  assert.throws(() => count(t, [down], at(120), 2), /no SOL price/);
  // Sold at 80. From now on its result is final, whatever BTC does.
  const sold = { ...bot("SOL", 1, 100, 80), stopped: "you ran sell-all" };
  assert.equal(allCounted(t, [sold]), false);
  t = count(t, [sold], at(120), 3);
  assert.equal(allCounted(t, [sold]), true);
  t = count(t, [sold, bot("BTC", 3, 80, 80)], at(120), 3);
  t = count(t, [sold, bot("BTC", 3, 80, 80)], at(150), 4);
  near(pointOf(t, 4).earned, -20);
  near(pointOf(t, 4).held, 20 + 80 * 0.25);
  // SOL again with 50: the old result stays. Cut off before the new record was saved, or read twice: the same.
  const again = bot("SOL", 5, 50, 50);
  t = count(t, [sold, again], at(150), 5);
  near(pointOf(t, 5).earned, -20);
  near(pointOf(count(t, [sold], at(150), 6), 6).earned, -20);
  near(pointOf(count(t, [again], at(150), 6), 6).earned, -20);
  // The file was deleted: a new count begins at zero for the bots that are there, running or not.
  let fresh = count(null, [sold, bot("BTC", 3, 80, 60)], at(150), 7);
  assert.deepEqual(pointOf(fresh, 7), { at: 7, earned: 0, held: 0 });
  fresh = count(fresh, [sold, bot("BTC", 3, 80, 54)], at(135), 8);
  near(pointOf(fresh, 8).earned, -6);
  near(pointOf(fresh, 8).held, -6);
});

test("trend: the shared limit looks only at the bots that run now", () => {
  const down = (states: TrendState[], prices = at(100, 10)) => sharedLimit(states, prices);
  const ended = (s: TrendState) => ({ ...s, stopped: "x" });
  assert.equal(down([bot("SOL", 1, 100, 0, 10)], at(100, 6)).reached, true, "exactly -40%");
  assert.equal(down([bot("SOL", 1, 100, 0, 10)], at(100, 6.01)).reached, false);
  assert.equal(down([bot("SOL", 1, 100, 0, 10), bot("BTC", 1, 100, 100)], at(100, 6)).reached, false);
  // An old loss of 50 does not stop the next bot, and a smaller amount makes a smaller limit.
  assert.deepEqual(down([ended(bot("SOL", 1, 100, 50)), bot("BTC", 2, 50, 50)]), {
    limit: 20,
    down: 0,
    reached: false,
  });
  assert.equal(down([ended(bot("SOL", 1, 100, 50))]).reached, false, "nothing runs");
  // The stop at 75 has sold there, even if the record does not know it yet; the price fell on to 50.
  const stop = { ...bot("SOL", 1, 100, 0, 1), stopAt: 75 };
  near(down([stop], at(100, 50)).down, 25);
  assert.equal(down([{ ...stop, stop: null }], at(100, 50)).reached, true, "no order protects it");
  // Nobody knows what this order sold for. The bot's own check reports it.
  const pending = { ...stop, stop: null, pending: { id: "trend-sell-1", at: 1 } };
  assert.equal(down([pending], at(100, 50)).reached, false);
  assert.equal(down([ended(stop), bot("BTC", 1, 20, 20)], at(100, 50)).down, 0, "stopped, not sold yet");
});

test("trend: the total keeps every check for three days and one a day before that", () => {
  const hour = 3_600_000;
  let t: Total = { since: 0, bots: {}, log: [] };
  for (let h = 0; h <= 10 * 24; h++) {
    t = withPoint({ ...t, bots: { x: { earned: h, held: 0, from: 0, btc: 1, ended: true } } }, h * hour);
  }
  assert.deepEqual(
    t.log.slice(0, 9).map((p) => p.at / hour),
    [0, 23, 47, 71, 95, 119, 143, 167, 169],
  );
  assert.equal(t.log.at(-1)!.earned, 240);
  assert.equal(t.log.length, 8 + 72);
});

/** Runs `work` in an empty folder, with one exchange that knows every coin and logs what it is asked. */
async function together(work: (x: ReturnType<typeof market>, d: CommandDeps) => Promise<void>) {
  const before = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), "trend-")));
  try {
    const x = market();
    const d: CommandDeps = {
      rest: x.rest,
      send: async (text, asset) => x.log.push(`tell ${asset} ${text}`) > 0,
      log: () => {},
      tell: () => {},
      sleep: () => new Promise((r) => setTimeout(r, 1)),
      gotTurn: () => {},
    };
    await work(x, d);
  } finally {
    process.chdir(before);
  }
}
function market() {
  const coins = new Map<string, Exchange>();
  const log: string[] = [];
  const of = (symbol: string): Exchange => {
    const asset = symbol.replace(/USDT$/, "");
    if (!coins.has(asset)) {
      coins.set(asset, new Exchange(asset));
      coins.get(asset)!.now = Date.now();
    }
    return coins.get(asset)!;
  };
  const rest: CommandDeps["rest"] = {
    exchangeInfo: (symbol) => of(symbol!).exchangeInfo(),
    klines: (symbol, interval) => of(symbol).klines(symbol, interval),
    signed: async (method, path, params = {}) => {
      const symbol = String(params["symbol"] ?? "");
      if (method !== "GET") log.push(`${method} ${symbol} ${String(params["type"] ?? "")}`.trim());
      await new Promise((r) => setImmediate(r)); // whatever else is running gets its chance here
      if (symbol) return of(symbol).signed(method, path, params);
      if (path !== "/api/v3/account") return of("BTC").signed(method, path, params);
      const each = await Promise.all([...coins.values()].map((c) => c.signed(method, path, params)));
      const rows = each.flatMap((a) => (a as { balances: { asset: string }[] }).balances);
      return { balances: rows.filter((b, i) => rows.findIndex((o) => o.asset === b.asset) === i) };
    },
  };
  return { rest, of, log };
}

test("trend: two starts at once count each other's coins and USDT", async () => {
  await together(async (x, d) => {
    const base = (await setup(100, "BTC")).state();
    saveTrend(base);
    saveTrend({ ...base, asset: "ETH" });
    for (const c of ["ETH", "SOL", "ADA"]) x.of(c);
    const both = await Promise.allSettled([
      runCommand("start", "SOL", 50, d),
      runCommand("start", "ADA", 50, d),
    ]);
    assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(activeAssets().length, 3);
  });
});

test("trend: a sale of one coin waits until another one's buy has its stop-loss", async () => {
  await together(async (x, d) => {
    for (const c of ["ETH", "BNB"]) {
      x.of(c);
      assert.equal(await runCommand("start", c, 100, d), null);
    }
    assert.equal(await runCommand("run", "ETH", 0, d), null);
    x.log.length = 0;
    const buy = runCommand("run", "BNB", 0, d);
    const sale = runCommand("sell-all", "ETH", 0, d);
    assert.deepEqual(await Promise.all([buy, sale]), [null, null]);
    assert.deepEqual(
      x.log.filter((l) => !l.startsWith("tell")),
      ["POST BNBUSDT MARKET", "POST BNBUSDT STOP_LOSS", "DELETE ETHUSDT", "POST ETHUSDT MARKET"],
    );
  });
});

test("trend: selling everything stops all coins first, includes a start still under way, and tells last", async () => {
  await together(async (x, d) => {
    for (const c of ["BTC", "ETH"]) {
      x.of(c);
      await runCommand("start", c, 100, d);
      await runCommand("run", c, 0, d);
    }
    x.of("SOL");
    x.of("BTC").exchangeInfo = async () => {
      assert.equal(loadTrend("ETH")!.stopped, "you ran sell-all", "stopped before the first sale");
      throw new Error("maintenance");
    };
    x.log.length = 0;
    const starting = runCommand("start", "SOL", 100, d).catch((e: unknown) => (e as Error).message);
    const results = await sellEverything(d);
    assert.equal(await starting, null);
    assert.deepEqual([...results.keys()], ["BTC", "ETH", "SOL"]);
    assert.match(results.get("BTC")!, /maintenance[^]*It has stopped and buys no more/);
    assert.equal(results.get("ETH"), null);
    assert.equal(results.get("SOL"), null);
    assert.equal(loadTrend("ETH")!.stopAt, null);
    assert.equal(loadTrend("SOL")!.stopped, "you ran sell-all");
    const told = x.log.findIndex((l) => l.startsWith("tell BTC"));
    assert.ok(told > x.log.lastIndexOf("POST ETHUSDT MARKET"), "a slow Telegram holds up no sale");
    writeFileSync("trend-ADA.json", "{");
    const again = await sellEverything(d);
    assert.deepEqual([...again.keys()], ["BTC", "ADA"], "only what may still hold something");
    assert.match(again.get("ADA")!, /damaged/);
  });
});

test("trend: at the shared loss limit every bot sells and stops, also when the total is damaged", async () => {
  await together(async (x, d) => {
    const all = ["BTC", "ETH", "SOL"];
    for (const c of all) {
      x.of(c);
      await runCommand("start", c, 100, d);
      await runCommand("run", c, 0, d);
    }
    assert.equal(await checkTotal(d), null);
    // Each is down 41%: past the shared limit, not past its own 50%. No stop-loss order rests.
    for (const c of all) {
      x.of(c).price *= 0.59;
      saveTrend({ ...loadTrend(c)!, stop: null });
    }
    writeFileSync("trend-ADA.json", "{");
    await assert.rejects(checkTotal(d), /damaged/, "never a decision without all its parts");
    rmSync("trend-ADA.json");
    x.of("ETH").exchangeInfo = async () => {
      throw new Error("maintenance");
    };
    writeFileSync("bots.json", '{"since":1}');
    await assert.rejects(checkTotal(d), /maintenance[^]*may still hold ETH[^]*bots\.json is damaged/);
    for (const c of all) assert.match(loadTrend(c)!.stopped!, /all bots together/);
    assert.equal(loadTrend("BTC")!.stopAt, null);
    assert.equal(loadTrend("SOL")!.stopAt, null);
    const orders = x.log.length;
    await assert.rejects(checkTotal(d), /bots\.json is damaged/);
    assert.equal(x.log.length, orders, "it does not sell what has already stopped again");
    await assert.rejects(runCommand("start", "SOL", 50, d), /bots\.json is damaged/);
    assert.match(loadTrend("SOL")!.stopped!, /all bots together/, "nothing was started");
  });
});

test("trend: a bot that could not be stopped at the shared limit is stopped first at its next check", async () => {
  await together(async (x, d) => {
    d.limit = { at: 0 };
    for (const c of ["BTC", "SOL", "ETH"]) {
      x.of(c);
      await runCommand("start", c, 100, d);
      if (c !== "ETH") await runCommand("run", c, 0, d);
    }
    for (const c of ["BTC", "SOL"]) {
      x.of(c).price *= 0.35;
      saveTrend({ ...loadTrend(c)!, stop: null });
    }
    const [sol, eth] = [loadTrend("SOL")!, loadTrend("ETH")!];
    assert.equal(await checkTotal(d), null);
    const { limitAt } = loadTrend("BTC")!;
    assert.equal(d.limit.at, limitAt);

    // As if the stops of SOL and ETH could not be saved. BTC starts again before the next check, a record
    // is damaged and ETH has a signal to buy.
    saveTrend(sol);
    saveTrend(eth);
    x.of("SOL").btc = { free: sol.coin, locked: 0 };
    delete d.limit;
    assert.equal(await runCommand("start", "BTC", 50, d), null);
    assert.ok(loadTrend("BTC")!.startedAt > limitAt!);
    writeFileSync("trend-ADA.json", "{");
    x.log.length = 0;
    assert.equal(await runCommand("run", "ETH", 0, d), null);
    assert.deepEqual(
      x.log.filter((l) => l.startsWith("POST")),
      [],
      "no last buy",
    );
    const maintenance = x.of("SOL").exchangeInfo;
    x.of("SOL").exchangeInfo = async () => {
      throw new Error("maintenance");
    };
    assert.match((await runCommand("run", "SOL", 0, d))!, /maintenance/);
    for (const c of ["ETH", "SOL"]) {
      assert.match(loadTrend(c)!.stopped!, /all bots together/);
      assert.equal(loadTrend(c)!.limitAt, limitAt);
    }
    // SOL is down 65 and not sold yet. That is no reason to stop the new BTC bot.
    rmSync("trend-ADA.json");
    assert.equal(await checkTotal(d), null);
    assert.equal(await runCommand("run", "BTC", 0, d), null);
    assert.equal(loadTrend("BTC")!.stopped, null);
    x.of("SOL").exchangeInfo = maintenance;
    assert.equal(await runCommand("run", "SOL", 0, d), null);
    assert.equal(loadTrend("SOL")!.stopAt, null);

    // The disk was full and no record has the time: the page still knows it.
    saveTrend({ ...eth, asset: "ADA" });
    for (const c of ["BTC", "ETH", "SOL"]) rmSync(c === "BTC" ? "trend.json" : `trend-${c}.json`);
    x.of("ADA");
    await runCommand("run", "ADA", 0, { ...d, limit: { at: limitAt! } });
    assert.match(loadTrend("ADA")!.stopped!, /all bots together/);
  });
});

test("trend: a result file of an earlier version is read", async () => {
  await together(async () => {
    const id = "BTC-3";
    const old = { earned: -20, held: 0, btc: 100, ended: false };
    writeFileSync("bots.json", JSON.stringify({ since: 1, bots: { [id]: old }, log: [] }));
    const t = count(loadTotal(), [bot("BTC", 3, 80, 50)], at(150), 4);
    assert.deepEqual([t.since, t.bots[id]!.earned, t.bots[id]!.held], [1, -30, 40]);
    writeFileSync("bots.json", '{"since":1,"own":100,"btc":100,"past":0,"limitAt":null,"log":[]}');
    assert.equal(loadTotal(), null, "the first one had no result per bot");
  });
});

test("trend: a coin sold by hand is no loss and stops no other bot; the last sale is counted", async () => {
  await together(async (x, d) => {
    for (const c of ["BTC", "ETH"]) {
      x.of(c);
      await runCommand("start", c, 100, d);
      await runCommand("run", c, 0, d);
    }
    const eth = x.of("ETH");
    await eth.signed("DELETE", "/api/v3/order", {
      symbol: "ETHUSDT",
      origClientOrderId: eth.resting()[0]!.clientOrderId,
    });
    eth.btc.free = 0;
    await runCommand("run", "ETH", 0, d);
    assert.match(loadTrend("ETH")!.stopped!, /outside this program/);
    assert.ok(loadTrend("ETH")!.cash > 99, "at today's price, less the fee of the buy");
    assert.equal(await checkTotal(d), null);
    assert.equal(loadTrend("BTC")!.stopped, null);

    x.of("BTC").price *= 0.9;
    await runCommand("sell-all", "BTC", 0, d);
    assert.equal(await checkTotal(d), null);
    const after = loadTotal()!.log.at(-1)!.earned;
    assert.ok(after < -9 && after > -12, `the final result is in the daily message: ${after}`);
    const points = loadTotal()!.log.length;
    assert.equal(await checkTotal(d), null);
    assert.equal(loadTotal()!.log.length, points, "nothing more to count");
  });
});

test("trend: one damaged record does not hide the other coins, and a finished coin is not active", async () => {
  await together(async () => {
    const base = (await setup(100, "ETH")).state();
    saveTrend(base);
    saveTrend({ ...base, asset: "SOL", stopped: "you ran sell-all" });
    writeFileSync("trend-ADA.json", "{");
    assert.match(formatTrends(Date.now())!, /trend-ADA\.json is damaged.*It holds no ETH.*It holds no SOL/);
    assert.deepEqual(activeAssets(), ["ADA", "ETH"]);
  });
});

test("trend: a pause blocks new buys only; what it holds is protected and still sold", async () => {
  const t = await setup();
  t.pause(true);
  await t.run();
  assert.equal(t.x.placed("BUY").length, 0);
  assert.match(formatTrend(t.state(), t.x.now), /new buys are paused/);
  t.pause(false);
  await t.run();
  assert.equal(t.x.placed("BUY").length, 1);
  t.pause(true);
  t.x.resting()[0]!.status = "CANCELED"; // the stop-loss vanished
  t.x.btc = { free: t.x.btc.free + t.x.btc.locked, locked: 0 };
  await t.run();
  assert.equal(t.x.resting().length, 1, "the stop-loss is put back while paused");
  t.x.up = false;
  await t.run(24);
  assert.equal(t.x.placed("SELL").length, 1);
  assert.equal(t.state().stopAt, null);
  assert.equal(t.state().paused, true);
});

test("trend: a stopped bot is sold without a signal", async () => {
  const t = await setup();
  await t.run();
  const signed = t.x.signed;
  t.x.signed = async (method, path, p) => {
    if (method === "POST" && p?.["type"] === "MARKET") throw refuse(-1013, "Market is closed.");
    return signed(method, path, p);
  };
  await assert.rejects(t.sellAll(), /could not sell/);
  t.x.signed = signed;
  t.x.klinesFail = true;
  await t.run();
  assert.equal(t.state().stopAt, null);
});

test("trend: the shared limit works without the price of a stopped coin, and passes over a missed bot", () =>
  together(async (x, d) => {
    const bot = { ...idleBot, cash: 0, coin: 0.001, stopAt: 1, stop: null };
    saveTrend({ ...bot, asset: "BTC", startedAt: 10 });
    saveTrend({ ...bot, asset: "SOL", startedAt: 5, stopped: "you ran sell-all", limitAt: 7 });
    saveTrend({ ...bot, asset: "ADA", startedAt: 6, coin: 0.0001 }); // missed at the limit of 7
    x.of("BTCUSDT").btc.free = 0.001;
    const klines = d.rest.klines;
    d.rest.klines = async (symbol, ...a) => {
      if (symbol === "SOLUSDT") throw new Error("no such coin");
      return klines(symbol, ...a);
    };
    await assert.rejects(checkTotal(d), /no such coin/, "only the count fails");
    assert.equal(loadTrend("BTC")!.stopped, null, "ADA's old loss does not stop BTC");
    x.of("BTCUSDT").price = 50_000;
    await assert.rejects(checkTotal(d), /no such coin/);
    assert.match(loadTrend("BTC")!.stopped!, /loss limit/);
  }));

test("dip buyer: it stops when losses leave too little for buys that a stop-loss can protect", async () => {
  const t = await setup(50, "BTC", true);
  t.x.price = 100_000;
  for (let i = 0; i < 8 && t.state().stopped === null; i++) {
    t.x.up = true;
    for (const price of [100_000, 95_000, 91_000, 87_000, 83_000]) {
      t.x.price = price;
      await t.run(24);
      assert.ok(t.state().stopped !== null || t.x.resting().length === 1, "never held without a stop-loss");
    }
    if (t.x.resting().length === 0) break;
    t.x.price = 75_000;
    t.x.triggerStop();
    await t.run();
    t.x.now += 8 * DAY;
  }
  assert.match(t.state().stopped!, /too little/);
  assert.equal(t.state().stopAt, null);
});
