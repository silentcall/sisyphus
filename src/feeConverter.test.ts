import { test } from "node:test";
import assert from "node:assert/strict";

import { FeeConverter } from "./feeConverter.js";

test("fee converter primes BNB, caches its quote rate, and unrefs the refresh timer", async () => {
  const calls: string[] = [];
  const converter = new FeeConverter({
    rest: {
      publicGet: async (path, params) => {
        calls.push(`${path}?symbol=${String(params?.["symbol"])}`);
        return { symbol: "BNBUSDT", price: "600" };
      },
    },
    quoteAsset: "USDT",
    intervalMs: 60_000,
  });

  await converter.start(["BNB"]);

  assert.deepEqual(calls, ["/api/v3/ticker/price?symbol=BNBUSDT"]);
  assert.equal(converter.rateFor("BNB"), 600);
  assert.equal(converter.timerHasRef, false);
  converter.stop();
});
