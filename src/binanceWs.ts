// WebSocket layer (BUILD_SPEC.md Section 4): market stream (kline_1m +
// bookTicker) and user data stream (WebSocket API signature subscription,
// auto-reconnect with backoff, staleness watchdog).
//
// NOTE: Binance REMOVED the listenKey endpoints (POST /api/v3/userDataStream
// now returns HTTP 410 on live and testnet). The user data stream is obtained
// by connecting to the WebSocket API and sending
// `userDataStream.subscribe.signature` — works with any key type incl. HMAC.
// The server pings every 20s (the ws library auto-pongs) and drops connections
// at 24h; the shared reconnect handles that. No keepalive calls exist anymore.
//
// Architecture is WebSocket-first: REST exists only for startup, order
// placement/cancel, and reconciliation. If reconnects exceed the retry budget
// or market data goes stale, the engine must HALT — never trade blind.

import { randomUUID } from "node:crypto";
import WebSocket from "ws";

import type { Candle } from "./regime.js";

export const WS_LIVE_BASE = "wss://stream.binance.com:9443";
export const WS_TESTNET_BASE = "wss://stream.testnet.binance.vision";
export const WS_API_LIVE = "wss://ws-api.binance.com:443/ws-api/v3";
export const WS_API_TESTNET = "wss://ws-api.testnet.binance.vision/ws-api/v3";

/** Minimal surface we need from a WebSocket; lets tests inject fakes. */
export interface WsLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  send(data: string): void;
  /** WebSocket ping frame (liveness probe); real `ws` sockets have this. */
  ping?(): void;
  /** Connection state (0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED); real `ws` sockets have this. */
  readyState?: number;
  close(): void;
  /** Immediate teardown without a close handshake; real `ws` sockets have this. */
  terminate?(): void;
}

export type WsFactory = (url: string) => WsLike;

const defaultWsFactory: WsFactory = (url) => new WebSocket(url) as unknown as WsLike;

interface ReconnectOptions {
  wsFactory: WsFactory;
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Consecutive failed/unstable connections tolerated before onFatal. */
  maxReconnectAttempts: number;
  /** A connection open at least this long resets the attempt counter. */
  stableConnectionMs: number;
  onFatal: (reason: string) => void;
  onEvent: (message: string) => void;
}

/** Shared reconnect skeleton for both streams. */
abstract class ReconnectingStream {
  protected readonly ro: ReconnectOptions;
  #ws: WsLike | null = null;
  #attempts = 0;
  #stopped = false;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #stableTimer: NodeJS.Timeout | null = null;

  constructor(ro: ReconnectOptions) {
    this.ro = ro;
  }

  protected abstract url(): Promise<string> | string;
  protected abstract handleMessage(text: string): void;
  protected onOpen(): void {}
  protected onClosed(): void {}

  start(): void {
    this.#stopped = false;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#reconnectTimer = null;
    this.#stableTimer = null;
    this.#ws?.close();
    this.#ws = null;
  }

  /** Tear down the current socket so the normal reconnect path builds a fresh one.
   *  Uses terminate() when available: a half-open connection (dead peer, no TCP
   *  reset) never completes a close handshake, so close() alone can hang. */
  protected forceReconnect(reason: string): void {
    this.ro.onEvent(`reconnecting: ${reason}`);
    const ws = this.#ws;
    if (!ws) {
      this.#scheduleReconnect(reason);
      return;
    }
    if (ws.terminate) ws.terminate();
    else ws.close();
  }

  /** Send a frame on the current socket (no-op when disconnected). */
  protected sendFrame(data: string): void {
    this.#ws?.send(data);
  }

  /** Send a WebSocket ping frame (liveness probe; no-op when unsupported or
   *  the socket isn't OPEN yet — `ws` throws if you ping mid-handshake). */
  protected pingFrame(): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.ping?.();
  }

  /** Called on any WebSocket control frame (server ping / pong reply). */
  protected onControlFrame(): void {}

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let target: string;
    try {
      target = await this.url();
    } catch (e) {
      this.#scheduleReconnect(`failed to prepare connection: ${(e as Error).message}`);
      return;
    }
    if (this.#stopped) return;

    const ws = this.ro.wsFactory(target);
    this.#ws = ws;

    ws.on("open", () => {
      this.ro.onEvent("websocket connected");
      this.#stableTimer = setTimeout(() => {
        this.#attempts = 0;
      }, this.ro.stableConnectionMs);
      this.onOpen();
    });
    ws.on("message", (data) => {
      try {
        this.handleMessage(String(data));
      } catch {
        this.ro.onEvent("ignored unparseable websocket message");
      }
    });
    ws.on("error", (err) => {
      this.ro.onEvent(`websocket error: ${(err as Error)?.message ?? "unknown"}`);
    });
    ws.on("ping", () => this.onControlFrame()); // ws auto-pongs; both prove liveness
    ws.on("pong", () => this.onControlFrame());
    ws.on("close", () => {
      if (this.#stableTimer) clearTimeout(this.#stableTimer);
      this.#stableTimer = null;
      this.onClosed();
      if (!this.#stopped) this.#scheduleReconnect("connection closed");
    });
  }

  #scheduleReconnect(reason: string): void {
    if (this.#stopped || this.#reconnectTimer) return;
    this.#attempts++;
    if (this.#attempts > this.ro.maxReconnectAttempts) {
      this.ro.onFatal(
        `websocket retry budget exhausted (${this.ro.maxReconnectAttempts} attempts): ${reason}`,
      );
      return;
    }
    const delay = Math.min(this.ro.backoffBaseMs * 2 ** (this.#attempts - 1), this.ro.backoffCapMs);
    this.ro.onEvent(`websocket reconnect in ${delay}ms (attempt ${this.#attempts}): ${reason}`);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connect();
    }, delay);
  }
}

// ---------------------------------------------------------------------------
// Market stream
// ---------------------------------------------------------------------------

export interface MarketStreamOptions {
  symbol: string;
  useTestnet: boolean;
  /**
   * Halt when the market CONNECTION is unresponsive this long. Quiet markets
   * are not stale: bookTicker only emits on best-bid/ask changes (testnet can
   * be silent for long stretches), so past half this window we probe with a
   * WebSocket ping — a pong proves the feed is alive and our last price is
   * still current. No frames at all for the full window -> onStale (halt).
   */
  staleDataHaltSec: number;
  onCandleClose: (candle: Candle) => void;
  onBookTicker: (bid: number, ask: number) => void;
  onStale: (silentForMs: number) => void;
  onFatal: (reason: string) => void;
  onEvent?: (message: string) => void;
  wsFactory?: WsFactory;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxReconnectAttempts?: number;
  stableConnectionMs?: number;
  staleCheckIntervalMs?: number;
  nowFn?: () => number;
}

export class MarketStream extends ReconnectingStream {
  readonly #opts: MarketStreamOptions;
  readonly #nowFn: () => number;
  /** Last proof the connection is alive: data frame OR ping/pong control frame. */
  #lastLivenessAt: number;
  #staleTimer: NodeJS.Timeout | null = null;
  #staleReported = false;
  #probeSent = false;

  constructor(opts: MarketStreamOptions) {
    super({
      wsFactory: opts.wsFactory ?? defaultWsFactory,
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffCapMs: opts.backoffCapMs ?? 60_000,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 10,
      stableConnectionMs: opts.stableConnectionMs ?? 5000,
      onFatal: opts.onFatal,
      onEvent: opts.onEvent ?? (() => {}),
    });
    this.#opts = opts;
    this.#nowFn = opts.nowFn ?? Date.now;
    this.#lastLivenessAt = this.#nowFn();
  }

  protected url(): string {
    const base = this.#opts.useTestnet ? WS_TESTNET_BASE : WS_LIVE_BASE;
    const s = this.#opts.symbol.toLowerCase();
    return `${base}/stream?streams=${s}@kline_1m/${s}@bookTicker`;
  }

  override start(): void {
    this.#liveness();
    super.start();
    const interval = this.#opts.staleCheckIntervalMs ?? 1000;
    this.#staleTimer = setInterval(() => this.#checkStale(), interval);
  }

  override stop(): void {
    if (this.#staleTimer) clearInterval(this.#staleTimer);
    this.#staleTimer = null;
    super.stop();
  }

  protected override onOpen(): void {
    this.#liveness(); // a fresh connection starts a fresh watchdog window
  }

  protected override onControlFrame(): void {
    this.#liveness(); // pong to our probe (or a server ping): connection is alive
  }

  /** Milliseconds since the connection last proved it was alive. */
  get silentForMs(): number {
    return this.#nowFn() - this.#lastLivenessAt;
  }

  #liveness(): void {
    this.#lastLivenessAt = this.#nowFn();
    this.#staleReported = false;
    this.#probeSent = false;
  }

  #checkStale(): void {
    const silent = this.silentForMs;
    const haltMs = this.#opts.staleDataHaltSec * 1000;
    // Quiet for half the window: ask the socket directly instead of guessing.
    // The probe always gets at least one check interval to be answered — even
    // when a delayed timer discovers the silence late, we never probe and
    // declare death in the same breath.
    if (!this.#probeSent) {
      if (silent > haltMs / 2) {
        this.#probeSent = true;
        this.pingFrame();
      }
      return;
    }
    if (silent > haltMs && !this.#staleReported) {
      this.#staleReported = true;
      this.#opts.onStale(silent);
      // A half-open socket emits no close event, so nothing else would ever
      // rebuild the connection — tear it down and let the backoff path retry.
      this.forceReconnect(`market data stale for ${(silent / 1000).toFixed(1)}s`);
    }
  }

  protected handleMessage(text: string): void {
    this.#liveness();

    const msg = JSON.parse(text) as { stream?: string; data?: Record<string, unknown> };
    if (!msg.stream || !msg.data) return;

    if (msg.stream.endsWith("@kline_1m")) {
      const k = msg.data["k"] as Record<string, unknown> | undefined;
      if (k && k["x"] === true) {
        this.#opts.onCandleClose({
          openTime: Number(k["t"]),
          open: Number(k["o"]),
          high: Number(k["h"]),
          low: Number(k["l"]),
          close: Number(k["c"]),
        });
      }
    } else if (msg.stream.toLowerCase().endsWith("@bookticker")) {
      this.#opts.onBookTicker(Number(msg.data["b"]), Number(msg.data["a"]));
    }
  }
}

// ---------------------------------------------------------------------------
// User data stream
// ---------------------------------------------------------------------------

/** Normalized executionReport. clientOrderId is always the ORIGINAL order's id
 *  (Binance moves it to field C on cancels). */
export interface ExecutionReport {
  symbol: string;
  clientOrderId: string;
  orderId: number;
  side: "BUY" | "SELL";
  executionType: string;
  status: string;
  /** Symbol-scoped Binance trade id (field t); -1 on non-trade transitions. */
  tradeId: number;
  /** Cumulative filled quantity (field z). */
  executedQty: string;
  /** Cumulative quote transacted (field Z). */
  cummulativeQuoteQty: string;
  lastExecutedQty: string;
  lastExecutedPrice: string;
  commission: number;
  commissionAsset: string | null;
  eventTime: number;
}

/** Normalize a raw executionReport payload (exported for tests). */
export function normalizeExecutionReport(msg: Record<string, unknown>): ExecutionReport {
  const cancelOriginal =
    typeof msg["C"] === "string" && msg["C"] !== "" && msg["C"] !== "null" ? msg["C"] : null;
  return {
    symbol: String(msg["s"]),
    clientOrderId: cancelOriginal ?? String(msg["c"]),
    orderId: Number(msg["i"]),
    side: msg["S"] === "SELL" ? "SELL" : "BUY",
    executionType: typeof msg["x"] === "string" ? msg["x"] : "",
    status: String(msg["X"]),
    tradeId: Number(msg["t"] ?? -1),
    executedQty: String(msg["z"]),
    cummulativeQuoteQty: String(msg["Z"]),
    lastExecutedQty: String(msg["l"]),
    lastExecutedPrice: String(msg["L"]),
    commission: Number(msg["n"] ?? 0),
    commissionAsset: typeof msg["N"] === "string" ? msg["N"] : null,
    eventTime: Number(msg["E"]),
  };
}

export interface UserDataStreamOptions {
  useTestnet: boolean;
  apiKey: string;
  /**
   * Sign the exact payload string (params sorted alphabetically, `k=v` joined
   * with `&`). HMAC keys return hex; Ed25519 keys return base64. Keeping the
   * secret behind this callback keeps it out of the WebSocket layer.
   */
  sign: (payload: string) => string;
  onExecutionReport: (report: ExecutionReport) => void;
  onFatal: (reason: string) => void;
  /**
   * Fires every time the subscription is CONFIRMED (status 200) — including
   * every reconnect, not just the first connection. The host must treat this
   * as "the stream is back, but anything could have happened while it was
   * down" and reconcile before resuming order placement (correctness review,
   * 2026-07-18, finding #3: a reconnect alone previously resumed trading with
   * no re-sync, so a fill during the gap could go undetected indefinitely).
   */
  onSubscribed?: () => void;
  /** Fires the moment the underlying socket closes — a fill gap begins here,
   *  before the reconnect/backoff path even starts. */
  onDisconnected?: () => void;
  onEvent?: (message: string) => void;
  wsFactory?: WsFactory;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxReconnectAttempts?: number;
  stableConnectionMs?: number;
  /**
   * Reconnect when the connection is unresponsive this long. The server pings
   * every 20s, so a healthy connection is never silent for a minute; past half
   * this window we probe with a WebSocket ping. Unlike the market stream this
   * does not halt — a resubscribe restores the stream, and the host's
   * onSubscribed-triggered reconciliation covers fills missed during the gap.
   */
  staleReconnectSec?: number;
  staleCheckIntervalMs?: number;
  nowFn?: () => number;
}

export class UserDataStream extends ReconnectingStream {
  readonly #opts: UserDataStreamOptions;
  readonly #nowFn: () => number;
  #subscribeId: string | null = null;
  #lastLivenessAt: number;
  #staleTimer: NodeJS.Timeout | null = null;
  #probeSent = false;

  constructor(opts: UserDataStreamOptions) {
    super({
      wsFactory: opts.wsFactory ?? defaultWsFactory,
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffCapMs: opts.backoffCapMs ?? 60_000,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 10,
      stableConnectionMs: opts.stableConnectionMs ?? 5000,
      onFatal: opts.onFatal,
      onEvent: opts.onEvent ?? (() => {}),
    });
    this.#opts = opts;
    this.#nowFn = opts.nowFn ?? Date.now;
    this.#lastLivenessAt = this.#nowFn();
  }

  protected url(): string {
    return this.#opts.useTestnet ? WS_API_TESTNET : WS_API_LIVE;
  }

  override start(): void {
    this.#liveness();
    super.start();
    const interval = this.#opts.staleCheckIntervalMs ?? 1000;
    this.#staleTimer = setInterval(() => this.#checkStale(), interval);
  }

  override stop(): void {
    if (this.#staleTimer) clearInterval(this.#staleTimer);
    this.#staleTimer = null;
    super.stop();
  }

  protected override onControlFrame(): void {
    this.#liveness();
  }

  protected override onClosed(): void {
    this.#liveness(); // the reconnect path owns recovery; watchdog re-arms fresh
    this.#opts.onDisconnected?.();
  }

  #liveness(): void {
    this.#lastLivenessAt = this.#nowFn();
    this.#probeSent = false;
  }

  #checkStale(): void {
    const silent = this.#nowFn() - this.#lastLivenessAt;
    const staleMs = (this.#opts.staleReconnectSec ?? 60) * 1000;
    // Probe-first, reconnect on a LATER check: see MarketStream.#checkStale.
    if (!this.#probeSent) {
      if (silent > staleMs / 2) {
        this.#probeSent = true;
        this.pingFrame();
      }
      return;
    }
    if (silent > staleMs) {
      this.#liveness(); // fresh window for the rebuilt connection
      this.forceReconnect(`user data stream unresponsive for ${(silent / 1000).toFixed(1)}s`);
    }
  }

  /** Subscribe on every (re)connect: signature subscription, any key type. */
  protected override onOpen(): void {
    this.#liveness();
    const timestamp = this.#nowFn();
    // Signature payload: params except `signature`, alphabetical, k=v&k=v.
    const signature = this.#opts.sign(`apiKey=${this.#opts.apiKey}&timestamp=${timestamp}`);
    this.#subscribeId = randomUUID();
    this.sendFrame(
      JSON.stringify({
        id: this.#subscribeId,
        method: "userDataStream.subscribe.signature",
        params: { apiKey: this.#opts.apiKey, timestamp, signature },
      }),
    );
  }

  protected handleMessage(text: string): void {
    this.#liveness();
    const msg = JSON.parse(text) as Record<string, unknown>;

    // Response to our subscribe request.
    if (typeof msg["id"] === "string" && msg["id"] === this.#subscribeId) {
      if (msg["status"] === 200) {
        const result = msg["result"] as { subscriptionId?: number } | undefined;
        this.ro.onEvent(`user data stream subscribed (subscriptionId ${result?.subscriptionId ?? "?"})`);
        this.#opts.onSubscribed?.();
      } else {
        const error = msg["error"] as { code?: number; msg?: string } | undefined;
        // A rejected subscription means trading blind on fills: halt, don't loop.
        this.ro.onFatal(
          `user data stream subscription rejected (status ${String(msg["status"])}): ` +
            `${error?.code ?? "?"} ${error?.msg ?? "unknown error"} — check API key/permissions`,
        );
      }
      return;
    }

    // Wrapped user data events: { subscriptionId, event: {...} }.
    const event = msg["event"] as Record<string, unknown> | undefined;
    if (event && event["e"] === "executionReport") {
      this.#opts.onExecutionReport(normalizeExecutionReport(event));
    }
  }
}
