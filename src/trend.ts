// npm run trend — buys and sells the coins the operator chose on the daily signal, with REAL money
// (BUILD_SPEC.md Amendments 2026-12-24b and 2026-12-25). A separate program with its own key and its
// own record: Sisyphus's grid, ledger and LIMIT_MAKER-only rule are untouched.
//
// The control page (trendWeb.ts) runs it every hour. Each run brings the account in line with the signal,
// so a missed or failed run is repaired by the next one.

import { pathToFileURL } from "node:url";

import { TelegramAlerts } from "./alerts.js";
import { BinanceApiError, BinanceRest, placementRefusal } from "./binanceRest.js";
import {
  allCounted,
  count,
  loadTotal,
  saveTotal,
  sharedLimit,
  TOTAL_LIMIT,
  withPoint,
  type Prices,
} from "./botTotal.js";
import { loadCredentials } from "./config.js";
import { CREDENTIAL_RESTRICTION_PATH } from "./credentials.js";
import { floorToStep, parseSymbolFilters, type SymbolFilters } from "./exchangeFilters.js";
import { acquireDatabaseLock } from "./exclusiveLock.js";
import { DAYS_NEEDED, gridSignal } from "./gridSignal.js";
import { parseKlines } from "./index.js";
import {
  activeAssets,
  DIP_BUYS,
  DIP_GAP,
  formatPrice,
  formatTrend,
  formatTrends,
  isActive,
  isAsset,
  loadTrend,
  saveTrend,
  symbolOf,
  trendAssets,
  trendFile,
  usd,
  type TrendState,
} from "./trendState.js";

const DAY_MS = 86_400_000;
const STOP_AT = 0.75;
/** Stop for good at half of its own money: a loss this deep hit 1 of 100 simulated 12-month
 *  periods, while 35% hit 14 of them in ordinary bad spells. */
const LOSS_LIMIT = 0.5;
export const MAX_COINS = 3;
const STOP_ID = "trend-stop-";
/** After this long, "order does not exist" means it never arrived. A buy waits longer than one
 *  run looks for it, so it is never repeated in the same run; an unsold coin cannot wait that long. */
const LOST_AFTER_MS = { buy: 300_000, sell: 120_000 };
/** How long one step keeps trying while a coin may be unprotected. The next run is an hour away. */
const KEEP_TRYING_MS = 180_000;
const DONE = new Set(["FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"]);

const round8 = (n: number): number => Math.max(0, Math.round(n * 1e8) / 1e8);

/** A 4xx is a rejection, except the two codes that mean "outcome unknown". */
const saidNo = (e: unknown): boolean =>
  e instanceof BinanceApiError &&
  e.status >= 400 &&
  e.status < 500 &&
  e.binanceCode !== null &&
  e.binanceCode !== -1006 &&
  e.binanceCode !== -1007;

interface Order {
  orderId: number;
  clientOrderId: string;
  status: string;
  side: string;
  origQty: string;
  executedQty: string;
}
interface Trade {
  qty: string;
  quoteQty: string;
  commission: string;
  commissionAsset: string;
}

export interface TrendDeps {
  rest: Pick<BinanceRest, "signed" | "exchangeInfo" | "klines">;
  save: (s: TrendState) => void;
  say: (text: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

async function balances(
  rest: TrendDeps["rest"],
  asset: string,
): Promise<Record<"coin" | "usdt", { free: number; all: number }>> {
  const account = (await rest.signed("GET", "/api/v3/account", { omitZeroBalances: true })) as {
    balances?: { asset: string; free: string; locked: string }[];
  };
  if (!Array.isArray(account?.balances)) throw new Error("unexpected account response from Binance");
  const of = (name: string): { free: number; all: number } => {
    const b = account.balances!.find((x) => x.asset === name);
    return { free: Number(b?.free ?? 0), all: Number(b?.free ?? 0) + Number(b?.locked ?? 0) };
  };
  return { coin: of(asset), usdt: of("USDT") };
}

async function priceNow(rest: TrendDeps["rest"], asset: string): Promise<number> {
  const price = parseKlines(await rest.klines(symbolOf(asset), "1m", 1))[0]?.close;
  if (!(price !== undefined && price > 0)) throw new Error(`no ${asset} price from Binance`);
  return price;
}

/** What the sums over all bots need: BTC and every coin that a bot holds. */
async function pricesOf(rest: TrendDeps["rest"], states: readonly TrendState[]): Promise<Prices> {
  const held = states.filter((s) => isActive(s) && s.coin > 0).map((s) => s.asset);
  const prices = new Map<string, number>();
  for (const asset of new Set(["BTC", ...held])) prices.set(asset, await priceNow(rest, asset));
  return prices;
}

async function openStop(rest: TrendDeps["rest"], asset: string): Promise<string | null> {
  const open = (await rest.signed("GET", "/api/v3/openOrders", { symbol: symbolOf(asset) })) as Order[];
  if (!Array.isArray(open)) throw new Error("unexpected openOrders response from Binance");
  return open.find((o) => o.clientOrderId.startsWith(STOP_ID))?.clientOrderId ?? null;
}

export class Trend {
  /** Loaded by #sync, the first thing every command does on Binance. */
  f!: SymbolFilters;
  constructor(
    readonly d: TrendDeps,
    public s: TrendState,
  ) {}

  get #symbol(): string {
    return symbolOf(this.s.asset);
  }

  /** Whether Binance would take an order for this much. Less is dust: nothing to protect or to sell. */
  #sellable(coin: number, price: number): boolean {
    return Number(floorToStep(coin, this.f.stepSize)) * price >= this.f.minNotional;
  }

  #save(patch: Partial<TrendState>): void {
    this.s = { ...this.s, ...patch };
    this.d.save(this.s);
  }

  async #order(id: string): Promise<Order | null> {
    try {
      return (await this.d.rest.signed("GET", "/api/v3/order", {
        symbol: this.#symbol,
        origClientOrderId: id,
      })) as Order;
    } catch (e) {
      if (e instanceof BinanceApiError && e.binanceCode === -2013) return null;
      throw e;
    }
  }

  /** Book a finished order from Binance's own trades, in one write together with `patch`. */
  async #book(order: Order, patch: Partial<TrendState>, day?: string): Promise<void> {
    const qty = Number(order.executedQty);
    if (!(qty > 0)) return this.#save(patch);
    const trades = (await this.d.rest.signed("GET", "/api/v3/myTrades", {
      symbol: this.#symbol,
      orderId: order.orderId,
      limit: 1000,
    })) as Trade[];
    const sum = (pick: (t: Trade) => string, asset?: string): number =>
      trades.reduce((n, t) => (asset && t.commissionAsset !== asset ? n : n + Number(pick(t))), 0);
    if (!Array.isArray(trades) || Math.abs(sum((t) => t.qty) - qty) > 1e-9 * Math.max(1, qty)) {
      throw new Error("Binance has not listed every trade of the last order yet");
    }
    const quote = sum((t) => t.quoteQty);
    const [feeCoin, feeCash] = [sum((t) => t.commission, this.s.asset), sum((t) => t.commission, "USDT")];
    const buy = order.side === "BUY";
    const coin = round8(this.s.coin + (buy ? qty : -qty) - feeCoin);
    const cash = round8(this.s.cash + (buy ? -quote : quote) - feeCash);
    const price = quote / qty;
    // Later buys of a dip buyer keep the stop-loss price of the first one.
    const stopAt = this.s.stopAt ?? (buy ? Number(floorToStep(price * STOP_AT, this.f.tickSize)) : null);
    const { dip } = this.s;
    this.#save({
      coin,
      cash,
      stopAt: this.#sellable(coin, price) ? stopAt : null,
      ...(buy && day !== undefined ? { boughtDay: day } : {}),
      ...(buy && dip ? { dip: { ...dip, buys: dip.buys + 1, last: price } } : {}),
      ...patch,
    });
    this.d.say(
      `${buy ? "Bought" : "Sold"} ${qty} ${this.s.asset} at ${formatPrice(price)} for ${usd(quote)} USDT.` +
        (this.s.stopAt === null
          ? ` Its money is now ${usd(cash)} USDT (${((cash / this.s.money - 1) * 100).toFixed(1)}% since the start).`
          : ""),
    );
  }

  /** Find out what became of the last market order: false if it never arrived. Throws while nobody knows. */
  async #settle(cause = ""): Promise<boolean> {
    const until = this.d.now() + KEEP_TRYING_MS;
    while (this.s.pending) {
      const p = this.s.pending;
      try {
        const order = await this.#order(p.id);
        if (order && DONE.has(order.status)) {
          const wait = p.wait ? { waitUntil: this.d.now() + 7 * DAY_MS } : {};
          await this.#book(order, { pending: null, ...wait }, p.day);
          return true;
        }
        if (!order && this.d.now() - p.at > LOST_AFTER_MS[p.day === undefined ? "sell" : "buy"]) {
          this.#save({ pending: null });
          return false;
        }
      } catch (e) {
        if (this.s.pending === null) throw e; // the answer is known, but could not be saved
        cause = (e as Error).message;
      }
      if (this.d.now() >= until) {
        throw new Error(`the result of an order is not known yet; checking again next run. ${cause}`);
      }
      await this.d.sleep(2000);
    }
    return true;
  }

  async #market(params: Record<string, string>, extra: { day?: string; wait?: true }): Promise<void> {
    const at = this.d.now();
    const id = `trend-${params["side"]!.toLowerCase()}-${at}`;
    // Written down before it is sent: a crash or a lost answer must never lead to a second order.
    this.#save({ pending: { id, at, ...extra } });
    let cause = "";
    try {
      await this.d.rest.signed("POST", "/api/v3/order", {
        symbol: this.#symbol,
        type: "MARKET",
        ...params,
        newClientOrderId: id,
      });
    } catch (e) {
      // Binance said no and shows no such order: nothing was traded.
      const absent = async (): Promise<boolean> => (await this.#order(id).catch(() => undefined)) === null;
      if (placementRefusal(e) !== null || (saidNo(e) && (await absent()))) {
        this.#save({ pending: null });
        throw e;
      }
      cause = (e as Error).message;
    }
    if (!(await this.#settle(cause))) throw new Error(`an order never reached Binance. ${cause}`);
  }

  /** Book the stop-loss order if it is no longer resting. Returns how much coin a resting one sells. */
  async #syncStop(): Promise<number> {
    if (this.s.stop === null) return 0;
    const order = await this.#order(this.s.stop);
    if (order?.status === "PARTIALLY_FILLED") throw new Error("the stop-loss is selling right now");
    if (order && !DONE.has(order.status)) return Number(order.origQty);
    if (!order) {
      this.#save({ stop: null });
      return 0;
    }
    const filled = order.status === "FILLED";
    await this.#book(order, { stop: null, ...(filled ? { waitUntil: this.d.now() + 7 * DAY_MS } : {}) });
    if (filled) this.d.say("That was the stop-loss. No new buy for 7 days.");
    return 0;
  }

  async #cancelStop(id: string): Promise<void> {
    this.#save({ stop: id });
    try {
      await this.d.rest.signed("DELETE", "/api/v3/order", { symbol: this.#symbol, origClientOrderId: id });
    } catch (e) {
      // -2011: already gone. What became of it is read below.
      if (!(e instanceof BinanceApiError && e.binanceCode === -2011)) throw e;
    }
    await this.#syncStop();
    if (this.s.stop !== null) throw new Error("the stop-loss order could not be cancelled.");
  }

  /** Return only with a stop-loss for all of the coin resting on Binance, or nothing left to protect. */
  async #ensureStop(): Promise<void> {
    // One id for every try: Binance refuses a second open order with the same one.
    const id = `${STOP_ID}${this.d.now()}`;
    const until = this.d.now() + KEEP_TRYING_MS;
    for (;;) {
      let resting: string | null;
      try {
        const covered = await this.#syncStop();
        if (this.s.stopAt === null) return;
        if (this.s.stop !== null) {
          if (!(covered < Number(floorToStep(this.s.coin, this.f.stepSize)))) return;
          await this.#cancelStop(this.s.stop); // a dip buyer bought more since it was placed
          if (this.s.stopAt === null) return;
        }
        // Also finds one that was placed although its answer got lost.
        resting = await openStop(this.d.rest, this.s.asset);
        if (resting === null) {
          await this.d.rest.signed("POST", "/api/v3/order", {
            symbol: this.#symbol,
            side: "SELL",
            type: "STOP_LOSS",
            quantity: floorToStep(this.s.coin, this.f.stepSize),
            stopPrice: floorToStep(this.s.stopAt, this.f.tickSize),
            newClientOrderId: id,
          });
          resting = id;
        }
      } catch (e) {
        if (this.d.now() >= until) {
          const state =
            this.s.stop === null
              ? `NO STOP-LOSS IS SET for ${this.s.coin} ${this.s.asset}.`
              : `It is not known whether the stop-loss for ${this.s.coin} ${this.s.asset} is still on Binance.`;
          throw new Error(`${state} Trying again next run. ${(e as Error).message}`, { cause: e });
        }
        await this.d.sleep(5000);
        continue;
      }
      this.#save({ stop: resting });
      return this.d.say(`The stop-loss at ${formatPrice(this.s.stopAt)} is on Binance.`);
    }
  }

  /** Sell everything. If that fails, end with the stop-loss back on Binance. */
  async #sell(wait?: true): Promise<void> {
    let why = "";
    for (let i = 0; i < 3; i++) {
      if (i > 0) await this.d.sleep(2000);
      try {
        await this.#trySell(wait);
        if (this.s.stopAt === null) return;
        why = `part of the ${this.s.asset} is still unsold.`;
      } catch (e) {
        why = (e as Error).message;
      }
      // It may have sold: no second order, and no stop-loss for a coin that may be gone.
      if (this.s.pending !== null) throw new Error(why);
    }
    await this.#ensureStop().catch((e: unknown) => {
      why += ` ${(e as Error).message}`;
    });
    if (this.s.stopAt !== null)
      throw new Error(`could not sell ${this.s.coin} ${this.s.asset}; trying again next run. ${why}`);
  }

  async #trySell(wait?: true): Promise<void> {
    const id = this.s.stop ?? (await openStop(this.d.rest, this.s.asset));
    if (id !== null) {
      await this.#cancelStop(id);
    }
    if (this.s.stopAt === null) return;
    const { free } = (await balances(this.d.rest, this.s.asset)).coin;
    const quantity = floorToStep(Math.min(this.s.coin, free), this.f.stepSize);
    await this.#market({ side: "SELL", quantity }, wait ? { wait } : {});
  }

  /** Bring the record in line with what happened on Binance since the last run. */
  async #sync(): Promise<void> {
    this.f = await loadFilters(this.d.rest, this.s.asset);
    await this.#settle();
    // Read before the stop-loss is checked: if it then still rests, this total was complete.
    const { all } = (await balances(this.d.rest, this.s.asset)).coin;
    await this.#syncStop();
    if (
      this.s.stopAt === null ||
      all * (1 + 1e-9) + 1e-9 >= Number(floorToStep(this.s.coin, this.f.stepSize))
    )
      return;
    // Not a loss: the operator has the coin or its money. Without a price it counts at what it cost.
    const price = await priceNow(this.d.rest, this.s.asset).catch(() => this.s.stopAt! / STOP_AT);
    this.d.say(
      `Binance shows ${all} ${this.s.asset}, but I bought ${this.s.coin}: it was sold or moved outside this program. I have stopped, and count what is gone at ${formatPrice(price)}.`,
    );
    this.#save({
      coin: all,
      cash: round8(this.s.cash + (this.s.coin - all) * price),
      stopAt: this.#sellable(all, this.s.stopAt) ? this.s.stopAt : null,
      stopped: "the coin was sold or moved outside this program",
    });
  }

  /** One hourly run. */
  async run(): Promise<void> {
    const now = this.d.now();
    await this.#sync();
    if (this.s.stopped !== null) {
      if (this.s.stopAt !== null) await this.#sell(); // whatever the signal says, or if there is none
      return;
    }
    let candles, signal;
    try {
      candles = parseKlines(await this.d.rest.klines(this.#symbol, "1d", DAYS_NEEDED + 1));
      signal = gridSignal(candles, now);
    } catch (e) {
      await this.#ensureStop(); // no signal is no reason to hold a coin unprotected
      throw e;
    }
    const price = candles.at(-1)!.close;
    if (this.s.stopped === null && this.s.cash + this.s.coin * price <= this.s.money * (1 - LOSS_LIMIT)) {
      this.#save({ stopped: `the loss limit of -${LOSS_LIMIT * 100}% was reached` });
      this.d.say(
        `LOSS LIMIT REACHED: down ${LOSS_LIMIT * 100}% since the start. Selling, and stopping for good.`,
      );
    }
    const running = signal.signal === "START" || signal.signal === "KEEP RUNNING";
    if (this.s.stopAt !== null) {
      if (!running || this.s.stopped !== null) {
        if (!running)
          this.d.say(`${signal.day} closed at ${formatPrice(signal.close)}, below the average: selling.`);
        return this.#sell();
      }
      // The price is already through the stop and no order is resting: sell now.
      if (this.s.stop === null && price <= this.s.stopAt) return this.#sell(true);
      await this.#ensureStop();
      const { dip } = this.s;
      if (!dip || this.s.paused || dip.buys >= DIP_BUYS || price > dip.last * (1 - DIP_GAP)) return;
      if (this.s.stopAt === null || price <= this.s.stopAt || this.d.now() < this.s.waitUntil) return;
      return this.#buy(Math.min(dip.part, this.s.cash), signal.day);
    }
    if (!running || this.s.stopped !== null || this.s.paused) return;
    if (now < this.s.waitUntil || this.s.boughtDay === signal.day) return;
    if (!this.s.dip) return this.#buy(this.s.cash, signal.day);
    const part = Number(floorToStep(this.s.cash / DIP_BUYS, "0.01"));
    if (part * STOP_AT < this.f.minNotional * 1.1) {
      this.#save({ stopped: `${usd(this.s.cash)} USDT is too little for ${DIP_BUYS} buys with a stop-loss` });
      return this.d.say(`I have stopped: ${this.s.stopped}. Start again with at least 50 USDT.`);
    }
    this.#save({ dip: { part, buys: 0, last: price } });
    await this.#buy(part, signal.day);
  }

  async #buy(usdt: number, day: string): Promise<void> {
    const { free } = (await balances(this.d.rest, this.s.asset)).usdt;
    const quoteOrderQty = floorToStep(usdt, "0.01");
    if (free < Number(quoteOrderQty)) {
      throw new Error(
        `the signal says buy for ${quoteOrderQty} USDT, but only ${usd(free)} USDT is free in Spot`,
      );
    }
    await this.#market({ side: "BUY", quoteOrderQty }, { day });
    await this.#ensureStop();
  }

  /** Before any request to Binance: whatever fails after this, it buys no more and the next run sells. */
  stop(why: string, limitAt?: number): void {
    this.#save({ stopped: why, ...(limitAt === undefined ? {} : { limitAt }) });
  }

  /** Sell what this program bought. Nothing else in the account is touched. */
  async sellAll(): Promise<void> {
    await this.#sync();
    if (this.s.stopAt !== null) await this.#sell();
  }
}

export async function loadFilters(rest: TrendDeps["rest"], asset: string): Promise<SymbolFilters> {
  const info = (await rest.exchangeInfo(symbolOf(asset))) as {
    symbols?: { status?: string; orderTypes?: string[]; quoteOrderQtyMarketAllowed?: boolean }[];
  };
  const symbol = info?.symbols?.[0];
  if (
    symbol?.status !== "TRADING" ||
    !["MARKET", "STOP_LOSS"].every((t) => symbol.orderTypes?.includes(t)) ||
    symbol.quoteOrderQtyMarketAllowed !== true
  ) {
    throw new Error(`Binance does not allow the orders this program needs on ${symbolOf(asset)} right now`);
  }
  return parseSymbolFilters(symbol);
}

/** Every check that can be made without placing an order; throws on the first that fails. */
export async function checkStart(
  rest: TrendDeps["rest"],
  asset: string,
  old: TrendState | null,
  money: number,
  /** USDT that the other coins may still spend. */
  reserved: number,
  now: number,
  dip = false,
): Promise<TrendState> {
  if (!(money >= 20)) throw new Error("the amount must be at least 20 USDT");
  // Another bot's fee can take a little of the BNB, and then a stop-loss for several buys is refused.
  if (dip && asset === "BNB")
    throw new Error("a dip buyer cannot trade BNB, because Binance takes fees from it");
  // Binance takes no order under 5 USDT, and a part must still be worth that at its stop-loss.
  if (dip && money < 50) {
    throw new Error(`a dip buyer needs at least 50 USDT, because it makes up to ${DIP_BUYS} buys`);
  }
  if (old && (old.stopAt !== null || old.pending !== null)) {
    throw new Error(`it still holds ${asset} or waits for an order; sell it first (sell-all)`);
  }
  const key = ((await rest.signed("GET", CREDENTIAL_RESTRICTION_PATH)) ?? {}) as Record<string, unknown>;
  if (key["enableWithdrawals"] !== false) throw new Error("turn withdrawals OFF for this API key");
  if (key["ipRestrict"] !== true) throw new Error("restrict this API key to your server's IP address");
  if (key["enableSpotAndMarginTrading"] !== true) throw new Error("turn Spot trading on for this API key");
  // Anything else that is on is refused, also a permission this code has never heard of.
  const allowed = ["ipRestrict", "enableReading", "enableSpotAndMarginTrading"];
  const extra = Object.keys(key).filter((k) => key[k] === true && !allowed.includes(k));
  if (extra.length > 0) throw new Error(`turn off ${extra.join(", ")} for this API key`);
  const f = await loadFilters(rest, asset);
  if ((await openStop(rest, asset)) !== null) {
    throw new Error(`a stop-loss from this program is still open on Binance: sell that ${asset} there first`);
  }
  const { free } = (await balances(rest, asset)).usdt;
  if (free < money + reserved) {
    const kept = reserved > 0 ? `, and your other coins may still spend ${usd(reserved)} of it` : "";
    throw new Error(`only ${usd(free)} USDT is free in Spot${kept}`);
  }
  const price = await priceNow(rest, asset);
  const first = dip ? money / DIP_BUYS : money;
  // Binance checks these like real orders, but does not place them.
  for (const params of [
    { side: "BUY", type: "MARKET", quoteOrderQty: floorToStep(first, "0.01") },
    {
      side: "SELL",
      type: "STOP_LOSS",
      quantity: floorToStep(first / price, f.stepSize),
      stopPrice: floorToStep(price * STOP_AT, f.tickSize),
    },
  ]) {
    try {
      await rest.signed("POST", "/api/v3/order/test", { symbol: symbolOf(asset), ...params });
    } catch (e) {
      if (placementRefusal(e) !== "insufficient balance") throw e; // it does not own the coin yet
    }
  }
  return {
    asset,
    startedAt: now,
    money,
    cash: money,
    coin: 0,
    stopAt: null,
    stop: null,
    pending: null,
    boughtDay: "",
    waitUntil: old?.waitUntil ?? 0, // starting again does not shorten the wait after a stop-loss
    stopped: null,
    ...(dip ? { dip: { part: 0, buys: 0, last: 0 } } : {}),
    ...(old?.limitAt === undefined ? {} : { limitAt: old.limitAt }),
    warned: "",
  };
}

const USAGE = `Usage (REAL money, on your live Binance account):
  start AMOUNT [COIN]    check everything, then let it trade this much USDT (BTC if no coin is named)
  start-dip AMOUNT [COIN]  the same as a dip buyer: up to ${DIP_BUYS} equal buys, each ${DIP_GAP * 100}% below the last
  run [COIN]             one check of the signal; the control page does this every hour
  sell-all [COIN]        sell what it bought and stop
  pause, resume [COIN]   stop or allow new buys; what it holds is still protected and sold on CLOSE
  (nothing)              show what it holds
Without a coin, a command is for every coin it trades. COIN is a name such as ETH.`;

/** Every command takes its turn on this one lock, whatever its coin, because the coins share one account:
 *  two starts must not count the same USDT, and a fee paid in BNB must not come from BNB that was just
 *  bought and has no stop-loss yet. */
const ACCOUNT_LOCK = trendFile("BTC");
/** Longer than the time between two tries in takeTurn, so that whoever waits goes first. */
export const GIVE_WAY_MS = 2_500;

/** Commands wait for their turn: an hourly run can be busy for many minutes exactly when Binance is in
 *  trouble, and a refused sell-all would stop nothing. The hourly run itself does not wait; it comes again. */
export async function takeTurn<T>(
  command: string,
  acquire: () => T,
  sleep: (ms: number) => Promise<void>,
  tell: (text: string) => void,
): Promise<T> {
  for (let waited = 0; ; waited += 2) {
    try {
      return acquire();
    } catch (e) {
      const why = (e as Error).message;
      const busy = why.includes("already held");
      if (command === "run" || !busy || waited >= 3600) {
        const notStopped = command === "sell-all" ? "NOTHING WAS STOPPED OR SOLD. " : "";
        const hint = busy ? "another command is running; try again in a few minutes" : "cannot start";
        throw new Error(`${notStopped}${hint} (${why})`, { cause: e });
      }
      if (waited === 0) {
        const yet = command === "sell-all" ? "NOTHING IS STOPPED YET: keep" : "Nothing is changed yet: keep";
        tell(
          `A check or another command is still running. Waiting for it to finish. ${yet} this open, or press Ctrl-C to cancel.`,
        );
      }
      await sleep(2000);
    }
  }
}

export type Command = "start" | "start-dip" | "run" | "sell-all" | "pause" | "resume";

export interface CommandDeps {
  rest: TrendDeps["rest"];
  /** Tells the operator on Telegram; false when it did not arrive. */
  send: (text: string, asset: string) => Promise<boolean>;
  log: (text: string) => void;
  /** Says that it waits for another command. */
  tell: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Called when it has its turn. From here on it must not be cut off halfway. */
  gotTurn: () => void | Promise<void>;
  /** When the shared limit was last reached, for when the disk is full and no record can keep it. */
  limit?: { at: number };
}

const LIMIT_REACHED = `all bots together reached their loss limit of -${TOTAL_LIMIT * 100}%`;

/** When the shared limit was last reached, or 0. A damaged record is left to its own check. */
const lastLimit = (d: CommandDeps): number =>
  Math.max(
    d.limit?.at ?? 0,
    ...trendAssets().map((asset) => {
      try {
        return loadTrend(asset)?.limitAt ?? 0;
      } catch {
        return 0;
      }
    }),
  );

/** Loads one coin's trader; what it says is kept until the end of the command. */
function open(asset: string, d: CommandDeps): { trend: Trend; said: string[] } {
  const state = loadTrend(asset);
  if (state === null)
    throw new Error(`not started, or ${trendFile(asset)} was lost: check Binance, then run start`);
  const said: string[] = [];
  const say = (t: string): void => void said.push(t);
  return {
    trend: new Trend({ rest: d.rest, save: saveTrend, say, now: Date.now, sleep: d.sleep }, state),
    said,
  };
}

/** Tells what a run or a sale did. Returns what went wrong, or null. */
async function report(
  asset: string,
  said: readonly string[],
  problem: string | null,
  trend: Trend | null,
  d: CommandDeps,
): Promise<string | null> {
  const failure = problem === null ? null : `PROBLEM: ${problem}`;
  // The same problem is sent once a day, not every hour.
  const warning = failure && `${new Date().toISOString().slice(0, 10)} ${failure}`;
  const repeated = warning !== null && trend?.s.warned === warning;
  if (failure !== null && repeated) d.log(failure);
  const text = [...said, ...(failure !== null && !repeated ? [failure] : [])].join("\n");
  const delivered = text === "" || (await d.send(text, asset));
  if (trend && warning !== null && !repeated && delivered) {
    try {
      saveTrend({ ...trend.s, warned: warning });
    } catch (e) {
      d.log((e as Error).message); // a full disk: the other coins must still be reported
    }
  }
  if (trend) d.log(formatTrend(trend.s, Date.now()));
  return failure ?? (delivered ? null : "PROBLEM: a Telegram message did not arrive");
}

/** Its turn is taken. All of them stop before the first one is sold, and the messages come last: neither
 *  a failing sale nor a slow Telegram holds up the next coin. */
async function sell(
  assets: readonly string[],
  d: CommandDeps,
  why = "you ran sell-all",
  limitAt?: number,
): Promise<Map<string, string | null>> {
  const sales = assets.map((asset) => {
    const sale = {
      asset,
      trend: null as Trend | null,
      said: [] as string[],
      stopped: false,
      problem: null as string | null,
    };
    try {
      Object.assign(sale, open(asset, d));
      sale.trend!.stop(why, limitAt);
      sale.stopped = true;
    } catch (e) {
      sale.problem = `NOTHING WAS STOPPED OR SOLD (${why}). ${(e as Error).message}`;
    }
    return sale;
  });
  for (const sale of sales) {
    if (!sale.stopped) continue;
    try {
      await sale.trend!.sellAll();
      sale.said.push(`Everything it bought is sold, and it has stopped: ${why}.`);
    } catch (e) {
      sale.problem = `${(e as Error).message}\nIt has stopped and buys no more, but may still hold ${sale.asset}. The next check tries again to sell it.`;
    }
  }
  const results = new Map<string, string | null>();
  for (const { asset, said, problem, trend } of sales) {
    results.set(asset, await report(asset, said, problem, trend, d));
  }
  return results;
}

/** Sells every coin and stops. Returns what went wrong for each coin it was for; throws when nothing was
 *  done at all. */
export async function sellEverything(d: CommandDeps): Promise<Map<string, string | null>> {
  const lock = await takeTurn("sell-all", () => acquireDatabaseLock(ACCOUNT_LOCK), d.sleep, d.tell);
  try {
    await d.gotTurn();
    // Only now: a start that was still busy has its record by this time.
    return await sell(activeAssets(), d);
  } finally {
    lock.release();
  }
}

/** After the coins are checked: at the shared loss limit it sells everything and stops, and it counts what
 *  all bots earned together. Returns what went wrong with a sale, which is already told; throws when the
 *  limit or the result could not be worked out, which is not. */
export async function checkTotal(d: CommandDeps): Promise<string | null> {
  const lock = await takeTurn("run", () => acquireDatabaseLock(ACCOUNT_LOCK), d.sleep, d.tell);
  try {
    await d.gotTurn();
    const load = (): TrendState[] => trendAssets().map((a) => loadTrend(a)!);
    const states = load();
    if (!states.some(isActive) && allCounted(loadTotal(), states)) return null;
    // One that an earlier limit missed is stopped at its own check, and says nothing about the others.
    const missed = lastLimit(d);
    const running = states.filter((s) => s.stopped === null && s.startedAt > missed);
    const problems: string[] = [];
    // First, and without the count: the limit must also work when bots.json cannot be read or written.
    if (sharedLimit(running, await pricesOf(d.rest, running)).reached) {
      const limitAt = Date.now();
      if (d.limit) d.limit.at = limitAt;
      const assets = running.map((s) => s.asset);
      const results = await sell(assets, d, LIMIT_REACHED, limitAt);
      problems.push(...[...results.values()].filter((p) => p !== null));
    }
    try {
      const now = Date.now();
      const after = load();
      saveTotal(withPoint(count(loadTotal(), after, await pricesOf(d.rest, after), now), now));
    } catch (e) {
      throw new Error([...problems, (e as Error).message].join("\n"), { cause: e });
    }
    return problems.length === 0 ? null : problems.join("\n");
  } finally {
    lock.release();
  }
}

/** One command for one coin, from the terminal or the control page. Returns what went wrong, or null;
 *  throws when nothing was done at all. */
export async function runCommand(
  command: Command,
  asset: string,
  amount: number,
  d: CommandDeps,
): Promise<string | null> {
  const lock = await takeTurn(command, () => acquireDatabaseLock(ACCOUNT_LOCK), d.sleep, d.tell);
  try {
    await d.gotTurn();
    if (command === "start" || command === "start-dip") {
      const before = trendAssets().map((a) => loadTrend(a)!);
      const others = before.filter((s) => s.asset !== asset && isActive(s));
      if (others.length >= MAX_COINS) {
        throw new Error(
          `it already trades ${others.map((o) => o.asset).join(", ")}, and ${MAX_COINS} coins is the most. Stop one first`,
        );
      }
      const reserved = others.reduce((n, o) => n + (o.stopped === null ? o.cash : 0), 0);
      const old = before.find((s) => s.asset === asset) ?? null;
      // Always later than the last limit and the last start, also when the server's clock was set back.
      const startedAt = Math.max(Date.now(), lastLimit(d) + 1, (old?.startedAt ?? 0) + 1);
      const state = await checkStart(
        d.rest,
        asset,
        old,
        amount,
        reserved,
        startedAt,
        command === "start-dip",
      );
      // The old record of this coin is counted once more, because the new one replaces it.
      const total = count(loadTotal(), [...before, state], await pricesOf(d.rest, before), Date.now());
      const ready = `all checks passed. From the next hourly check it trades ${amount} USDT of real money. It ${formatTrend(state, Date.now())}.`;
      if (!(await d.send(ready, asset))) {
        throw new Error("the Telegram message did not arrive, so it was not started");
      }
      saveTotal(withPoint(total, Date.now())); // first: if it fails, nothing was started
      saveTrend(state);
      return null;
    }
    if (command === "pause" || command === "resume") {
      const state = loadTrend(asset);
      if (state === null) throw new Error("not started yet");
      const next = { ...state, paused: command === "pause" };
      saveTrend(next);
      const what = command === "pause" ? "paused" : "resumed";
      await d.send(`you ${what} new buys. It ${formatTrend(next, Date.now())}.`, asset);
      return null;
    }
    if (command === "sell-all") return (await sell([asset], d)).get(asset)!;
    let opened: ReturnType<typeof open> | null = null;
    let problem: string | null = null;
    try {
      opened = open(asset, d);
      const { trend, said } = opened;
      const limitAt = lastLimit(d);
      if (trend.s.stopped === null && trend.s.startedAt <= limitAt) {
        // It could not be stopped when the limit was reached. Now, before it can buy again.
        trend.stop(LIMIT_REACHED, limitAt);
        said.push(`It has stopped: ${LIMIT_REACHED}.`);
      }
      await trend.run();
    } catch (e) {
      problem = (e as Error).message;
    }
    return await report(asset, opened?.said ?? [], problem, opened?.trend ?? null, d);
  } finally {
    lock.release();
  }
}

async function main(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === undefined) {
    const all = formatTrends(Date.now());
    console.log(`${all === null ? "Not started." : `Trend trader: it ${all}`}\n\n${USAGE}`);
    return;
  }
  const starts = command === "start" || command === "start-dip";
  const amount = starts ? rest.shift() : "0";
  const coin = rest.shift()?.toUpperCase();
  if (
    !["start", "start-dip", "run", "sell-all", "pause", "resume"].includes(command) ||
    !/^\d+(\.\d+)?$/.test(amount ?? "") ||
    (coin !== undefined && !isAsset(coin)) ||
    rest.length > 0
  ) {
    throw new Error(USAGE);
  }
  const { rest: binance, alerts } = connect();
  /** Ctrl-C while a command waits. Node can be a container's first process, where Ctrl-C does nothing
   *  unless it is handled. Once a command has its turn, a sale must not be cut off halfway. */
  const cancel = (): void => {
    console.error(
      command === "sell-all" ? "Cancelled. NOTHING WAS STOPPED OR SOLD." : "Cancelled while it waited.",
    );
    process.exit(130);
  };
  const stopListening = (): void => void process.off("SIGINT", cancel).off("SIGTERM", cancel);
  const deps = (): CommandDeps => {
    stopListening(); // still there when the coin before this one never got its turn
    process.on("SIGINT", cancel).on("SIGTERM", cancel);
    return {
      rest: binance,
      send: async (text, asset) => {
        console.log(`${asset}: ${text}`);
        return alerts.send(`Trend trader ${asset}: ${text}`);
      },
      log: console.log,
      tell: console.error,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      gotTurn: async () => {
        await new Promise((r) => setImmediate(r)); // deliver a Ctrl-C that came during the last try
        stopListening();
      },
    };
  };
  // Exit 1 also stops a cron line's ping, so the outside watchdog speaks up.
  const failed = (): void => void (process.exitCode = 1);
  if (command === "sell-all" && coin === undefined && trendAssets().length > 0) {
    const results = await sellEverything(deps());
    if (results.size === 0) console.log("Nothing is held, and every coin has already stopped.");
    if ([...results.values()].some((problem) => problem !== null)) failed();
    return;
  }
  const active = activeAssets();
  // Nothing started: BTC, so that a lost record is reported and not passed over.
  const coins = coin !== undefined ? [coin] : starts || trendAssets().length === 0 ? ["BTC"] : active;
  for (const [i, asset] of coins.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, GIVE_WAY_MS));
    try {
      if ((await runCommand(command as Command, asset, Number(amount), deps())) !== null) failed();
    } catch (e) {
      console.error(`${asset}: ${(e as Error).message}`);
      failed();
    }
  }
  if (command === "run" && coin === undefined) {
    await new Promise((r) => setTimeout(r, GIVE_WAY_MS));
    if ((await checkTotal(deps())) !== null) failed();
  }
}

/** The live exchange and Telegram, with the keys from the environment. */
export function connect(): { rest: BinanceRest; alerts: TelegramAlerts } {
  const keys = loadCredentials({ telegramEnabled: true });
  return {
    rest: new BinanceRest({ useTestnet: false, apiKey: keys.apiKey, apiSecret: keys.apiSecret }),
    alerts: new TelegramAlerts({
      enabled: true,
      botToken: keys.telegramBotToken,
      chatId: keys.telegramChatId,
      retryDelaysMs: [2_000, 10_000],
      onEvent: (m) => console.error(m),
    }),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
}
