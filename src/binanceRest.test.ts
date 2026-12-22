import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BinanceRest,
  BinanceApiError,
  BinanceHaltError,
  signQuery,
  accountBaseQty,
  BINANCE_TESTNET_BASE,
} from "./binanceRest.js";

// Official example from the Binance API documentation (signed endpoint, query string).
const DOC_SECRET = "NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j";
const DOC_QUERY =
  "symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559";
const DOC_SIGNATURE = "c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71";

const API_KEY = "test-api-key";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** Mock fetch returning canned responses in order; records every call. */
function mockFetch(responses: Response[]): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const res = responses.shift();
    if (!res) throw new Error("mock fetch: no more canned responses");
    return res;
  }) as typeof fetch;
  return { fetchFn, calls };
}

function res(status: number, body: unknown = {}, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

/** Like mockFetch, but entries may be an Error to simulate fetch() throwing
 *  (DNS failure, connection reset, AbortSignal timeout) instead of resolving. */
function mockFetchMixed(entries: (Response | Error)[]): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const entry = entries.shift();
    if (!entry) throw new Error("mock fetch: no more canned responses");
    if (entry instanceof Error) throw entry;
    return entry;
  }) as typeof fetch;
  return { fetchFn, calls };
}

function makeMixedClient(
  entries: (Response | Error)[],
  overrides: Partial<ConstructorParameters<typeof BinanceRest>[0]> = {},
) {
  const { fetchFn, calls } = mockFetchMixed(entries);
  const sleeps: number[] = [];
  const client = new BinanceRest({
    apiKey: API_KEY,
    apiSecret: DOC_SECRET,
    useTestnet: true,
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    nowFn: () => 1499827319559,
    randomFn: () => 1,
    ...overrides,
  });
  return { client, calls, sleeps };
}

function makeClient(
  responses: Response[],
  overrides: Partial<ConstructorParameters<typeof BinanceRest>[0]> = {},
) {
  const { fetchFn, calls } = mockFetch(responses);
  const sleeps: number[] = [];
  const client = new BinanceRest({
    apiKey: API_KEY,
    apiSecret: DOC_SECRET,
    useTestnet: true,
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    nowFn: () => 1499827319559,
    randomFn: () => 1,
    ...overrides,
  });
  return { client, calls, sleeps };
}

test("signQuery matches the Binance documentation example vector", () => {
  assert.equal(signQuery(DOC_QUERY, DOC_SECRET), DOC_SIGNATURE);
});

test("signed request: testnet base, API key header, doc-vector signature", async () => {
  const { client, calls } = makeClient([res(200, { ok: true })]);
  await client.signed("POST", "/api/v3/order", {
    symbol: "LTCBTC",
    side: "BUY",
    type: "LIMIT",
    timeInForce: "GTC",
    quantity: 1,
    price: 0.1,
  });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.method, "POST");
  assert.ok(call.url.startsWith(`${BINANCE_TESTNET_BASE}/api/v3/order?`));
  assert.equal(call.headers["X-MBX-APIKEY"], API_KEY);
  // recvWindow + fixed timestamp reproduce the documentation query exactly,
  // so the whole request pipeline must produce the documented signature.
  assert.equal(call.url.split("?")[1], `${DOC_QUERY}&signature=${DOC_SIGNATURE}`);
});

test("public request carries no API key header", async () => {
  const { client, calls } = makeClient([res(200, [])]);
  await client.publicGet("/api/v3/klines", { symbol: "BTCUSDT", interval: "1m", limit: 10 });
  assert.equal(calls[0]!.headers["X-MBX-APIKEY"], undefined);
  assert.ok(!calls[0]!.url.includes("signature="));
});

test("klines passes optional endTime and omits it when undefined", async () => {
  const { client, calls } = makeClient([res(200, []), res(200, [])]);
  await client.klines("BTCUSDT", "1m", 720);
  await client.klines("BTCUSDT", "1m", 720, 123456);
  assert.ok(!calls[0]!.url.includes("endTime="));
  assert.ok(calls[1]!.url.includes("endTime=123456"));
});

test("weight header is tracked on every response", async () => {
  const { client } = makeClient([
    res(200, {}, { "x-mbx-used-weight-1m": "123" }),
    res(200, {}, { "x-mbx-used-weight-1m": "456" }),
  ]);
  assert.equal(client.usedWeight1m, null);
  await client.publicGet("/api/v3/time");
  assert.equal(client.usedWeight1m, 123);
  await client.publicGet("/api/v3/time");
  assert.equal(client.usedWeight1m, 456);
});

test("429 honors Retry-After, then succeeds", async () => {
  const { client, calls, sleeps } = makeClient([
    res(429, {}, { "retry-after": "3" }),
    res(200, { fine: true }),
  ]);
  const body = await client.publicGet("/api/v3/time");
  assert.deepEqual(body, { fine: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [3000]);
});

test("429 without Retry-After: exponential backoff, gives up after 5 attempts", async () => {
  const { client, calls, sleeps } = makeClient([res(429), res(429), res(429), res(429), res(429)]);
  await assert.rejects(
    () => client.publicGet("/api/v3/time"),
    (e: unknown) => e instanceof BinanceApiError && e.status === 429 && e.message.includes("5 attempts"),
  );
  assert.equal(calls.length, 5);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000]);
});

test("computed exponential backoff applies deterministic injectable jitter", async () => {
  const { client, sleeps } = makeClient([res(429), res(429), res(429), res(200, { ok: true })], {
    randomFn: () => 0.25,
  });
  await client.publicGet("/api/v3/time");
  assert.deepEqual(sleeps, [625, 1250, 2500]);
  assert.ok(sleeps.every((delay, i) => delay >= 500 * 2 ** i && delay <= 1000 * 2 ** i));
});

test("418 halts immediately, never retries, and poisons the client", async () => {
  const { client, calls, sleeps } = makeClient([res(418), res(200)]);
  await assert.rejects(
    () => client.publicGet("/api/v3/time"),
    (e: unknown) => e instanceof BinanceHaltError && e.message.includes("418"),
  );
  assert.equal(calls.length, 1, "418 must not be retried");
  assert.deepEqual(sleeps, [], "418 must not back off — it must halt");
  // Any further use of this client refuses without touching the network.
  await assert.rejects(() => client.publicGet("/api/v3/time"), BinanceHaltError);
  assert.equal(calls.length, 1);
});

test("Binance error code and msg are surfaced; credentials never leak into errors", async () => {
  const { client } = makeClient([res(400, { code: -1121, msg: "Invalid symbol." })]);
  try {
    await client.signed("GET", "/api/v3/openOrders", { symbol: "NOPE" });
    assert.fail("expected BinanceApiError");
  } catch (e) {
    assert.ok(e instanceof BinanceApiError);
    assert.equal(e.binanceCode, -1121);
    assert.ok(e.message.includes("Invalid symbol."));
    assert.ok(!e.message.includes(API_KEY), "API key must never appear in error messages");
    assert.ok(!e.message.includes(DOC_SECRET), "API secret must never appear in error messages");
  }
});

test("network error (fetch throws): retried with exponential backoff, then succeeds", async () => {
  const { client, calls, sleeps } = makeMixedClient([
    new TypeError("fetch failed"),
    new TypeError("fetch failed"),
    res(200, { fine: true }),
  ]);
  const body = await client.publicGet("/api/v3/time");
  assert.deepEqual(body, { fine: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

test("network-ambiguous order POST is not retried", async () => {
  const { client, calls, sleeps } = makeMixedClient([
    new TypeError("request timed out after reaching the exchange"),
    res(200, { orderId: 99 }),
  ]);

  await assert.rejects(
    () =>
      client.signed("POST", "/api/v3/order", {
        symbol: "LINKUSDT",
        newClientOrderId: "g1_B_L1_once",
      }),
    (e: unknown) => e instanceof BinanceApiError && e.status === 0 && e.message.includes("not retried"),
  );
  assert.equal(calls.length, 1, "the same client order ID must never be replayed blindly");
  assert.deepEqual(sleeps, []);
});

test("rate-limited order POST is not retried", async () => {
  const { client, calls, sleeps } = makeMixedClient([
    res(429, {}, { "retry-after": "1" }),
    res(200, { orderId: 99 }),
  ]);

  await assert.rejects(
    () => client.signed("POST", "/api/v3/order", { symbol: "LINKUSDT" }),
    (e: unknown) => e instanceof BinanceApiError && e.status === 429,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("network error: gives up after 5 attempts, same as 429", async () => {
  const { client, calls, sleeps } = makeMixedClient(
    Array.from({ length: 5 }, () => new TypeError("fetch failed")),
  );
  await assert.rejects(
    () => client.publicGet("/api/v3/time"),
    (e: unknown) =>
      e instanceof BinanceApiError && e.message.includes("5 attempts") && e.message.includes("network error"),
  );
  assert.equal(calls.length, 5);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000]);
});

test("-1021 (clock skew): retried like a transient error, using a fresh timestamp", async () => {
  const timestamps: number[] = [];
  const now = 1499827319559;
  const { client, calls } = makeMixedClient(
    [
      res(400, { code: -1021, msg: "Timestamp for this request was 1000ms ahead of the server time." }),
      res(200, { ok: true }),
    ],
    {
      nowFn: () => {
        timestamps.push(now);
        return now;
      },
    },
  );
  const body = await client.signed("GET", "/api/v3/openOrders", { symbol: "LINKUSDT" });
  assert.deepEqual(body, { ok: true });
  assert.equal(calls.length, 2, "the second attempt must actually re-hit the network");
  assert.equal(timestamps.length, 2, "timestamp is re-read on the retried attempt");
});

test("-1021: gives up after max attempts like any other transient error", async () => {
  const { client, calls } = makeMixedClient(
    Array.from({ length: 5 }, () =>
      res(400, { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." }),
    ),
  );
  await assert.rejects(
    () => client.signed("GET", "/api/v3/openOrders", { symbol: "LINKUSDT" }),
    (e: unknown) => e instanceof BinanceApiError && e.message.includes("5 attempts"),
  );
  assert.equal(calls.length, 5);
});

test("other 4xx Binance errors are NOT retried (e.g. -1121 invalid symbol)", async () => {
  const { client, calls } = makeMixedClient([
    res(400, { code: -1121, msg: "Invalid symbol." }),
    res(200, { ok: true }),
  ]);
  await assert.rejects(
    () => client.signed("GET", "/api/v3/openOrders", { symbol: "NOPE" }),
    (e: unknown) => e instanceof BinanceApiError && e.binanceCode === -1121,
  );
  assert.equal(calls.length, 1, "a genuine client error must not be retried");
});

test("live flag selects the live base URL", () => {
  const { client } = makeClient([], { useTestnet: false });
  assert.equal(client.baseUrl, "https://api.binance.com");
});

test("accountBaseQty sums the exchange's own decimals, never a float", async () => {
  const rest = (balances: Array<{ asset: string; free: string; locked: string }>) => ({
    signed: async () => ({ balances }),
  });

  // The defect this closes: String(5e-8 + 5e-8) is "1e-7", which every decimal
  // helper in exchangeFilters rejects. Survivable only while the sole consumer
  // parses with Number().
  assert.equal(String(5e-8 + 5e-8), "1e-7", "the hazard is real, not hypothetical");
  assert.equal(
    await accountBaseQty(rest([{ asset: "BTC", free: "0.00000005", locked: "0.00000005" }]), "BTC"),
    "0.0000001",
  );

  // Float addition invents noise the exchange never reported.
  assert.equal(String(0.1 + 0.2), "0.30000000000000004");
  assert.equal(await accountBaseQty(rest([{ asset: "BTC", free: "0.1", locked: "0.2" }]), "BTC"), "0.3");

  // Binance omits assets the account has never held.
  assert.equal(await accountBaseQty(rest([{ asset: "ETH", free: "1", locked: "0" }]), "BTC"), "0");
});

test("2026-10-17: the 10 s order count stops order placement locally near Binance's limit", async () => {
  let clock = 1_000_000;
  const { client, calls } = makeClient(
    [
      res(200, { orderId: 1 }, { "x-mbx-order-count-10s": "46" }),
      res(200, { orderId: 2 }),
      res(200, { orderId: 3 }),
    ],
    { nowFn: () => clock },
  );
  const place = (side = "BUY") => client.signed("POST", "/api/v3/order", { symbol: "BTCUSDT", side });
  await place();
  assert.deepEqual(client.orderCount10s, { count: 46, seenAtMs: 1_000_000 });

  // Inside the window at 46/50: refused before the network, as a 429 the engine
  // already treats as "rate limited" (pause buys, pairing waits).
  clock += 3_000;
  await assert.rejects(
    place,
    (e: unknown) => e instanceof BinanceApiError && e.status === 429 && /order-rate guard/.test(e.detail),
  );
  assert.equal(calls.length, 1, "the guarded order never reached the network");

  // A protective SELL is never held back by OUR guard (Binance still can).
  await place("SELL");
  assert.equal(calls.length, 2, "the SELL went out inside the guarded window");

  // A reading older than its own 10 s window proves nothing: send again.
  clock += 8_000;
  await place();
  assert.equal(calls.length, 3);
});

test("2026-10-17: a count below the guard never blocks", async () => {
  const { client, calls } = makeClient([
    res(200, { orderId: 1 }, { "x-mbx-order-count-10s": "44" }),
    res(200, { orderId: 2 }),
  ]);
  await client.signed("POST", "/api/v3/order", {});
  await client.signed("POST", "/api/v3/order", {});
  assert.equal(calls.length, 2);
});
