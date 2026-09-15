import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { flattenRefusalUnderPaperPin, runFlatten } from "./flatten.js";
import { BinanceApiError } from "./binanceRest.js";

interface Call {
  method: string;
  path: string;
  params?: Record<string, unknown>;
}

function mockRest(openOrders: unknown, cancelResult?: unknown) {
  const calls: Call[] = [];
  return {
    calls,
    rest: {
      signed: async (method: string, path: string, params?: Record<string, unknown>) => {
        calls.push({ method, path, params });
        if (method === "GET" && path === "/api/v3/openOrders") return openOrders;
        if (method === "DELETE" && path === "/api/v3/openOrders") return cancelResult ?? openOrders;
        throw new Error(`unexpected call ${method} ${path}`);
      },
    },
  };
}

const ORDERS = [
  {
    clientOrderId: "g1_B_L2_a",
    orderId: 1,
    side: "BUY",
    price: "52000.00",
    origQty: "0.00019",
    status: "NEW",
  },
  {
    clientOrderId: "g1_S_L6_b",
    orderId: 2,
    side: "SELL",
    price: "56000.00",
    origQty: "0.00018",
    status: "PARTIALLY_FILLED",
  },
  {
    clientOrderId: "web_manual_1",
    orderId: 3,
    side: "BUY",
    price: "50100.00",
    origQty: "0.001",
    status: "NEW",
  },
];

test("cancels every open order on the symbol, including foreign ones", async () => {
  const { rest, calls } = mockRest(ORDERS);
  const lines: string[] = [];
  const alerted: string[] = [];

  const n = await runFlatten({
    rest,
    symbol: "BTCUSDT",
    out: (l) => lines.push(l),
    alert: async (t) => {
      alerted.push(t);
      return true;
    },
  });

  assert.equal(n, 3);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    ["GET /api/v3/openOrders", "DELETE /api/v3/openOrders"],
  );
  assert.ok(calls.every((c) => c.params?.["symbol"] === "BTCUSDT"));
  const printed = lines.join("\n");
  assert.ok(printed.includes("g1_B_L2_a"));
  assert.ok(printed.includes("web_manual_1"), "kill switch lists foreign orders it cancels too");
  assert.match(printed, /unknown order ownership/i);
  assert.ok(printed.includes("Local DB was not touched"));
  assert.equal(alerted.length, 1);
  assert.ok(alerted[0]!.includes("3 open order(s) canceled"));
  assert.match(alerted[0]!, /unknown order ownership/i);
});

test("nothing open: reports and never issues a cancel", async () => {
  const { rest, calls } = mockRest([]);
  const lines: string[] = [];
  const n = await runFlatten({ rest, symbol: "BTCUSDT", out: (l) => lines.push(l) });
  assert.equal(n, 0);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET"],
  );
  assert.ok(lines[0]!.includes("nothing to cancel"));
});

test("exchange errors propagate — a failed kill switch must be loud, not silent", async () => {
  const rest = {
    signed: async () => {
      throw new BinanceApiError(500, null, "exchange down", "/api/v3/openOrders");
    },
  };
  await assert.rejects(() => runFlatten({ rest, symbol: "BTCUSDT", out: () => {} }), BinanceApiError);
});

test("alert failure does not fail the flatten (orders are already canceled)", async () => {
  const { rest } = mockRest(ORDERS);
  const n = await runFlatten({
    rest,
    symbol: "BTCUSDT",
    out: () => {},
    alert: async () => false, // Telegram down — send() resolves false, never throws
  });
  assert.equal(n, 3);
});

test("a rejected alert is also best-effort and cannot fail an already-completed cancel", async () => {
  const { rest } = mockRest(ORDERS);
  const n = await runFlatten({
    rest,
    symbol: "BTCUSDT",
    out: () => {},
    alert: async () => {
      throw new Error("telegram unavailable");
    },
  });
  assert.equal(n, 3);
});

test("amendment 2026-09-15: flatten refuses inside the paper container, before any key is loaded", () => {
  assert.equal(flattenRefusalUnderPaperPin({}), null);
  assert.equal(
    flattenRefusalUnderPaperPin({ SISYPHUS_FORCE_TESTNET: "true" }),
    null,
    "the canary may flatten itself",
  );
  assert.match(
    flattenRefusalUnderPaperPin({ SISYPHUS_FORCE_SHADOW: "true" }) ?? "",
    /flatten refused.*paper instance/,
  );
  const src = readFileSync("src/flatten.ts", "utf8");
  const refuseAt = src.indexOf("flattenRefusalUnderPaperPin();");
  const credsAt = src.indexOf("loadCredentials({ telegramEnabled: false })");
  assert.ok(
    refuseAt !== -1 && credsAt !== -1 && refuseAt < credsAt,
    "the refusal runs before the key is loaded",
  );
});

test("ultrareview 2026-09-15: runFlatten itself refuses under the paper pin, so rotate cannot bypass it", async () => {
  let calls = 0;
  const rest = {
    signed: async () => {
      calls += 1;
      return [];
    },
  } as unknown as Parameters<typeof runFlatten>[0]["rest"];
  const lines: string[] = [];
  await assert.rejects(
    () =>
      runFlatten({
        rest,
        symbol: "BTCUSDT",
        out: (l) => lines.push(l),
        env: { SISYPHUS_FORCE_SHADOW: "true" },
      }),
    /flatten refused/,
  );
  assert.equal(calls, 0, "no exchange call is made");
  assert.match(lines[0] ?? "", /paper instance/);
  const src = readFileSync("src/rotate.ts", "utf8");
  assert.match(
    src,
    /runFlatten\(\{ rest, symbol, out \}\)/,
    "rotate reaches cancel-all only through runFlatten",
  );
});
