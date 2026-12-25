import { test } from "node:test";
import assert from "node:assert/strict";

import { RestGateway, ShadowGateway, parseKlines, rangeMarginViolation } from "./index.js";
import { OrderRefused, WouldMatchRejection } from "./engine.js";
import { BinanceApiError, BinanceHaltError, LocalOrderRateGuard, placementRefusal } from "./binanceRest.js";
import { buildConfig } from "./config.js";
import type { ExecutionReport } from "./binanceWs.js";

const ORDER = {
  symbol: "BTCUSDT",
  side: "BUY" as const,
  price: "55000.00",
  qty: "0.00018",
  clientOrderId: "g1_B_L5_x",
};

test("RestGateway: LIMIT_MAKER params and ACK response", async () => {
  const calls: { method: string; path: string; params: Record<string, unknown> }[] = [];
  const rest = {
    signed: async (method: string, path: string, params?: Record<string, unknown>) => {
      calls.push({ method, path, params: params ?? {} });
      return { orderId: 4242 };
    },
  };
  const gw = new RestGateway(rest);
  const res = await gw.placeLimitMaker(ORDER);
  assert.equal(res.orderId, 4242);
  const call = calls[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/api/v3/order");
  assert.equal(call.params["type"], "LIMIT_MAKER");
  assert.equal(call.params["quantity"], "0.00018");
  assert.equal(call.params["price"], "55000.00");
  assert.equal(call.params["newClientOrderId"], "g1_B_L5_x");
  assert.equal(call.params["timeInForce"], undefined, "LIMIT_MAKER takes no timeInForce");
});

test("RestGateway: Binance -2010 becomes WouldMatchRejection", async () => {
  const rest = {
    signed: async () => {
      throw new BinanceApiError(400, -2010, "Order would immediately match and take.", "/api/v3/order");
    },
  };
  await assert.rejects(() => new RestGateway(rest).placeLimitMaker(ORDER), WouldMatchRejection);
});

test("RestGateway: duplicate-order -2010 remains ambiguous and is never repriced", async () => {
  const duplicate = new BinanceApiError(400, -2010, "Duplicate order sent.", "/api/v3/order");
  const rest = {
    signed: async () => {
      throw duplicate;
    },
  };
  await assert.rejects(
    () => new RestGateway(rest).placeLimitMaker(ORDER),
    (e: unknown) => e === duplicate,
  );
});

test("RestGateway: other errors pass through untouched", async () => {
  const rest = {
    signed: async () => {
      throw new BinanceApiError(400, -2019, "Margin is insufficient.", "/api/v3/order");
    },
  };
  await assert.rejects(
    () => new RestGateway(rest).placeLimitMaker(ORDER),
    (e: unknown) => e instanceof BinanceApiError && e.binanceCode === -2019,
  );
});

test("RestGateway: errors that PROVE nothing was placed become OrderRefused", async () => {
  const cases: [BinanceApiError, string][] = [
    [
      new BinanceApiError(
        400,
        -2010,
        "Account has insufficient balance for requested action.",
        "/api/v3/order",
      ),
      "insufficient balance",
    ],
    [
      new BinanceApiError(429, null, "rate limited; order placement was not retried", "/api/v3/order"),
      "rate limited",
    ],
    [new BinanceApiError(429, -1015, "Too many new orders.", "/api/v3/order"), "rate limited"],
    [new LocalOrderRateGuard(46, "/api/v3/order"), "order-rate guard"],
    // Told apart by TYPE, not by wording: Binance's own 429 with the same text is a real one.
    [
      new BinanceApiError(429, null, "local order-rate guard: 46 orders in the last 10 s", "/api/v3/order"),
      "rate limited",
    ],
    [new BinanceApiError(400, -1013, "Filter failure: PERCENT_PRICE_BY_SIDE", "/api/v3/order"), "price band"],
    [
      new BinanceApiError(
        400,
        -1021,
        "Timestamp for this request is outside of the recvWindow.",
        "/api/v3/order",
      ),
      "clock skew",
    ],
  ];
  for (const [error, reason] of cases) {
    const rest = {
      signed: async () => {
        throw error;
      },
    };
    await assert.rejects(
      () => new RestGateway(rest).placeLimitMaker(ORDER),
      (e: unknown) => e instanceof OrderRefused && e.reason === reason,
      reason,
    );
  }
});

test("RestGateway: an error that does not prove it stays unknown and is never OrderRefused", async () => {
  const unknown: unknown[] = [
    new BinanceApiError(0, null, "network error: outcome unknown and POST was not retried", "/api/v3/order"),
    new BinanceApiError(503, null, "Service Unavailable", "/api/v3/order"),
    new BinanceApiError(
      503,
      -1007,
      "Timeout waiting for response from backend server. Send status unknown.",
      "/api/v3/order",
    ),
    new BinanceApiError(
      500,
      -1006,
      "An unexpected response was received from the message bus.",
      "/api/v3/order",
    ),
    new BinanceApiError(400, -2010, "Duplicate order sent.", "/api/v3/order"),
    // -1013 is deterministic unless it is the market-following price band: a
    // wrong tick, lot or notional means OUR filters or rounding are wrong.
    new BinanceApiError(400, -1013, "Filter failure: LOT_SIZE", "/api/v3/order"),
    new BinanceApiError(400, -1013, "Filter failure: NOTIONAL", "/api/v3/order"),
    new BinanceApiError(400, -1013, "Filter failure: PRICE_FILTER", "/api/v3/order"),
    new BinanceApiError(400, -1013, "Invalid quantity.", "/api/v3/order"),
    // The phrase must be the whole message, not a mention inside another one.
    new BinanceApiError(
      400,
      -2010,
      "Duplicate order sent. (no insufficient balance involved)",
      "/api/v3/order",
    ),
    new BinanceApiError(
      400,
      -2010,
      "Account has insufficient balance for requested action and also something else",
      "/api/v3/order",
    ),
    new BinanceApiError(400, -9999, "a code this build has never seen", "/api/v3/order"),
    new BinanceHaltError("HTTP 418 (IP auto-ban)"),
    new Error("not even a Binance error"),
  ];
  for (const error of unknown) {
    assert.equal(placementRefusal(error), null, String((error as Error).message));
    const rest = {
      signed: async () => {
        throw error;
      },
    };
    await assert.rejects(
      () => new RestGateway(rest).placeLimitMaker(ORDER),
      (e: unknown) => e === error,
    );
  }
});

test("RestGateway: cancel-all with nothing open (-2011) is zero, not an error", async () => {
  const rest = {
    signed: async () => {
      throw new BinanceApiError(400, -2011, "Unknown order sent.", "/api/v3/openOrders");
    },
  };
  assert.equal(await new RestGateway(rest).cancelAllOpen("BTCUSDT"), 0);
});

function shadow() {
  const reports: ExecutionReport[] = [];
  const events: string[] = [];
  const gw = new ShadowGateway({
    symbol: "BTCUSDT",
    feePctPerSide: 0.001,
    firstTradeId: 1,
    onReport: (r) => reports.push(r),
    onEvent: (m) => events.push(m),
  });
  return { gw, reports, events };
}

test("ShadowGateway: fills a resting BUY when the ask crosses it, with simulated fee", async () => {
  const { gw, reports } = shadow();
  gw.onBookTicker(55499, 55501);
  await gw.placeLimitMaker(ORDER);
  assert.equal(gw.openCount, 1);

  gw.onBookTicker(55010, 55020); // ask still above 55000: no fill
  assert.equal(reports.length, 0);

  gw.onBookTicker(54990, 54999.99); // ask crossed the buy level
  assert.equal(reports.length, 1);
  const r = reports[0]!;
  assert.equal(r.status, "FILLED");
  assert.equal(r.clientOrderId, "g1_B_L5_x");
  assert.equal(r.executedQty, "0.00018");
  assert.ok(Math.abs(r.commission - 0.00018 * 55000 * 0.001) < 1e-12, "fee = notional x feePctPerSide");
  assert.equal(r.commissionAsset, "USDT");
  assert.equal(gw.openCount, 0);
});

test("ShadowGateway: simulates the LIMIT_MAKER would-match rejection", async () => {
  const { gw } = shadow();
  gw.onBookTicker(55499, 55501);
  await assert.rejects(
    () => gw.placeLimitMaker({ ...ORDER, price: "55501.00" }), // buy at/above ask
    WouldMatchRejection,
  );
  await assert.rejects(
    () => gw.placeLimitMaker({ ...ORDER, side: "SELL", price: "55499.00" }), // sell at/below bid
    WouldMatchRejection,
  );
});

test("ShadowGateway: cancelAllOpen emits CANCELED reports and empties the book", async () => {
  const { gw, reports } = shadow();
  gw.onBookTicker(55499, 55501);
  await gw.placeLimitMaker(ORDER);
  await gw.placeLimitMaker({ ...ORDER, price: "54000.00", clientOrderId: "g1_B_L4_x" });
  const n = await gw.cancelAllOpen();
  assert.equal(n, 2);
  assert.equal(gw.openCount, 0);
  assert.deepEqual(
    reports.map((r) => r.status),
    ["CANCELED", "CANCELED"],
  );
  assert.ok(reports.every((r) => Number(r.executedQty) === 0));
});

test("parseKlines maps REST rows to candles", () => {
  const candles = parseKlines([
    [1750000000000, "60100.00", "60200.00", "60050.00", "60123.45", "12.3", 1750000059999],
    [1750000060000, "60123.45", "60150.00", "60100.00", "60111.11", "8.1", 1750000119999],
  ]);
  assert.equal(candles.length, 2);
  assert.deepEqual(candles[0], {
    openTime: 1750000000000,
    open: 60100,
    high: 60200,
    low: 60050,
    close: 60123.45,
  });
});

test("range margin check requires one grid step of clearance", () => {
  const config = buildConfig({ lowerBound: 50000, upperBound: 60000 }); // step 1000
  assert.equal(rangeMarginViolation(config, 55000), null);
  assert.equal(rangeMarginViolation(config, 51000), null, "exactly one step in is acceptable");
  assert.ok(rangeMarginViolation(config, 50500)!.includes("margin"), "too close to the lower bound");
  assert.ok(rangeMarginViolation(config, 59500)!.includes("margin"), "too close to the upper bound");
  assert.ok(rangeMarginViolation(config, 65000) !== null, "outside entirely");
});
