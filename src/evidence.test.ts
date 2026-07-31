import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildEvidence,
  formatEvidence,
  formatEvidenceReport,
  projectionLines,
  EXTRAPOLATION_DISCLAIMER,
  MIN_EVIDENCE_DAYS,
  type CandidateEvidence,
  type EvidenceDay,
  type EvidenceInput,
} from "./evidence.js";

function day(over: Partial<EvidenceDay> = {}): EvidenceDay {
  return {
    day: "2026-07-25",
    cycles: 2,
    netQuote: 1,
    captureRatio: 0.25,
    inventoryDrawdownQuote: -3,
    zigzagReversals: 8,
    ...over,
  };
}

function daysOf(n: number, over: Partial<EvidenceDay> = {}): EvidenceDay[] {
  return Array.from({ length: n }, (_, i) =>
    day({ day: `2026-07-${String(i + 1).padStart(2, "0")}`, ...over }),
  );
}

function input(over: Partial<EvidenceInput> = {}): EvidenceInput {
  return {
    label: "base",
    symbol: "LINKUSDT",
    days: daysOf(30),
    totalQuoteCapital: 120,
    quotePerOrder: 12,
    ...over,
  };
}

// ---- the summary (reused numbers, nothing recomputed) ----

test("the summary aggregates the replayed days", () => {
  const e = buildEvidence(
    input({ days: [day({ cycles: 3, netQuote: 2 }), day({ cycles: 1, netQuote: -0.5 })] }),
  );
  assert.equal(e.cycles, 4);
  assert.ok(Math.abs(e.netQuote - 1.5) < 1e-9);
  assert.equal(e.daysObserved, 2);
});

test("mean capture ignores days that offered nothing, rather than scoring them zero", () => {
  const e = buildEvidence(
    input({ days: [day({ captureRatio: 0.4 }), day({ captureRatio: null, zigzagReversals: 0 })] }),
  );
  assert.equal(e.meanCapture, 0.4);
  const quiet = buildEvidence(input({ days: [day({ captureRatio: null })] }));
  assert.equal(quiet.meanCapture, null);
});

test("drawdown is the worst single day, not the sum", () => {
  const e = buildEvidence(
    input({ days: [day({ inventoryDrawdownQuote: -4 }), day({ inventoryDrawdownQuote: -19 })] }),
  );
  assert.equal(e.worstDrawdownQuote, -19, "the Layer-2 limit is evaluated at a point in time");
});

// ---- the one derived number, and its disclaimer ----

test("the projection is (net / days) x 30", () => {
  const e = buildEvidence(input({ days: daysOf(10, { netQuote: 0.7 }) }));
  assert.ok(Math.abs(e.netQuote - 7) < 1e-9);
  assert.ok(Math.abs(e.projected30dQuote! - 21) < 1e-9);
});

test("a window shorter than the minimum yields no projection at all", () => {
  const e = buildEvidence(input({ days: daysOf(MIN_EVIDENCE_DAYS - 1) }));
  assert.equal(e.projected30dQuote, null);
  const text = projectionLines(e).join("\n");
  assert.match(text, /no 30-day projection: 6 day\(s\) observed, minimum 7/);
  assert.doesNotMatch(text, /would net approximately/);
});

test("the figure is NEVER emitted without the disclaimer (20.3)", () => {
  const cases: CandidateEvidence[] = [
    buildEvidence(input()),
    buildEvidence(input({ days: daysOf(30, { netQuote: -2 }) })),
    buildEvidence(input({ days: daysOf(30, { netQuote: 0 }) })),
    buildEvidence(input({ halted: true, haltReason: "risk halt" })),
  ];
  for (const e of cases) {
    for (const rendered of [
      projectionLines(e).join("\n"),
      formatEvidence(e).join("\n"),
      formatEvidenceReport([e]).join("\n"),
    ]) {
      assert.match(rendered, /would net approximately/, "the figure should be present in this case");
      for (const line of EXTRAPOLATION_DISCLAIMER) {
        assert.ok(
          rendered.includes(line),
          `a rendering emitted the projection without the disclaimer:\n${rendered}`,
        );
      }
    }
  }
});

test("only one place in the module renders the figure", () => {
  // The structural half of the rule above: a second render site could print
  // the number without the disclaimer and the behavioural test would not see
  // it. If this fails, the new site must be reverted, not given its own copy
  // of the disclaimer.
  const source = readFileSync(new URL("../src/evidence.ts", import.meta.url), "utf8");
  const sites = source.split("would net approximately").length - 1;
  assert.equal(sites, 1, `the projection is rendered in ${sites} places; 20.3 allows exactly one`);
});

test("a halted run says the rate stopped, next to the figure", () => {
  const text = projectionLines(buildEvidence(input({ halted: true, haltReason: "H2" }))).join("\n");
  assert.match(text, /would net approximately \+30\.00 quote over 30 days — but the run ended HALTED/);
});

test("a losing window projects a loss, with its sign", () => {
  const text = projectionLines(buildEvidence(input({ days: daysOf(30, { netQuote: -1 }) }))).join("\n");
  assert.match(text, /net approximately -30\.00 quote/);
});

// ---- the report ----

test("the report carries the sizing it was run at and the optimistic-fill caveat", () => {
  const text = formatEvidenceReport([
    buildEvidence(input({ totalQuoteCapital: 500, quotePerOrder: 50 })),
  ]).join("\n");
  assert.match(text, /base on LINKUSDT — 500 quote capital, 50\/order/);
  assert.match(text, /60 cycle\(s\), net \+30\.00 over 30 day\(s\)/);
  assert.match(text, /mean capture 0\.25 \| worst inventory dd -3\.00/);
  assert.match(text, /backtest fills are optimistic/);
});

test("several candidates each get their own disclaimed figure", () => {
  const text = formatEvidenceReport([
    buildEvidence(input({ label: "base" })),
    buildEvidence(input({ label: "tight-bnb", days: daysOf(30, { netQuote: 0.4 }) })),
  ]).join("\n");
  assert.equal(text.split("would net approximately").length - 1, 2);
  assert.equal(text.split(EXTRAPOLATION_DISCLAIMER[0]!).length - 1, 2, "one disclaimer per figure");
});

test("no replayable candidate says so rather than printing an empty report", () => {
  assert.deepEqual(formatEvidenceReport([]), ["  (no candidate had enough history to replay)"]);
});
