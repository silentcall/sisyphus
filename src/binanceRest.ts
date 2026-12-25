// Signed Binance Spot REST client (BUILD_SPEC.md Section 4).
// Implemented directly on fetch + node:crypto HMAC-SHA256 — deliberately no
// third-party Binance wrapper (supply-chain risk reduction).
//
// Rate-limit compliance: X-MBX-USED-WEIGHT-1M tracked on every response;
// 429 -> jittered exponential backoff honoring Retry-After, max 5 attempts;
// 418 -> hard halt, never retry (retrying extends the ban) and the client
// refuses all further requests until the process is manually restarted.
// Transient network failures (DNS, connection reset, request timeout) and
// Binance -1021 (clock skew beyond recvWindow) also get the same bounded
// exponential backoff for reads. Order placement is never retried: its
// write-ahead row is reconciled after any ambiguous outcome.

import { createHmac } from "node:crypto";

import { addBaseQuantities } from "./exchangeFilters.js";

export const BINANCE_LIVE_BASE = "https://api.binance.com";
export const BINANCE_TESTNET_BASE = "https://testnet.binance.vision";

/** Unrecoverable condition: the engine must hard-halt (Layer 2). */
export class BinanceHaltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BinanceHaltError";
  }
}

export class BinanceApiError extends Error {
  readonly status: number;
  readonly binanceCode: number | null;
  readonly detail: string;
  readonly path: string;
  constructor(status: number, binanceCode: number | null, detail: string, path: string) {
    super(
      `Binance HTTP ${status}${binanceCode !== null ? ` (code ${binanceCode})` : ""} on ${path}: ${detail}`,
    );
    this.name = "BinanceApiError";
    this.status = status;
    this.binanceCode = binanceCode;
    this.detail = detail;
    this.path = path;
  }
}

/** Our own 10 s order-rate guard, as opposed to a 429 from Binance. A type, not
 *  a message to match: rewording the text must not change how it is handled. */
export class LocalOrderRateGuard extends BinanceApiError {
  constructor(count: number, path: string) {
    super(
      429,
      null,
      `local order-rate guard: ${count} orders in the last 10 s (limit 50); order placement was not sent`,
      path,
    );
    this.name = "LocalOrderRateGuard";
  }
}

export function isWouldMatchError(error: unknown): error is BinanceApiError {
  return (
    error instanceof BinanceApiError &&
    error.binanceCode === -2010 &&
    error.detail.toLowerCase().includes("order would immediately match")
  );
}

/** Why an order-placement error DEFINITELY means "no order exists". */
export type PlacementRefusal =
  "insufficient balance" | "rate limited" | "order-rate guard" | "price band" | "clock skew";

/**
 * An ALLOW-LIST of errors that prove the exchange did not place the order.
 *
 * It is deliberately not "any 4xx": `-2010 Duplicate order sent` is a 4xx whose
 * order may already exist, and an unrecognized code is exactly the case the
 * engine must keep halting on. Each entry is a rejection Binance makes before
 * the order reaches the matching engine AND a cause that can clear by itself or
 * by waiting. A network error (status 0), any 5xx, -1006/-1007 ("execution
 * status unknown") and 418 are never listed.
 *
 * -1013 is listed ONLY for PERCENT_PRICE: that band follows the market and
 * rejects in a fast move. Every other -1013 (LOT_SIZE, PRICE_FILTER, NOTIONAL,
 * "Invalid quantity") means our cached filters or our rounding are wrong; it is
 * deterministic, waiting never fixes it, and the engine must keep halting on it
 * rather than retry a systematic fault forever. Wording is matched tightly: a
 * message this build does not recognize falls back to "unknown", which halts.
 */
export function placementRefusal(error: unknown): PlacementRefusal | null {
  if (!(error instanceof BinanceApiError)) return null;
  // Our own guard, not Binance's: it clears within its 10 s window, so the engine
  // waits seconds, not the minutes a real 429 earns.
  if (error instanceof LocalOrderRateGuard) return "order-rate guard";
  if (error.status === 429 || error.binanceCode === -1015) return "rate limited";
  if (
    error.binanceCode === -2010 &&
    /^Account has insufficient balance for requested action\.?$/i.test(error.detail.trim())
  ) {
    return "insufficient balance";
  }
  if (
    error.binanceCode === -1013 &&
    /^Filter failure: PERCENT_PRICE(_BY_SIDE)?\.?$/i.test(error.detail.trim())
  ) {
    return "price band";
  }
  if (error.binanceCode === -1021) return "clock skew";
  return null;
}

/** HMAC-SHA256 hex signature over the exact query string, per Binance docs. */
export function signQuery(query: string, secret: string): string {
  return createHmac("sha256", secret).update(query).digest("hex");
}

export type RequestParams = Record<string, string | number | boolean | undefined>;

export interface BinanceRestOptions {
  apiKey: string;
  apiSecret: string;
  useTestnet: boolean;
  recvWindowMs?: number;
  /** Total attempts for a 429-rate-limited request (spec: max 5). */
  maxAttempts?: number;
  backoffBaseMs?: number;
  requestTimeoutMs?: number;
  // Injectable for tests.
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  /** Injectable jitter source for deterministic backoff tests. */
  randomFn?: () => number;
}

/** Binance's account limit is 50 orders per 10 s; stop sending at 45. */
const ORDER_COUNT_GUARD = 45;
const ORDER_COUNT_WINDOW_MS = 10_000;

type AuthLevel = "none" | "key" | "signed";

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class BinanceRest {
  readonly baseUrl: string;
  /** Latest X-MBX-USED-WEIGHT-1M seen on any response; shown on the dashboard. */
  usedWeight1m: number | null = null;
  /** X-MBX-ORDER-COUNT-10S from the latest order response, and when it was seen.
   *  Binance allows 50 orders per 10 s per account; the header is the only place
   *  it says how close we are. */
  orderCount10s: { count: number; seenAtMs: number } | null = null;
  /** When the ban behind an HTTP 418 ends, from Binance's Retry-After; null when it did not say. */
  banEndsAtMs: number | null = null;

  readonly #apiKey: string;
  readonly #apiSecret: string;
  readonly #recvWindowMs: number;
  readonly #maxAttempts: number;
  readonly #backoffBaseMs: number;
  readonly #requestTimeoutMs: number;
  readonly #fetchFn: typeof fetch;
  readonly #sleepFn: (ms: number) => Promise<void>;
  readonly #nowFn: () => number;
  readonly #randomFn: () => number;
  #banned = false;

  constructor(opts: BinanceRestOptions) {
    this.baseUrl = opts.useTestnet ? BINANCE_TESTNET_BASE : BINANCE_LIVE_BASE;
    this.#apiKey = opts.apiKey;
    this.#apiSecret = opts.apiSecret;
    this.#recvWindowMs = opts.recvWindowMs ?? 5000;
    this.#maxAttempts = opts.maxAttempts ?? 5;
    this.#backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.#requestTimeoutMs = opts.requestTimeoutMs ?? 15000;
    this.#fetchFn = opts.fetchFn ?? fetch;
    this.#sleepFn = opts.sleepFn ?? defaultSleep;
    this.#nowFn = opts.nowFn ?? Date.now;
    this.#randomFn = opts.randomFn ?? Math.random;
  }

  /** True while the last observed 10 s order count is within 5 of Binance's 50
   *  and still inside its own 10 s window (a stale reading proves nothing). */
  #orderRateGuardTripped(): boolean {
    const seen = this.orderCount10s;
    return (
      seen !== null &&
      this.#nowFn() - seen.seenAtMs < ORDER_COUNT_WINDOW_MS &&
      seen.count >= ORDER_COUNT_GUARD
    );
  }

  /** Unauthenticated market/data endpoint. */
  publicGet(path: string, params?: RequestParams): Promise<unknown> {
    return this.#request("GET", path, params, "none");
  }

  /** API-key header but unsigned (listenKey lifecycle endpoints). */
  keyed(method: "POST" | "PUT" | "DELETE", path: string, params?: RequestParams): Promise<unknown> {
    return this.#request(method, path, params, "key");
  }

  /** Signed endpoint (orders, account, trades). */
  signed(method: "GET" | "POST" | "DELETE", path: string, params?: RequestParams): Promise<unknown> {
    return this.#request(method, path, params, "signed");
  }

  exchangeInfo(symbol: string): Promise<unknown> {
    return this.publicGet("/api/v3/exchangeInfo", { symbol });
  }

  klines(symbol: string, interval: string, limit: number, endTime?: number): Promise<unknown> {
    return this.publicGet("/api/v3/klines", { symbol, interval, limit, endTime });
  }

  async #request(
    method: string,
    path: string,
    params: RequestParams | undefined,
    auth: AuthLevel,
  ): Promise<unknown> {
    if (this.#banned) {
      throw new BinanceHaltError(
        "refusing request: this client saw HTTP 418 (IP auto-ban) earlier; manual restart required",
      );
    }
    const isOrderPlacement = method === "POST" && path === "/api/v3/order";
    // BUYs only: a protective SELL reduces risk and must go out; if the account
    // is truly over the limit Binance itself refuses it, and that real 429 is
    // handled as such.
    if (isOrderPlacement && params?.["side"] === "BUY" && this.#orderRateGuardTripped()) {
      // Never reaches the network: a refusal Binance would only repeat, with 429s
      // that count toward a ban. The engine gives it its own short, quiet pause.
      throw new LocalOrderRateGuard(this.orderCount10s!.count, path);
    }
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt++) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params ?? {})) {
        if (v !== undefined) qs.append(k, String(v));
      }
      if (auth === "signed") {
        qs.append("recvWindow", String(this.#recvWindowMs));
        qs.append("timestamp", String(this.#nowFn()));
        qs.append("signature", signQuery(qs.toString(), this.#apiSecret));
      }
      const query = qs.toString();
      const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
      const headers: Record<string, string> = {};
      if (auth !== "none") headers["X-MBX-APIKEY"] = this.#apiKey;

      const retryTransient = async (detail: string): Promise<"retry"> => {
        if (attempt === this.#maxAttempts)
          throw new BinanceApiError(0, null, `${detail}; gave up after ${attempt} attempts`, path);
        await this.#sleepFn(this.#backoffBaseMs * 2 ** (attempt - 1) * (0.5 + this.#randomFn() * 0.5));
        return "retry";
      };

      let res: Response;
      try {
        res = await this.#fetchFn(url, {
          method,
          headers,
          signal: AbortSignal.timeout(this.#requestTimeoutMs),
        });
      } catch (e) {
        // DNS failure, connection reset, request timeout: no HTTP response at
        // all. An order POST may already have reached the matching engine, so replaying
        // its client order ID would guess at an ambiguous exchange outcome.
        if (isOrderPlacement) {
          throw new BinanceApiError(
            0,
            null,
            `network error: ${(e as Error).message}; outcome unknown and POST was not retried`,
            path,
          );
        }
        await retryTransient(`network error: ${(e as Error).message}`);
        continue;
      }

      const orders = res.headers.get("x-mbx-order-count-10s");
      if (orders !== null) {
        const n = Number.parseInt(orders, 10);
        if (Number.isFinite(n)) this.orderCount10s = { count: n, seenAtMs: this.#nowFn() };
      }
      const weight = res.headers.get("x-mbx-used-weight-1m");
      if (weight !== null) {
        const n = Number.parseInt(weight, 10);
        if (Number.isFinite(n)) this.usedWeight1m = n;
      }

      if (res.status === 418) {
        this.#banned = true;
        const seconds = Number(res.headers.get("retry-after") ?? NaN);
        if (seconds > 0) this.banEndsAtMs = this.#nowFn() + seconds * 1000;
        throw new BinanceHaltError(
          `HTTP 418 (IP auto-ban) from ${path} — hard halt; do NOT retry, retrying extends the ban`,
        );
      }

      if (res.status === 429) {
        if (isOrderPlacement) {
          throw new BinanceApiError(429, null, "rate limited; order placement was not retried", path);
        }
        if (attempt === this.#maxAttempts) {
          throw new BinanceApiError(429, null, `rate limited; gave up after ${attempt} attempts`, path);
        }
        const retryAfter = res.headers.get("retry-after");
        const retryAfterSec = retryAfter !== null ? Number(retryAfter) : NaN;
        const delayMs = Number.isFinite(retryAfterSec)
          ? retryAfterSec * 1000
          : this.#backoffBaseMs * 2 ** (attempt - 1) * (0.5 + this.#randomFn() * 0.5);
        await this.#sleepFn(delayMs);
        continue;
      }

      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }

      if (!res.ok) {
        const rec = (typeof body === "object" && body !== null ? body : {}) as {
          code?: unknown;
          msg?: unknown;
        };
        const code = typeof rec.code === "number" ? rec.code : null;
        const detail = typeof rec.msg === "string" ? rec.msg : text.slice(0, 200);
        // -1021: local clock outside recvWindow of server time. #nowFn() is
        // re-read next attempt, so a retry alone is often the whole fix for
        // reads. Order placement deliberately takes the no-retry path.
        if (code === -1021 && !isOrderPlacement) {
          await retryTransient(`Binance HTTP ${res.status} (code ${code}) on ${path}: ${detail}`);
          continue;
        }
        throw new BinanceApiError(res.status, code, detail, path);
      }
      return body;
    }
    throw new BinanceApiError(429, null, "unreachable: attempt loop exhausted", path);
  }
}

/**
 * Total base the account holds for one asset — free plus locked — as a
 * canonical decimal string. The single producer for reconcile's and import's
 * `accountBaseQty`, which four modules previously duplicated.
 *
 * Sums the exchange's own decimal strings instead of adding two `Number`s and
 * calling `String`. That older shape had two defects: the float sum invents
 * representation noise, and any total below 1e-6 renders in exponential
 * notation ("1e-7"), which every decimal helper here rejects outright. It was
 * survivable only because the sole consumer parses with `Number` — a latent
 * trap for the next one that does not.
 *
 * An asset absent from the payload is zero: Binance omits assets the account
 * has never held. A balance the exchange returns in a shape these helpers
 * cannot read throws here, naming the value, instead of becoming a NaN that
 * surfaces later as a bare "invalid account base balance".
 *
 * A free function rather than a method so it keeps the narrow
 * `Pick<BinanceRest, "signed">` dependency its call sites already use.
 */
export async function accountBaseQty(rest: Pick<BinanceRest, "signed">, baseAsset: string): Promise<string> {
  // Typed optional deliberately: this is a cast over `unknown`, and the old
  // shape tolerated an absent field via `?? 0`. Keep tolerating it — a missing
  // component understates the balance, so the sufficiency test refuses rather
  // than arms, whereas `undefined.trim()` inside the decimal parser would fail
  // a startup path with an error naming nothing useful.
  const account = (await rest.signed("GET", "/api/v3/account")) as {
    balances: Array<{ asset: string; free?: string; locked?: string }>;
  };
  const balance = account.balances.find((row) => row.asset === baseAsset);
  if (!balance) return "0";
  return addBaseQuantities(balance.free ?? "0", balance.locked ?? "0");
}
