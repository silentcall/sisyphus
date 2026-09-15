import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { analyseWindow, footer, formatRatio, formatRiskAdjusted, walkForwardReport } from "./validate.js";
import { MIN_OBS, riskAdjusted, type DayEquityInput } from "./validation.js";

function day(n: number): string {
  return new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
}

/** n days of a bot that books +1 realized every day while its inventory sinks. */
function sinkingDays(n: number): DayEquityInput[] {
  return Array.from({ length: n }, (_, i) => ({
    day: day(i),
    netQuote: 1,
    inventoryMtmQuote: -2 * i,
  }));
}

function closes(n: number, price: (i: number) => number): { day: string; close: number }[] {
  return Array.from({ length: n }, (_, i) => ({ day: day(i), close: price(i) }));
}

test("an unavailable ratio prints its reason, never a blank or a zero", () => {
  assert.equal(
    formatRatio({ value: null, note: "insufficient data (n=4, need 30)" }),
    "insufficient data (n=4, need 30)",
  );
  assert.equal(formatRatio({ value: null, note: null }), "unavailable");
  assert.equal(formatRatio({ value: 1.234, note: null }), "1.23");
});

test("a short window prints the refusal in place of both ratios", () => {
  const a = analyseWindow({
    days: sinkingDays(5),
    closes: closes(5, () => 100),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(a.ok && a.bot);
  const text = formatRiskAdjusted("bot", a.bot);
  assert.match(text, /Sharpe \(n=4\)\s+insufficient data \(n=4, need 30\)/);
  assert.match(text, /Sortino \(n=4\)\s+insufficient data/);
  // The drawdown is still real and still printed: only the annualized ratios
  // are withheld.
  // Equity runs 1, 0, -1, -2, -3: a 4-quote peak-to-trough decline while the
  // realized series was a flat +1/day.
  assert.match(text, /max drawdown\s+4\.0000 quote/);
});

test("a window missing one day's mark refuses the whole window", () => {
  const days = sinkingDays(MIN_OBS + 1);
  days[3]!.inventoryMtmQuote = null;
  const a = analyseWindow({
    days,
    closes: closes(MIN_OBS + 1, () => 100),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.equal(a.ok, false);
  assert.match(a.reason ?? "", /no end-of-day inventory mark/);
  assert.equal(a.bot, undefined);
});

test("a blocked benchmark reports why, and the bot's own metrics still print", () => {
  const a = analyseWindow({
    days: sinkingDays(MIN_OBS + 1),
    closes: closes(MIN_OBS + 1, () => 100),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
    benchmarkBlockedReason: "window spans generations 3, 4",
  });
  assert.ok(a.ok);
  assert.equal(a.benchmark, undefined);
  assert.equal(a.benchmarkReason, "window spans generations 3, 4");
  assert.ok(a.bot);
});

test("the benchmark is computed on the same capital and scored the same way", () => {
  const n = MIN_OBS + 1;
  const a = analyseWindow({
    days: sinkingDays(n),
    closes: closes(n, (i) => 100 - i), // a falling market
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(a.ok && a.benchmark && a.bot);
  assert.equal(a.benchmark.n, a.bot.n, "both curves span the same observations");
  assert.ok(a.benchmark.totalReturnPct < 0, "buy and hold lost money in a falling market");
  // The bot's realized +1/day would look like a winner; its equity does not.
  assert.ok(a.bot.totalReturnPct < 0, "equity, not realized PnL, is what is scored");
});

test("the printed footer carries the disclaimer and distinguishes the two drawdowns", () => {
  const f = footer();
  assert.match(f, /not the daily report's 'inventory drawdown'/);
  assert.match(f, /Risk-free rate is assumed 0/);
  assert.match(f, new RegExp(`below ${MIN_OBS} daily observations`));
  assert.match(f, /not a forecast/);
});

test("riskAdjusted on a rising market still reports the equity drawdown it had", () => {
  // Sanity that the harness is not silently dropping drawdowns on winners.
  const rising = Array.from({ length: MIN_OBS + 1 }, (_, i) => ({
    day: day(i),
    netQuote: 1,
    inventoryMtmQuote: i === 10 ? -50 : 0,
  }));
  const a = analyseWindow({
    days: rising,
    closes: closes(MIN_OBS + 1, () => 100),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(a.ok && a.points);
  assert.equal(riskAdjusted(a.points, 1000).drawdown.troughDay, day(10));
});

test("the validate script is offline: no .env, no signed calls", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["validate"], "npm run build && node dist/validate.js");
  const src = readFileSync("src/validate.ts", "utf8");
  assert.doesNotMatch(src, /loadCredentials/, "the harness never loads exchange credentials");
  for (const m of src.matchAll(/apiSecret:\s*([^,\n]+)/g)) {
    assert.equal(m[1], '""', "every BinanceRest here is built unsigned");
  }
});

test("no running-bot module imports the validation metrics (22.6 / 23.7)", () => {
  // performance.ts is the ONE sanctioned importer besides the CLI: it is
  // offline work over persisted rows, run by the heartbeat, never by a
  // request and never by a decision path.
  for (const file of [
    "src/engine.ts",
    "src/index.ts",
    "src/risk.ts",
    "src/autopilot.ts",
    "src/webServer.ts",
  ]) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /from "\.\/validation\.js"/, `${file} must not import the offline harness`);
  }
  for (const file of ["src/engine.ts", "src/risk.ts", "src/autopilot.ts", "src/webServer.ts"]) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /from "\.\/performance\.js"/, `${file} must not import the snapshot builder`);
  }
  assert.match(readFileSync("src/performance.ts", "utf8"), /from "\.\/validation\.js"/);
});

test("walk-forward ranks on equity, not on realized PnL", () => {
  // "churner" books more realized PnL every day but its inventory sinks;
  // "steady" books less and stays flat. Ranking on netQuote would crown the
  // churner — which is exactly the selection bias 22.0 names.
  const n = 12;
  const churner = {
    label: "churner",
    points: Array.from({ length: n }, (_, i) => ({ day: day(i), equityQuote: 3 * (i + 1) - 5 * (i + 1) })),
  };
  const steady = {
    label: "steady",
    points: Array.from({ length: n }, (_, i) => ({ day: day(i), equityQuote: 1 * (i + 1) })),
  };
  const text = walkForwardReport([churner, steady], 2);
  assert.match(text, /in-sample winner steady/);
  assert.doesNotMatch(text, /in-sample winner churner/);
  assert.match(text, /IS equity/);
  assert.match(text, /same variant \(steady\) won all 2 folds/);
  assert.match(text, /never adopts/);
});

test("walk-forward refuses to split a window too short for its folds", () => {
  const short = {
    label: "a",
    points: Array.from({ length: 5 }, (_, i) => ({ day: day(i), equityQuote: i })),
  };
  assert.match(walkForwardReport([short], 4), /not enough days \(5\)/);
});

test("an unstable winner is reported as noise, in words", () => {
  const a = { label: "a", points: [0, 5, 6, 1, 2].map((e, i) => ({ day: day(i), equityQuote: e })) };
  const b = { label: "b", points: [0, 1, 2, 9, 20].map((e, i) => ({ day: day(i), equityQuote: e })) };
  const text = walkForwardReport([a, b], 2);
  assert.match(text, /fitting noise|unstable/);
});

test("a benchmark day without a close blocks the comparison instead of shifting it", () => {
  const n = MIN_OBS + 1;
  const holey = closes(n, () => 100).filter((_, i) => i !== 7);
  const a = analyseWindow({
    days: sinkingDays(n),
    closes: holey,
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(a.ok && a.bot);
  assert.equal(a.benchmark, undefined);
  assert.match(a.benchmarkReason ?? "", /no closing price for 1 of the window's 31 day/);
});

test("extra closes outside the window do not stretch the benchmark", () => {
  const n = MIN_OBS + 1;
  const a = analyseWindow({
    days: sinkingDays(n),
    closes: closes(n + 40, () => 100), // 40 days the bot has no data for
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(a.ok && a.benchmark && a.bot);
  assert.equal(a.benchmark.n, a.bot.n);
});

test("review (22) finding 2: analyseWindow applies a known origin to BOTH curves, and says when it has none", () => {
  const n = MIN_OBS + 1;
  const withOrigin = analyseWindow({
    days: sinkingDays(n),
    closes: closes(n, (i) => 100 - i),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
    originEquityQuote: 0,
  });
  assert.ok(withOrigin.ok && withOrigin.bot && withOrigin.benchmark);
  assert.equal(withOrigin.originKnown, true);
  assert.equal(withOrigin.bot.n, withOrigin.benchmark.n, "both curves gained the same origin observation");
  assert.equal(withOrigin.bot.n, n);
  const without = analyseWindow({
    days: sinkingDays(n),
    closes: closes(n, (i) => 100 - i),
    entryPrice: 100,
    totalQuoteCapital: 1000,
    feePctPerSide: 0.001,
  });
  assert.ok(without.ok && without.bot && without.benchmark);
  assert.equal(without.originKnown, false);
  assert.equal(without.bot.n, n - 1);
  assert.equal(without.benchmark.n, n - 1, "no entry origin either: the span stays equal");
  assert.match(
    readFileSync("src/validate.ts", "utf8"),
    /window starts mid-run: its first day is the baseline/,
  );
});
