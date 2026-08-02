import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  MarketStream,
  UserDataStream,
  type WsLike,
  type ExecutionReport,
  type MarketStreamOptions,
} from "./binanceWs.js";
import type { Candle } from "./regime.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll for a condition instead of sleeping a fixed span: under full-suite
 *  load a timer can overrun by tens of ms, which fixed sleeps mistake for
 *  extra silence. */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

class FakeWs extends EventEmitter implements WsLike {
  closedByClient = false;
  sent: string[] = [];
  pings = 0;
  /** Mirrors real `ws` readyState (0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED). */
  readyState = 0;
  /** When true, liveness probes are answered like a live-but-quiet connection. */
  autoPong = false;
  override on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {
    this.pings++;
    if (this.autoPong) queueMicrotask(() => this.emit("pong"));
  }
  close(): void {
    if (this.closedByClient) return;
    this.closedByClient = true;
    this.readyState = 3;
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
      if (behavior === "open") {
        ws.readyState = 1;
        ws.emit("open");
      } else {
        ws.readyState = 3;
        ws.emit("close");
      }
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
    openTime: 1750000000000,
    open: 60100,
    high: 60200,
    low: 60050,
    close: 60123.45,
  });
  stream.stop();
});

test("market stream: bookTicker parses bid/ask", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, books } = marketStream({}, factory);
  stream.start();
  await sleep(5);
  sockets[0]!.emit(
    "message",
    JSON.stringify({
      stream: "btcusdt@bookTicker",
      data: { u: 1, s: "BTCUSDT", b: "59997.00", B: "1", a: "60003.00", A: "2" },
    }),
  );
  assert.deepEqual(books, [[59997, 60003]]);
  stream.stop();
});

test("dead connection: probe goes unanswered, stale fires, socket is rebuilt", async (t) => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, stales } = marketStream({ staleDataHaltSec: 0.03 }, factory);
  stream.start();
  t.after(() => stream.stop());
  await waitFor(() => stales.length >= 1, "staleness on the silent socket");
  assert.ok(stales[0]! >= 30);
  assert.ok(sockets[0]!.pings >= 1, "watchdog must probe before declaring staleness");
  // A half-open socket never emits close on its own — staleness must tear it
  // down so the reconnect path builds a fresh one (the 2026-07-17 outage bug).
  assert.equal(sockets[0]!.closedByClient, true, "stale connection must be torn down");
  await waitFor(() => sockets.length >= 2, "a replacement socket");

  const before = stales.length;
  sockets[sockets.length - 1]!.emit("message", klineMsg(false)); // data resumes
  await waitFor(() => stales.length > before, "the watchdog to re-arm after data resumes");
});

test("stale teardown prefers terminate() when the socket supports it", async (t) => {
  const { factory, sockets } = fakeFactory("open");
  let terminated = 0;
  const withTerminate = (url: string): WsLike => {
    const ws = factory(url) as FakeWs & { terminate?: () => void };
    ws.terminate = () => {
      terminated++;
      ws.close();
    };
    return ws;
  };
  const { stream, stales } = marketStream({ staleDataHaltSec: 0.03 }, withTerminate);
  stream.start();
  t.after(() => stream.stop());
  await waitFor(() => terminated >= 1, "terminate() on the stale socket");
  assert.ok(stales.length >= 1, "teardown must come from the staleness path");
  await waitFor(() => sockets.length >= 2, "a replacement socket");
});

test("quiet-but-alive connection: pong answers the probe, never goes stale", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, stales } = marketStream({ staleDataHaltSec: 0.03 }, factory);
  stream.start();
  await sleep(5);
  sockets[0]!.autoPong = true; // testnet-style silence: no data, but the socket answers

  await sleep(120); // several full stale windows with zero market messages
  assert.equal(stales.length, 0, "a live connection with a quiet book is NOT stale");
  assert.ok(sockets[0]!.pings >= 2, "watchdog keeps probing through the quiet stretch");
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

  sockets[1]!.emit(
    "message",
    JSON.stringify({
      stream: "btcusdt@bookTicker",
      data: { b: "1.00", a: "2.00" },
    }),
  );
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

const USER_API_KEY = "test-user-api-key";

function userStream(factory: (url: string) => WsLike) {
  const reports: ExecutionReport[] = [];
  const fatals: string[] = [];
  const events: string[] = [];
  const signedPayloads: string[] = [];
  const subscribed: number[] = [];
  const disconnected: number[] = [];
  const stream = new UserDataStream({
    useTestnet: true,
    apiKey: USER_API_KEY,
    sign: (payload) => {
      signedPayloads.push(payload);
      return `sig(${payload.length})`;
    },
    onExecutionReport: (r) => reports.push(r),
    onFatal: (r) => fatals.push(r),
    onEvent: (m) => events.push(m),
    onSubscribed: () => subscribed.push(subscribed.length),
    onDisconnected: () => disconnected.push(disconnected.length),
    wsFactory: factory,
    backoffBaseMs: 5,
    nowFn: () => 1750000000000,
  });
  return { stream, reports, fatals, events, signedPayloads, subscribed, disconnected };
}

/** The subscribe frame a FakeWs received, parsed. */
function sentSubscribe(ws: FakeWs): { id: string; method: string; params: Record<string, unknown> } {
  assert.ok(ws.sent.length >= 1, "no frame was sent");
  return JSON.parse(ws.sent[0]!) as { id: string; method: string; params: Record<string, unknown> };
}

/** Reply to the pending subscribe request. */
function replyToSubscribe(ws: FakeWs, over: Record<string, unknown> = {}): void {
  const req = sentSubscribe(ws);
  ws.emit("message", JSON.stringify({ id: req.id, status: 200, result: { subscriptionId: 0 }, ...over }));
}

test("user stream: connects to the ws-api and sends a signed signature subscription", async () => {
  const { factory, sockets, urls } = fakeFactory("open");
  const { stream, events, signedPayloads } = userStream(factory);
  stream.start();
  await sleep(10);

  assert.equal(urls[0], "wss://ws-api.testnet.binance.vision/ws-api/v3");
  const req = sentSubscribe(sockets[0]!);
  assert.equal(req.method, "userDataStream.subscribe.signature");
  assert.equal(req.params["apiKey"], USER_API_KEY);
  assert.equal(req.params["timestamp"], 1750000000000);
  // Payload: params except signature, alphabetical, k=v&k=v.
  assert.deepEqual(signedPayloads, [`apiKey=${USER_API_KEY}&timestamp=1750000000000`]);
  assert.equal(req.params["signature"], `sig(${signedPayloads[0]!.length})`);

  replyToSubscribe(sockets[0]!);
  assert.ok(
    events.some((e) => e.includes("subscribed (subscriptionId 0)")),
    events.join("|"),
  );
  stream.stop();
});

test("user stream: wrapped executionReport events are normalized", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, reports } = userStream(factory);
  stream.start();
  await sleep(10);
  replyToSubscribe(sockets[0]!);

  sockets[0]!.emit(
    "message",
    JSON.stringify({
      subscriptionId: 0,
      event: {
        e: "executionReport",
        E: 1750000000123,
        s: "BTCUSDT",
        c: "g1_B_L3_abc",
        C: "",
        S: "BUY",
        i: 42,
        x: "TRADE",
        X: "FILLED",
        t: 917,
        z: "0.00016",
        Z: "8.48",
        l: "0.00008",
        L: "53000.00",
        n: "0.00636",
        N: "USDT",
      },
    }),
  );
  assert.equal(reports.length, 1);
  const r = reports[0]!;
  assert.equal(r.clientOrderId, "g1_B_L3_abc");
  assert.equal(r.executionType, "TRADE");
  assert.equal(r.tradeId, 917);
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
  replyToSubscribe(sockets[0]!);
  sockets[0]!.emit(
    "message",
    JSON.stringify({
      subscriptionId: 0,
      event: {
        e: "executionReport",
        E: 1,
        s: "BTCUSDT",
        c: "cancel_req_9",
        C: "g1_S_L4_orig",
        S: "SELL",
        i: 43,
        X: "CANCELED",
        z: "0",
        Z: "0",
        l: "0",
        L: "0",
        n: "0",
      },
    }),
  );
  assert.equal(reports[0]!.clientOrderId, "g1_S_L4_orig");
  stream.stop();
});

test("user stream: a rejected subscription is FATAL (halt), not a retry loop", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, fatals } = userStream(factory);
  stream.start();
  await sleep(10);
  replyToSubscribe(sockets[0]!, {
    status: 401,
    result: undefined,
    error: { code: -2014, msg: "API-key format invalid." },
  });
  assert.equal(fatals.length, 1);
  assert.ok(fatals[0]!.includes("-2014"), fatals[0]);
  assert.ok(fatals[0]!.includes("API-key format invalid"));
  stream.stop();
});

test("user stream: resubscribes with a fresh request after a reconnect", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, signedPayloads } = userStream(factory);
  stream.start();
  await sleep(10);
  replyToSubscribe(sockets[0]!);

  sockets[0]!.emit("close");
  await sleep(30);
  assert.equal(sockets.length, 2, "reconnected");
  const second = sentSubscribe(sockets[1]!);
  assert.equal(second.method, "userDataStream.subscribe.signature");
  assert.notEqual(second.id, sentSubscribe(sockets[0]!).id, "each subscription gets a fresh request id");
  assert.equal(signedPayloads.length, 2, "signed again on reconnect");
  stream.stop();
});

test("bug fix: onSubscribed fires on the FIRST connection and again on every reconnect; onDisconnected marks the gap", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, subscribed, disconnected } = userStream(factory);
  stream.start();
  await sleep(10);
  replyToSubscribe(sockets[0]!);
  assert.equal(
    subscribed.length,
    1,
    "the host must be told about the FIRST subscription, not just reconnects",
  );
  assert.equal(disconnected.length, 0);

  sockets[0]!.emit("close");
  assert.equal(
    disconnected.length,
    1,
    "the gap begins the instant the socket closes, not after reconnect completes",
  );
  await sleep(30);
  assert.equal(sockets.length, 2, "reconnected");
  replyToSubscribe(sockets[1]!);
  assert.equal(
    subscribed.length,
    2,
    "the host must reconcile again on EVERY reconnect, not just the first connection",
  );
  stream.stop();
});

test("user stream: silent connection is probed, then rebuilt and resubscribed", async (t) => {
  const { factory, sockets } = fakeFactory("open");
  const signedPayloads: string[] = [];
  const stream = new UserDataStream({
    useTestnet: true,
    apiKey: USER_API_KEY,
    sign: (payload) => {
      signedPayloads.push(payload);
      return "sig";
    },
    onExecutionReport: () => {},
    onFatal: () => {},
    wsFactory: factory,
    backoffBaseMs: 5,
    staleReconnectSec: 0.03,
    staleCheckIntervalMs: 5,
  });
  stream.start();
  t.after(() => stream.stop());
  await waitFor(() => sockets[0]?.closedByClient === true, "teardown of the unresponsive stream");
  assert.ok(sockets[0]!.pings >= 1, "watchdog must probe the quiet connection first");
  await waitFor(() => sockets.length >= 2, "a replacement socket");
  await waitFor(() => signedPayloads.length >= 2, "resubscription on the replacement connection");
});

test("user stream: server pings keep a quiet connection alive (no reconnect)", async (t) => {
  const { factory, sockets } = fakeFactory("open");
  const stream = new UserDataStream({
    useTestnet: true,
    apiKey: USER_API_KEY,
    sign: () => "sig",
    onExecutionReport: () => {},
    onFatal: () => {},
    wsFactory: factory,
    backoffBaseMs: 5,
    staleReconnectSec: 0.03,
    staleCheckIntervalMs: 5,
  });
  stream.start();
  t.after(() => stream.stop());
  await waitFor(() => sockets.length >= 1, "the first socket");
  sockets[0]!.autoPong = true; // our probes answered, like the real 20s server pings
  sockets[0]!.emit("pong"); // reset the silence window in case start() was delayed
  await sleep(120);
  assert.equal(sockets.length, 1, "an alive-but-quiet user stream must not be rebuilt");
  assert.equal(sockets[0]!.closedByClient, false);
});

test("non-executionReport frames are ignored", async () => {
  const { factory, sockets } = fakeFactory("open");
  const { stream, reports, fatals } = userStream(factory);
  stream.start();
  await sleep(10);
  replyToSubscribe(sockets[0]!);
  sockets[0]!.emit(
    "message",
    JSON.stringify({ subscriptionId: 0, event: { e: "outboundAccountPosition", B: [] } }),
  );
  sockets[0]!.emit("message", JSON.stringify({ id: "someone-else", status: 200 }));
  sockets[0]!.emit("message", "not json at all");
  assert.equal(reports.length, 0);
  assert.equal(fatals.length, 0);
  stream.stop();
});
