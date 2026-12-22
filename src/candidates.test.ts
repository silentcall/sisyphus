import { test } from "node:test";
import assert from "node:assert/strict";

import { candidatesPayload } from "./candidates.js";

const NOW = Date.UTC(2026, 7, 9, 12);
const HOUR = 3_600_000;

function row(
  symbol: string,
  score: number,
  over: {
    ts?: number;
    role?: string;
    eligible?: boolean;
    inputs?: string;
    reasons?: string[];
    range?: unknown;
  } = {},
) {
  return {
    ts: over.ts ?? NOW - HOUR,
    symbol,
    role: over.role ?? "candidate",
    eligible: over.eligible ?? true,
    score,
    inputs:
      over.inputs ??
      JSON.stringify({
        reasons: over.reasons ?? [],
        range:
          over.range === undefined ? { lowerBound: 7.8, upperBound: 8.55, stepPctAtTop: 0.88 } : over.range,
        quoteVolume24h: 42_000_000,
      }),
  };
}

test("candidates come back best-first, carrying the scanner's own score", () => {
  const p = candidatesPayload(
    [row("ADAUSDT", 12.5), row("LINKUSDT", 4, { role: "incumbent" }), row("TUTUSDT", 175.8)],
    NOW,
    6 * HOUR,
  );
  assert.deepEqual(
    p.candidates.map((c) => c.symbol),
    ["TUTUSDT", "ADAUSDT", "LINKUSDT"],
  );
  assert.equal(p.incumbent, "LINKUSDT");
  assert.equal(p.candidates[0]!.score, 175.8, "the score is carried through, never recomputed");
  assert.equal(p.candidates[0]!.lowerBound, 7.8);
  assert.equal(p.candidates[0]!.stepPctAtTop, 0.88);
});

test("rejected rows keep their reasons; eligible ones carry none", () => {
  const p = candidatesPayload(
    [
      row("GOODUSDT", 10),
      row("THINUSDT", 3, { eligible: false, reasons: ["24h volume below floor", "step under fee floor"] }),
    ],
    NOW,
    6 * HOUR,
  );
  assert.deepEqual(
    p.candidates.map((c) => c.symbol),
    ["GOODUSDT"],
  );
  assert.deepEqual(p.candidates[0]!.reasons, [], "an eligible row has nothing to explain");
  assert.deepEqual(
    p.rejected.map((c) => c.symbol),
    ["THINUSDT"],
  );
  assert.deepEqual(p.rejected[0]!.reasons, ["24h volume below floor", "step under fee floor"]);
});

test("a stale snapshot is flagged and still shown, with its age", () => {
  const fresh = candidatesPayload([row("A", 1)], NOW, 6 * HOUR);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.ageMs, HOUR);

  // Hiding it would leave the operator with nothing and no explanation, which
  // is worse than old data honestly labelled.
  const old = candidatesPayload([row("A", 1, { ts: NOW - 30 * HOUR })], NOW, 6 * HOUR);
  assert.equal(old.stale, true);
  assert.equal(old.ageMs, 30 * HOUR);
  assert.equal(old.candidates.length, 1, "stale data is still returned");
});

test("no scan yet is an empty, explicitly stale payload rather than an error", () => {
  const p = candidatesPayload([], NOW, 6 * HOUR);
  assert.equal(p.scanTs, null);
  assert.equal(p.ageMs, null);
  assert.equal(p.stale, true, "never scanned is not fresh");
  assert.deepEqual(p.candidates, []);
  assert.equal(p.incumbent, null);
});

test("a truncated or reshaped inputs blob degrades to a usable row", () => {
  // scan.ts writes this JSON; a crash mid-write or a future shape change must
  // not make the whole panel throw.
  for (const bad of ["", "{", "null", '"text"', "[]", '{"range":"nope"}']) {
    const p = candidatesPayload([row("ODDUSDT", 5, { inputs: bad })], NOW, 6 * HOUR);
    assert.equal(p.candidates.length, 1, `${bad} should still yield a row`);
    assert.equal(p.candidates[0]!.symbol, "ODDUSDT");
    assert.equal(p.candidates[0]!.lowerBound, null, "an unusable range reads as absent, not as zero");
  }
});

test("non-finite numbers in the blob never reach the payload", () => {
  const p = candidatesPayload(
    [
      row("NANUSDT", 7, {
        inputs: JSON.stringify({
          range: { lowerBound: "8.1", upperBound: null, stepPctAtTop: 0.9 },
          quoteVolume24h: "lots",
        }),
      }),
    ],
    NOW,
    6 * HOUR,
  );
  const c = p.candidates[0]!;
  assert.equal(c.lowerBound, null, "a string is not a number");
  assert.equal(c.upperBound, null);
  assert.equal(c.stepPctAtTop, 0.9);
  assert.equal(c.quoteVolume24h, null);
});

test("the list is capped so one panel cannot render the whole universe", () => {
  const many = Array.from({ length: 40 }, (_, i) => row(`S${i}USDT`, i));
  const p = candidatesPayload(many, NOW, 6 * HOUR, 10);
  assert.equal(p.candidates.length, 10);
  assert.equal(p.candidates[0]!.symbol, "S39USDT", "capped after ranking, not before");
});

test("24.2: the incumbent's own row is always served, even when it ranks below the capped lists", () => {
  const rows = [
    row("BTCUSDT", 13.9, {
      role: "incumbent",
      range: { lowerBound: 73765.36, upperBound: 79274.82, stepPctAtTop: 0.87 },
    }),
    ...Array.from({ length: 15 }, (_, i) => row(`HOT${i}USDT`, 100 + i)),
  ];
  const p = candidatesPayload(rows, NOW, 6 * HOUR, 10);
  assert.equal(p.candidates.length, 10);
  assert.ok(!p.candidates.some((c) => c.symbol === "BTCUSDT"), "the incumbent is outranked out of the list");
  assert.equal(p.incumbent, "BTCUSDT");
  assert.equal(p.incumbentRow?.symbol, "BTCUSDT");
  assert.equal(p.incumbentRow?.lowerBound, 73765.36);
  assert.equal(candidatesPayload([], NOW, 6 * HOUR).incumbentRow, null);
});
