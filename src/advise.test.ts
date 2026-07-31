import { test } from "node:test";
import assert from "node:assert/strict";

import { parseAdviseArgs, rankCandidates, variantFor } from "./advise.js";
import { adviseSizing } from "./advisor.js";
import type { SymbolReport } from "./scan.js";
import type { SymbolFilters } from "./exchangeFilters.js";

function filters(over: Partial<SymbolFilters> = {}): SymbolFilters {
  return {
    symbol: "LINKUSDT",
    baseAsset: "LINK",
    quoteAsset: "USDT",
    tickSize: "0.001",
    minPrice: "0.001",
    maxPrice: "1000",
    stepSize: "0.01",
    minQty: "0.01",
    maxQty: "100000",
    minNotional: 5,
    ...over,
  };
}

function report(over: Partial<SymbolReport> = {}): SymbolReport {
  return {
    symbol: "LINKUSDT",
    eligible: true,
    reasons: [],
    score: { revPerDay: 8, liveness: 0.9, score: 7.2 },
    range: { lowerBound: 8.045, upperBound: 8.673, stepPctAtTop: 0.9 },
    lastClose: 8.3,
    quoteVolume24h: 12_000_000,
    sMin: 0.008,
    optimal: { stepFraction: 0.008, multiple: 1, netCapture: 0.048, candidates: [] },
    filters: filters(),
    ...over,
  };
}

// ---- argument parsing ----

test("balance and riskPct are required; the rest have defaults", () => {
  const a = parseAdviseArgs(["--balance", "1000", "--riskPct", "12"]);
  assert.equal(a.balanceQuote, 1000);
  assert.equal(a.riskPct, 12);
  assert.equal(a.days, 30, "20.3's default lookback");
  assert.equal(a.top, 1);
  assert.equal(a.numGrids, null, "null means: use the running config's numGrids");
  assert.equal(a.gate, null);
  assert.equal(a.backtest, true);
});

test("a missing required argument prints usage rather than sizing from a NaN", () => {
  assert.throws(() => parseAdviseArgs(["--riskPct", "12"]), /usage: npm run advise/);
  assert.throws(() => parseAdviseArgs(["--balance", "1000"]), /usage: npm run advise/);
  assert.throws(() => parseAdviseArgs(["--balance", "abc", "--riskPct", "5"]), /--balance needs a number/);
  assert.throws(() => parseAdviseArgs(["--balance", "1000", "--riskPct"]), /--riskPct needs a number/);
});

test("out-of-range options are rejected at the boundary", () => {
  const base = ["--balance", "1000", "--riskPct", "12"];
  assert.throws(() => parseAdviseArgs([...base, "--days", "0"]), /--days must be an integer 1\.\.180/);
  assert.throws(() => parseAdviseArgs([...base, "--days", "181"]), /--days/);
  assert.throws(() => parseAdviseArgs([...base, "--days", "1.5"]), /integer/);
  assert.throws(() => parseAdviseArgs([...base, "--top", "6"]), /--top must be an integer 1\.\.5/);
  assert.equal(parseAdviseArgs([...base, "--days", "180", "--top", "5"]).days, 180);
});

test("the gate is validated against Section 14's list, case-insensitively", () => {
  assert.equal(parseAdviseArgs(["--balance", "1", "--riskPct", "1", "--gate", "g3"]).gate, "G3");
  assert.throws(
    () => parseAdviseArgs(["--balance", "1", "--riskPct", "1", "--gate", "G9"]),
    /--gate must be one of G1, G2, G3, G4, G5/,
  );
});

test("--no-backtest skips the evidence section", () => {
  assert.equal(parseAdviseArgs(["--balance", "1", "--riskPct", "1", "--no-backtest"]).backtest, false);
});

// ---- ranking ----

test("eligible pairs rank by score, best first", () => {
  const ranked = rankCandidates(
    [
      report({ symbol: "AUSDT", score: { revPerDay: 1, liveness: 1, score: 3 } }),
      report({ symbol: "BUSDT", score: { revPerDay: 1, liveness: 1, score: 9 } }),
    ],
    "LINKUSDT",
  );
  assert.deepEqual(
    ranked.map((r) => r.symbol),
    ["BUSDT", "AUSDT"],
  );
});

test("an eligible pair with no derivable range cannot be sized, so it is not offered", () => {
  const ranked = rankCandidates([report({ symbol: "AUSDT", range: null })], "LINKUSDT");
  assert.deepEqual(ranked, [], "no range means no variant to replay and no bounds to recommend");
});

test("with nothing eligible the incumbent is still sized — that is the pair in use", () => {
  const ranked = rankCandidates(
    [
      report({ symbol: "AUSDT", eligible: false, reasons: ["status BREAK"] }),
      report({ symbol: "LINKUSDT", eligible: false, reasons: ["testnet liveness 30% < 50%"] }),
    ],
    "LINKUSDT",
  );
  assert.deepEqual(
    ranked.map((r) => r.symbol),
    ["LINKUSDT"],
  );
});

test("an eligible candidate outranks the incumbent fallback", () => {
  const ranked = rankCandidates(
    [report({ symbol: "AUSDT" }), report({ symbol: "LINKUSDT", eligible: false, reasons: ["x"] })],
    "LINKUSDT",
  );
  assert.deepEqual(
    ranked.map((r) => r.symbol),
    ["AUSDT"],
  );
});

test("nothing eligible and no usable incumbent yields nothing to size", () => {
  assert.deepEqual(
    rankCandidates([report({ eligible: false, reasons: ["x"], range: null })], "LINKUSDT"),
    [],
  );
});

// ---- the replayed variant ----

test("the evidence replays the RECOMMENDED configuration, not the running one", () => {
  const sizing = adviseSizing({ balanceQuote: 1000, riskPct: 12, numGrids: 10, filters: filters() });
  const v = variantFor(report({ symbol: "AVAXUSDT" }), sizing);
  assert.equal(v.label, "avaxusdt", "lab labels are [a-z0-9-]{1,24}");
  assert.deepEqual(
    v.overrides,
    {
      lowerBound: 8.045,
      upperBound: 8.673,
      numGrids: 10,
      quotePerOrder: 12,
      totalQuoteCapital: 120,
    },
    "no symbol override: the lab fans one market stream out to all variants",
  );
});

test("the variant label survives the lab's label rules", () => {
  const sizing = adviseSizing({ balanceQuote: 1000, riskPct: 12, numGrids: 10, filters: filters() });
  const v = variantFor(report({ symbol: "1000SATSUSDT" }), sizing);
  assert.match(v.label, /^[a-z0-9-]{1,24}$/);
});
