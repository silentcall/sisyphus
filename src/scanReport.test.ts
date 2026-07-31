import { test } from "node:test";
import assert from "node:assert/strict";

import {
  capturePctPerDay,
  configuredStepPctAtTop,
  formatCandidateTable,
  formatRejectedSection,
  groupRejections,
  rejectionCategory,
  renderTable,
  type ScanRowView,
} from "./scanReport.js";

function row(over: Partial<ScanRowView> = {}): ScanRowView {
  return {
    symbol: "LINKUSDT",
    eligible: true,
    reasons: [],
    score: { revPerDay: 8, liveness: 0.9, score: 7.2 },
    range: { lowerBound: 8.045, upperBound: 8.673, stepPctAtTop: 0.9 },
    lastClose: 8.3,
    quoteVolume24h: 12_000_000,
    sMin: 0.008,
    optimal: { stepFraction: 0.008, multiple: 1, netCapture: 0.048 },
    ...over,
  };
}

// ---- table mechanics ----

test("columns stay aligned when one cell is much wider than its header", () => {
  const lines = renderTable(
    [
      { header: "symbol", align: "left" },
      { header: "score", align: "right" },
    ],
    [
      ["A", "1.0"],
      ["AVERYLONGSYMBOLUSDT", "12.5"],
    ],
  );
  const scoreColumn = lines.map((l) => l.length);
  assert.equal(new Set(scoreColumn.slice(0, 2)).size, 1, "header and rule must be the same width");
  assert.ok(lines[2]!.endsWith("  1.0"), `right-aligned under a wide left column: ${lines[2]}`);
  assert.ok(lines[3]!.endsWith(" 12.5"));
});

test("a short row does not leave trailing whitespace", () => {
  const lines = renderTable(
    [
      { header: "a", align: "left" },
      { header: "b", align: "left" },
    ],
    [["xx", ""]],
  );
  assert.equal(lines[2], "xx");
});

// ---- the candidate table ----

test("the candidate table prints score, capture, s* and the derived range", () => {
  const text = formatCandidateTable([row()]).join("\n");
  assert.match(text, /symbol\s+score\s+rev\/day\s+live\s+s\*\s+cap %\/d\s+range\s+step@top/);
  assert.match(text, /LINKUSDT\s+7\.2\s+8\.0\s+90%\s+0\.80% \(1x\)\s+4\.80\s+8\.045 - 8\.673\s+0\.90%/);
});

test("capture is the measured window figure, and is labelled as history", () => {
  assert.equal(capturePctPerDay(row()), 4.8);
  assert.equal(capturePctPerDay(row({ optimal: null })), null, "no measurement is not a zero measurement");
  const text = formatCandidateTable([row()]).join("\n");
  assert.match(text, /not a forecast/, "18.5 forbids presenting a measured rate as a projection");
});

test("a symbol without a derivable range still renders, with gaps not zeros", () => {
  const text = formatCandidateTable([row({ range: null, optimal: null })]).join("\n");
  assert.match(text, /LINKUSDT\s+7\.2\s+8\.0\s+90%\s+-\s+-\s+-\s+-/);
});

test("the table preserves caller ordering — the report never re-ranks", () => {
  const lines = formatCandidateTable([
    row({ symbol: "AAAUSDT", score: { revPerDay: 1, liveness: 1, score: 1 } }),
    row({ symbol: "BBBUSDT", score: { revPerDay: 9, liveness: 1, score: 9 } }),
  ]);
  assert.ok(lines[2]!.includes("AAAUSDT"), "sorting is a scoring decision, made upstream");
  assert.ok(lines[3]!.includes("BBBUSDT"));
});

test("the overflow count is stated rather than silently truncating", () => {
  const rows = Array.from({ length: 14 }, (_, i) => row({ symbol: `S${i}USDT` }));
  const text = formatCandidateTable(rows, 10).join("\n");
  assert.match(text, /and 4 more eligible/);
  assert.ok(!text.includes("S10USDT"));
});

test("no eligible candidates says so instead of printing an empty table", () => {
  assert.deepEqual(formatCandidateTable([]), ["  (no eligible candidates)"]);
});

// ---- rejections ----

test("reasons bucket by the floor that failed, not by their embedded numbers", () => {
  assert.equal(rejectionCategory("24h quote volume 1234 < 5000000"), "24h volume below floor");
  assert.equal(rejectionCategory("24h quote volume 99 < 5000000"), "24h volume below floor");
  assert.equal(
    rejectionCategory("quotePerOrder 100 < 1.5x minNotional 200"),
    "quotePerOrder below 1.5x minNotional",
  );
  assert.equal(rejectionCategory("base USDC is excluded (pegged/wrapped)"), "excluded base (pegged/wrapped)");
  assert.equal(rejectionCategory("testnet liveness 30% < 50%"), "testnet liveness below floor");
  assert.equal(rejectionCategory("status BREAK"), "not TRADING");
  assert.equal(rejectionCategory("no valid range derivable"), "no valid range derivable");
  assert.equal(rejectionCategory("scan failed: fetch failed"), "scan failed (fetch or parse error)");
  assert.equal(rejectionCategory("something new"), "something new", "an unknown reason survives verbatim");
});

test("a symbol failing two floors is counted under both", () => {
  const groups = groupRejections([
    row({ symbol: "AUSDT", eligible: false, reasons: ["status BREAK", "24h quote volume 1 < 5000000"] }),
    row({ symbol: "BUSDT", eligible: false, reasons: ["24h quote volume 2 < 5000000"] }),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.category, g.count]),
    [
      ["24h volume below floor", 2],
      ["not TRADING", 1],
    ],
    "the question is what is excluding pairs, not how many pairs were excluded",
  );
  assert.deepEqual(groups[0]!.symbols, ["AUSDT", "BUSDT"]);
});

test("the rejected section summarises causes and surfaces the near misses", () => {
  const rows = [
    row({
      symbol: "AUSDT",
      eligible: false,
      reasons: ["24h quote volume 1 < 5000000"],
      score: { revPerDay: 2, liveness: 1, score: 2 },
    }),
    row({
      symbol: "BUSDT",
      eligible: false,
      reasons: ["24h quote volume 2 < 5000000"],
      score: { revPerDay: 9, liveness: 1, score: 9 },
    }),
    row({
      symbol: "CUSDT",
      eligible: false,
      reasons: ["status BREAK", "no valid range derivable"],
      score: { revPerDay: 30, liveness: 1, score: 30 },
    }),
  ];
  const text = formatRejectedSection(rows).join("\n");
  assert.match(text, /2x 24h volume below floor: AUSDT, BUSDT/);
  assert.match(text, /failed exactly one floor/);
  const near = text.slice(text.indexOf("failed exactly one floor"));
  assert.match(near, /BUSDT \(score 9\.0\): 24h quote volume 2 < 5000000/);
  assert.ok(near.indexOf("BUSDT") < near.indexOf("AUSDT"), "the best near miss is listed first");
  assert.ok(!near.includes("CUSDT"), "two floors away is not a near miss, however high it scores");
});

test("long symbol lists are capped with a count, not truncated silently", () => {
  const rows = Array.from({ length: 9 }, (_, i) =>
    row({ symbol: `S${i}USDT`, eligible: false, reasons: ["status BREAK"] }),
  );
  assert.match(formatRejectedSection(rows).join("\n"), /S5USDT, \+3 more/);
});

test("nothing rejected reads as a clean scan", () => {
  assert.deepEqual(formatRejectedSection([row()]), ["  (none — every scanned pair passed the floors)"]);
});

// ---- configured vs derived ----

test("configured step is expressed in the same units as the derived range", () => {
  // [8.0, 8.8], 10 grids -> step 0.08 -> 0.909% of the top level.
  assert.ok(
    Math.abs(configuredStepPctAtTop({ lowerBound: 8, upperBound: 8.8, numGrids: 10 }) - 0.909090909) < 1e-6,
  );
  assert.equal(configuredStepPctAtTop({ lowerBound: 0, upperBound: 0, numGrids: 10 }), 0);
  assert.equal(configuredStepPctAtTop({ lowerBound: 8, upperBound: 8.8, numGrids: 0 }), 0);
});
