import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bankableAmount } from "./bank.js";
import { GridStore } from "./state.js";

test("bankableAmount: nothing until the excess reaches the threshold, then the full excess", () => {
  assert.equal(bankableAmount(9.99, 0, 10), 0);
  assert.equal(bankableAmount(10, 0, 10), 10);
  assert.equal(bankableAmount(13.4, 0, 10), 13.4, "banks the full excess, not just the threshold");
  assert.ok(Math.abs(bankableAmount(23.4, 13.4, 10) - 10) < 1e-9, "already-banked money doesn't re-bank");
  assert.equal(bankableAmount(22, 13.4, 10), 0, "excess 8.6 below threshold");
});

test("bankableAmount: drawdown after a banked high-water mark banks nothing (monotonic ledger)", () => {
  assert.equal(bankableAmount(5, 13.4, 10), 0, "negative excess never banks");
  assert.equal(bankableAmount(-20, 0, 10), 0, "lifetime losses never bank");
});

test("bank ledger round-trips and sums; restart-idempotent by construction", () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "bank-")), "t.db"));
  assert.equal(store.bankedTotal("testnet"), 0);
  store.addBankEntry({ ts: 1000, amountQuote: 10.5, lifetimeNetQuote: 10.5, environment: "testnet" });
  store.addBankEntry({ ts: 2000, amountQuote: 11.2, lifetimeNetQuote: 21.7, environment: "testnet" });
  assert.ok(Math.abs(store.bankedTotal("testnet") - 21.7) < 1e-9);
  // The engine recomputes bankable from (lifetime - bankedTotal) each cycle,
  // so a crash between ledger write and alert can never double-bank.
  assert.equal(bankableAmount(21.7, store.bankedTotal("testnet"), 10), 0);
  store.close();
});

test("bank totals are environment-wide but isolated from other environments", () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "bank-")), "t.db"));
  store.addBankEntry({ ts: 1, amountQuote: 10, lifetimeNetQuote: 10, environment: "testnet" });
  store.addBankEntry({ ts: 2, amountQuote: 20, lifetimeNetQuote: 20, environment: "live" });

  assert.equal(store.bankedTotal("testnet"), 10);
  assert.equal(store.bankedTotal("live"), 20);
  store.close();
});
