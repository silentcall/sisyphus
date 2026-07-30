import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildConfig } from "./config.js";
import { parseGateTransitions, performScan, unhealthyStreakMs, type MarketDataClient } from "./scan.js";
import { GridStore } from "./state.js";

const HOUR = 3_600_000;

test("parseGateTransitions orders by ts and reads RED/GREEN from the message", () => {
  const t = parseGateTransitions([
    { ts: 200, message: "gate GREEN: trading enabled" },
    { ts: 100, message: "gate RED: spread 47.1x its rolling median (max 3x)" },
  ]);
  assert.deepEqual(t, [
    { ts: 100, red: true },
    { ts: 200, red: false },
  ]);
});

test("unhealthyStreakMs: streak survives across scans, breaks on healthy, resets on symbol change", () => {
  const now = 100 * HOUR;
  const scans = [
    { ts: now - 30 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 24 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 18 * HOUR, symbol: "AVAXUSDT", unhealthy: false }, // breaks
    { ts: now - 12 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
  ];
  assert.equal(unhealthyStreakMs(scans, "AVAXUSDT", now, 9 * HOUR), 12 * HOUR);
  assert.equal(unhealthyStreakMs(scans, "SOLUSDT", now, 9 * HOUR), 0, "other symbol has no rows");
  assert.equal(unhealthyStreakMs([], "AVAXUSDT", now, 9 * HOUR), 0);
});

test("unhealthyStreakMs breaks sparse evidence but preserves the 1.5x boundary and sorts input", () => {
  const now = 100 * HOUR;
  const maxGap = 9 * HOUR;

  assert.equal(
    unhealthyStreakMs(
      [
        { ts: now - 12 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
        { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
      ],
      "AVAXUSDT",
      now,
      maxGap,
    ),
    12 * HOUR,
    "scans one interval apart accumulate",
  );

  assert.equal(
    unhealthyStreakMs(
      [
        { ts: now - 18 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
        { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
      ],
      "AVAXUSDT",
      now,
      maxGap,
    ),
    6 * HOUR,
    "a gap over 1.5 intervals restarts the streak",
  );

  const boundary = [
    { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now - 15 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
  ];
  assert.equal(
    unhealthyStreakMs(boundary, "AVAXUSDT", now, maxGap),
    15 * HOUR,
    "exactly 1.5 intervals remains continuous, even when input is out of order",
  );
  assert.equal(
    unhealthyStreakMs(
      [
        { ts: now - 14.9 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
        { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
      ],
      "AVAXUSDT",
      now,
      maxGap,
    ),
    14.9 * HOUR,
    "a gap just under the boundary remains continuous",
  );
});

test("scans table round-trips snapshots and incumbentScans filters by role", () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "scans-")), "t.db"));
  const now = 50 * HOUR;
  store.addScanRow({
    ts: now - 6 * HOUR,
    symbol: "AVAXUSDT",
    role: "incumbent",
    eligible: true,
    unhealthy: true,
    score: 2.5,
    inputs: "{}",
  });
  store.addScanRow({
    ts: now - 6 * HOUR,
    symbol: "SOLUSDT",
    role: "candidate",
    eligible: true,
    unhealthy: null,
    score: 7.1,
    inputs: "{}",
  });
  store.addScanRow({
    ts: now,
    symbol: "AVAXUSDT",
    role: "incumbent",
    eligible: true,
    unhealthy: true,
    score: 2.0,
    inputs: "{}",
  });
  const inc = store.incumbentScans(0);
  assert.deepEqual(inc, [
    { ts: now - 6 * HOUR, symbol: "AVAXUSDT", unhealthy: true },
    { ts: now, symbol: "AVAXUSDT", unhealthy: true },
  ]);
  assert.equal(unhealthyStreakMs(inc, "AVAXUSDT", now, 9 * HOUR), 6 * HOUR);
  store.close();
});

function symbolInfo(symbol: string, baseAsset: string): Record<string, unknown> {
  return {
    symbol,
    baseAsset,
    quoteAsset: "USDT",
    status: "TRADING",
    filters: [
      { filterType: "PRICE_FILTER", tickSize: "0.01", minPrice: "0.01", maxPrice: "1000000" },
      { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001", maxQty: "1000000" },
      { filterType: "NOTIONAL", minNotional: "1" },
    ],
  };
}

function klinePage(symbol: string, older: boolean): unknown[][] {
  const base = symbol === "BTCUSDT" ? 100 : 200;
  const offset = older ? 0 : 720;
  return Array.from({ length: 720 }, (_, i) => {
    const close = base + ((offset + i) % 2 === 0 ? 0 : 2);
    return [(offset + i) * 60_000, String(close), String(close + 1), String(close - 1), String(close)];
  });
}

function marketFixture(
  malformedSymbol?: string,
  malformedKind: "empty" | "nonfinite" = "empty",
): {
  rest: MarketDataClient;
  calls: { path: string; params: Record<string, string | number | boolean | undefined> | undefined }[];
} {
  const calls: { path: string; params: Record<string, string | number | boolean | undefined> | undefined }[] =
    [];
  const rest: MarketDataClient = {
    publicGet: async (path, params) => {
      calls.push({ path, params });
      if (path === "/api/v3/exchangeInfo") {
        return { symbols: [symbolInfo("BTCUSDT", "BTC"), symbolInfo("ETHUSDT", "ETH")] };
      }
      if (path === "/api/v3/ticker/24hr") {
        return [
          { symbol: "BTCUSDT", quoteVolume: "50000000" },
          { symbol: "ETHUSDT", quoteVolume: "40000000" },
        ];
      }
      if (path === "/api/v3/klines") {
        const symbol = String(params?.["symbol"]);
        if (symbol === malformedSymbol) {
          return malformedKind === "empty" ? [] : [[0, "100", "Infinity", "99", "100"]];
        }
        return klinePage(symbol, params?.["endTime"] !== undefined);
      }
      throw new Error(`unexpected market-data path ${path}`);
    },
  };
  return { rest, calls };
}

function scanConfig() {
  return buildConfig({
    lowerBound: 80,
    upperBound: 120,
    symbol: "BTCUSDT",
    useTestnet: false,
    telegramEnabled: false,
    universeTop: 5,
    minQuoteVolume24h: 0,
  });
}

test("performScan reuses the incumbent's two-page kline fetch for health", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "scan-cache-")), "t.db"));
  const { rest, calls } = marketFixture();

  await performScan(scanConfig(), store, () => {}, rest);

  const incumbentKlines = calls.filter(
    (c) => c.path === "/api/v3/klines" && c.params?.["symbol"] === "BTCUSDT",
  );
  assert.equal(
    incumbentKlines.length,
    2,
    "incumbent paging should happen once, not once for score and again for health",
  );
  assert.equal(incumbentKlines[0]!.params?.["endTime"], undefined);
  assert.equal(typeof incumbentKlines[1]!.params?.["endTime"], "number");
  store.close();
});

test("performScan records empty and non-finite candidate klines as scan failures", async () => {
  for (const [kind, expected] of [
    ["empty", "empty klines"],
    ["nonfinite", "non-finite"],
  ] as const) {
    const store = new GridStore(join(mkdtempSync(join(tmpdir(), `scan-${kind}-`)), "t.db"));
    const { rest } = marketFixture("ETHUSDT", kind);

    await performScan(scanConfig(), store, () => {}, rest);

    const candidate = store.latestScanRows().find((r) => r.symbol === "ETHUSDT");
    assert.ok(candidate);
    assert.equal(candidate.eligible, false);
    assert.equal(candidate.score, 0);
    const inputs = JSON.parse(candidate.inputs) as { reasons: string[] };
    assert.ok(inputs.reasons.some((r) => r.includes("scan failed") && r.includes(expected)));
    store.close();
  }
});
