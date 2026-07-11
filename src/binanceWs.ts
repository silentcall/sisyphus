// WebSocket layer (BUILD_SPEC.md Section 4): market stream (kline_1m +
// bookTicker) and user data stream (listenKey lifecycle, 30-min keepalive,
// auto-reconnect with backoff, staleness watchdog).
//
// Architecture is WebSocket-first: REST exists only for startup, order
// placement/cancel, and reconciliation. If reconnects exceed the retry budget
// or market data goes stale, the engine must HALT — never trade blind.

import WebSocket from "ws";

import type { Candle } from "./regime.js";

export const WS_LIVE_BASE = "wss://stream.binance.com:9443";
export const WS_TESTNET_BASE = "wss://stream.testnet.binance.vision";

/** Minimal surface we need from a WebSocket; lets tests inject fakes. */
export interface WsLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  close(): void;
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

  /** Close the current socket so the normal reconnect path builds a fresh one. */
  protected forceReconnect(reason: string): void {
    this.ro.onEvent(`reconnecting: ${reason}`);
    this.#ws?.close();
  }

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
  /** Market data silent for longer than this -> onStale (Layer-2 halt). */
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
  #lastMessageAt: number;
  #staleTimer: NodeJS.Timeout | null = null;
  #staleReported = false;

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
    this.#lastMessageAt = this.#nowFn();
  }

  protected url(): string {
    const base = this.#opts.useTestnet ? WS_TESTNET_BASE : WS_LIVE_BASE;
    const s = this.#opts.symbol.toLowerCase();
    return `${base}/stream?streams=${s}@kline_1m/${s}@bookTicker`;
  }

  override start(): void {
    this.#lastMessageAt = this.#nowFn();
    super.start();
    const interval = this.#opts.staleCheckIntervalMs ?? 1000;
    this.#staleTimer = setInterval(() => this.#checkStale(), interval);
  }

  override stop(): void {
    if (this.#staleTimer) clearInterval(this.#staleTimer);
    this.#staleTimer = null;
    super.stop();
  }

  /** Milliseconds since the last market message (dashboard + risk checks). */
  get silentForMs(): number {
    return this.#nowFn() - this.#lastMessageAt;
  }

  #checkStale(): void {
    const silent = this.silentForMs;
    if (silent > this.#opts.staleDataHaltSec * 1000) {
      if (!this.#staleReported) {
        this.#staleReported = true;
        this.#opts.onStale(silent);
      }
    }
  }

  protected handleMessage(text: string): void {
    this.#lastMessageAt = this.#nowFn();
    this.#staleReported = false;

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
  status: string;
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

export interface UserDataStreamOptions {
  useTestnet: boolean;
  /** POST /api/v3/userDataStream via the keyed REST client. */
  createListenKey: () => Promise<string>;
  /** PUT /api/v3/userDataStream?listenKey=... */
  keepAliveListenKey: (listenKey: string) => Promise<void>;
  onExecutionReport: (report: ExecutionReport) => void;
  onFatal: (reason: string) => void;
  onEvent?: (message: string) => void;
  wsFactory?: WsFactory;
  /** Spec: keepalive every 30 minutes. */
  keepAliveIntervalMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxReconnectAttempts?: number;
  stableConnectionMs?: number;
}

export class UserDataStream extends ReconnectingStream {
  readonly #opts: UserDataStreamOptions;
  #listenKey: string | null = null;
  #keepAliveTimer: NodeJS.Timeout | null = null;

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
  }

  protected async url(): Promise<string> {
    // A fresh listenKey per (re)connect: simpler than resurrecting an old one,
    // and expired keys just age out server-side.
    this.#listenKey = await this.#opts.createListenKey();
    const base = this.#opts.useTestnet ? WS_TESTNET_BASE : WS_LIVE_BASE;
    return `${base}/ws/${this.#listenKey}`;
  }

  protected override onOpen(): void {
    const interval = this.#opts.keepAliveIntervalMs ?? 30 * 60_000;
    this.#keepAliveTimer = setInterval(() => {
      const key = this.#listenKey;
      if (!key) return;
      this.#opts.keepAliveListenKey(key).catch((e: unknown) => {
        // A dead listenKey means no fill reports: reconnect with a fresh key.
        this.forceReconnect(`listenKey keepalive failed: ${(e as Error).message}`);
      });
    }, interval);
  }

  protected override onClosed(): void {
    if (this.#keepAliveTimer) clearInterval(this.#keepAliveTimer);
    this.#keepAliveTimer = null;
  }

  override stop(): void {
    if (this.#keepAliveTimer) clearInterval(this.#keepAliveTimer);
    this.#keepAliveTimer = null;
    super.stop();
  }

  protected handleMessage(text: string): void {
    const msg = JSON.parse(text) as Record<string, unknown>;
    switch (msg["e"]) {
      case "executionReport": {
        const cancelOriginal =
          typeof msg["C"] === "string" && msg["C"] !== "" && msg["C"] !== "null" ? msg["C"] : null;
        this.#opts.onExecutionReport({
          symbol: String(msg["s"]),
          clientOrderId: cancelOriginal ?? String(msg["c"]),
          orderId: Number(msg["i"]),
          side: msg["S"] === "SELL" ? "SELL" : "BUY",
          status: String(msg["X"]),
          executedQty: String(msg["z"]),
          cummulativeQuoteQty: String(msg["Z"]),
          lastExecutedQty: String(msg["l"]),
          lastExecutedPrice: String(msg["L"]),
          commission: Number(msg["n"] ?? 0),
          commissionAsset: typeof msg["N"] === "string" ? msg["N"] : null,
          eventTime: Number(msg["E"]),
        });
        break;
      }
      case "listenKeyExpired":
        this.forceReconnect("listenKey expired");
        break;
      default:
        break; // balance updates etc. are not needed by the engine
    }
  }
}
