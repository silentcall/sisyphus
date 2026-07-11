import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { MarketStream, UserDataStream, type WsLike, type ExecutionReport, type MarketStreamOptions } from "./binanceWs.js";
import type { Candle } from "./regime.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class FakeWs extends EventEmitter implements WsLike {
  closedByClient = false;
  override on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }
  close(): void {
    if (this.closedByClient) return;
    this.closedByClient = true;
    queueMicrotask(() => this.emit("close"));
  }
}

/** Factory recording sockets; behavior: "open" connects next tick, "die" closes next tick. */
function fakeFactory(behavior: "open" | "die") {
  const sockets: FakeWs[] = [];
  const urls: string[] = [];
  const factory = (url: string): WsLike => {
    const ws = new FakeWs();
    sockets.push(ws);
    urls.push(url);
    queueMicrotask(() => {
      if (behavior === "open") ws.emit("open");
      else ws.emit("close");
    });
    return ws;
  };
  return { factory, sockets, urls };
}

function marketStream(over: Partial<MarketStreamOptions>, factory: (url: string) => WsLike) {
  const candles: Candle[] = [];
  const books: [number, number][] = [];
  const stales: number[] = [];
  const fatals: string[] = [];
  const stream = new MarketStream({
    symbol: "BTCUSDT",
    useTestnet: true,
    staleDataHaltSec: 10,
    onCandleClose: (c) => candles.push(c),
    onBookTicker: (b, a) => books.push([b, a]),
    onStale: (ms) => stales.push(ms),
    onFatal: (r) => fatals.push(r),
    wsFactory: factory,
    backoffBaseMs: 5,
    staleCheckIntervalMs: 5,
    stableConnectionMs: 10_000,
    ...over,
  });
  return { stream, candles, books, stales, fatals };
}

function klineMsg(x: boolean, close = 60123.45): string {
  return JSON.stringify({
    stream: "btcusdt@kline_1m",
    data: {
      e: "kline",
      k: { t: 1750000000000, o: "60100.00", h: "60200.00", l: "60050.00", c: String(close), x },
    },
  });
}

test("market stream: only CLOSED klines become candles", async () => {
  const { factory, sockets, urls } = fakeFactory("open");
  const { stream, candles } = marketStream({}, factory);
  stream.start();
  await sleep(5);
  assert.ok(urls[0]!.startsWith("wss://stream.testnet.binance.vision/stream?streams=btcusdt@kline_1m/"));

  sockets[0]!.emit("message", klineMsg(false));
  sockets[0]!.emit("message", klineMsg(true));
  assert.equal(candles.length, 1);
  assert.deepEqual(candles[0], {
    openTime: 1750000000000, open: 60100, high: 60200, low: 60050, close: 60123.45,
  });
  stream.stop();
});

test("market stream: bookTicker parses bid/ask", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, books } = marketStream({}, factory);
  stream.start();
  await sleep(5);
  sockets[0]!.emit("message", JSON.stringify({
    stream: "btcusdt@bookTicker",
    data: { u: 1, s: "BTCUSDT", b: "59997.00", B: "1", a: "60003.00", A: "2" },
  }));
  assert.deepEqual(books, [[59997, 60003]]);
  stream.stop();
});

test("staleness watchdog fires once per silent episode and re-arms on data", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, stales } = marketStream({ staleDataHaltSec: 0.03 }, factory);
  stream.start();
  await sleep(60);
  assert.equal(stales.length, 1, "stale must fire exactly once while silent");
  assert.ok(stales[0]! >= 30);

  sockets[0]!.emit("message", klineMsg(false)); // any market message resets
  await sleep(60);
  assert.equal(stales.length, 2, "watchdog re-arms after data resumes");
  stream.stop();
});

test("reconnects with backoff after a drop", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, books } = marketStream({}, factory);
  stream.start();
  await sleep(5);
  assert.equal(sockets.length, 1);

  sockets[0]!.emit("close");
  await sleep(30);
  assert.equal(sockets.length, 2, "a new socket must be created after backoff");

  sockets[1]!.emit("message", JSON.stringify({
    stream: "btcusdt@bookTicker",
    data: { b: "1.00", a: "2.00" },
  }));
  assert.equal(books.length, 1, "new connection is live");
  stream.stop();
});

test("retry budget exhaustion is fatal (Layer-2 halt path)", async () => {
  const { factory, sockets } = fakeFactory("die");
  const { stream, fatals } = marketStream({ maxReconnectAttempts: 3 }, factory);
  stream.start();
  await sleep(150);
  assert.equal(fatals.length, 1);
  assert.ok(fatals[0]!.includes("retry budget exhausted"), fatals[0]);
  assert.equal(sockets.length, 4, "initial + 3 retries, then stop");
  stream.stop();
});

function userStream(factory: (url: string) => WsLike, keepAliveIntervalMs = 60_000) {
  let keyCounter = 0;
  const keepAlives: string[] = [];
  const reports: ExecutionReport[] = [];
  const fatals: string[] = [];
  const created: string[] = [];
  const stream = new UserDataStream({
    useTestnet: true,
    createListenKey: async () => {
      const key = `key-${++keyCounter}`;
      created.push(key);
      return key;
    },
    keepAliveListenKey: async (k) => {
      keepAlives.push(k);
    },
    onExecutionReport: (r) => reports.push(r),
    onFatal: (r) => fatals.push(r),
    wsFactory: factory,
    keepAliveIntervalMs,
    backoffBaseMs: 5,
  });
  return { stream, created, keepAlives, reports, fatals };
}

function executionReportMsg(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    e: "executionReport", E: 1750000000123, s: "BTCUSDT",
    c: "g1_B_L3_abc", C: "", S: "BUY", i: 42, X: "FILLED",
    z: "0.00016", Z: "8.48", l: "0.00008", L: "53000.00",
    n: "0.00636", N: "USDT",
    ...over,
  });
}

test("user stream: connects with a listenKey and normalizes executionReports", async () => {
  const { factory, sockets, urls } = fakeFactory("open");
  const { stream, created, reports } = userStream(factory);
  stream.start();
  await sleep(10);
  assert.deepEqual(created, ["key-1"]);
  assert.ok(urls[0]!.endsWith("/ws/key-1"));

  sockets[0]!.emit("message", executionReportMsg());
  assert.equal(reports.length, 1);
  const r = reports[0]!;
  assert.equal(r.clientOrderId, "g1_B_L3_abc");
  assert.equal(r.status, "FILLED");
  assert.equal(r.executedQty, "0.00016");
  assert.equal(r.commission, 0.00636);
  assert.equal(r.commissionAsset, "USDT");
  stream.stop();
});

test("user stream: CANCELED reports carry the ORIGINAL clientOrderId (field C)", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, reports } = userStream(factory);
  stream.start();
  await sleep(10);
  sockets[0]!.emit("message", executionReportMsg({
    X: "CANCELED", c: "cancel_req_9", C: "g1_S_L4_orig",
  }));
  assert.equal(reports[0]!.clientOrderId, "g1_S_L4_orig");
  stream.stop();
});

test("user stream: listenKeyExpired triggers a fresh key and reconnect", async () => {
  const { factory, sockets, urls } = fakeFactory("open");
  const { stream, created } = userStream(factory);
  stream.start();
  await sleep(10);
  sockets[0]!.emit("message", JSON.stringify({ e: "listenKeyExpired" }));
  await sleep(40);
  assert.deepEqual(created, ["key-1", "key-2"]);
  assert.ok(urls[1]!.endsWith("/ws/key-2"));
  stream.stop();
});

test("user stream: keepalive pings the current listenKey on the interval", async () => {
  const { factory } = fakeFactory("open");
  const { stream, keepAlives } = userStream(factory, 15);
  stream.start();
  await sleep(60);
  assert.ok(keepAlives.length >= 2, `expected >=2 keepalives, got ${keepAlives.length}`);
  assert.ok(keepAlives.every((k) => k === "key-1"));
  stream.stop();
});

test("non-executionReport user events are ignored", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, reports, fatals } = userStream(factory);
  stream.start();
  await sleep(10);
  sockets[0]!.emit("message", JSON.stringify({ e: "outboundAccountPosition", B: [] }));
  sockets[0]!.emit("message", "not json at all");
  assert.equal(reports.length, 0);
  assert.equal(fatals.length, 0);
  stream.stop();
});
