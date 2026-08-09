import { test } from "node:test";
import assert from "node:assert/strict";

import {
  advisoriesForAsset,
  classify,
  extractAssets,
  fetchAdvisories,
  formatAdvisories,
  incumbentWarning,
  parseAdvisories,
  ADVISORY_SOURCES,
} from "./advisories.js";

/** Real base assets, as exchangeInfo would supply them. */
const KNOWN = new Set([
  "ACX",
  "HFT",
  "PIVX",
  "PYR",
  "VANRY",
  "VIC",
  "AEUR",
  "LINK",
  "BTC",
  "EUR",
  "HOT",
  "THE",
]);

/** Titles copied verbatim from the live feed on 2026-08-09. */
const REAL = {
  delistMany: "Binance Will Delist ACX, HFT, PIVX, PYR, VANRY, VIC on 2026-08-17",
  removalNoAssets: "Notice of Removal of Spot Trading Pairs - 2026-08-07",
  aeur: "Notice Regarding the Removal of AEUR and Conversion of AEUR to EUR",
};

function payload(articles: { id: number; code: string; title: string; releaseDate: number }[]): unknown {
  return { data: { catalogs: [{ catalogName: "Delisting", articles }] } };
}

test("assets come from the exchange's own list, never from what looks like a ticker", () => {
  assert.deepEqual(extractAssets(REAL.delistMany, KNOWN), ["ACX", "HFT", "PIVX", "PYR", "VANRY", "VIC"]);
  // "Binance" and "Will" are uppercase-initial tokens; only exchange-listed
  // assets survive, which is what makes the extraction deterministic.
  assert.ok(!extractAssets(REAL.delistMany, KNOWN).includes("BINANCE"));

  // A title naming no asset must yield none. Guessing here would attach a
  // delisting notice to an innocent coin.
  assert.deepEqual(extractAssets(REAL.removalNoAssets, KNOWN), []);

  // Repeated mentions collapse; EUR is a real asset here and is kept.
  assert.deepEqual(extractAssets(REAL.aeur, KNOWN), ["AEUR", "EUR"]);

  // An unlisted ticker in a title is not our concern.
  assert.deepEqual(extractAssets("Binance Will Delist FOOBAR", KNOWN), []);

  // Regression, from the live feed on 2026-08-09: THE is Thena, a listed
  // token, and an English-word stoplist silently dropped it from a real
  // delisting notice. A missed delisting costs money; a spurious one costs
  // attention. Over-report.
  assert.deepEqual(extractAssets("Binance Margin And Loan Will Delist HOT, THE on 2026-07-03", KNOWN), [
    "HOT",
    "THE",
  ]);

  // Title-case prose cannot match: the token regex needs an ALL-CAPS run.
  assert.deepEqual(extractAssets("Notice Regarding the Removal of Trading Pairs", KNOWN), []);
});

test("classification is coarse and only affects wording", () => {
  assert.equal(classify(REAL.delistMany), "delisting");
  assert.equal(classify(REAL.removalNoAssets), "removal");
  assert.equal(classify("Binance Adds New Trading Pairs"), "other");
});

test("feed JSON parses, and shape drift is skipped rather than thrown", () => {
  const good = parseAdvisories(
    payload([
      { id: 281375, code: "abc", title: REAL.delistMany, releaseDate: 1785727810683 },
      { id: 281584, code: "def", title: REAL.removalNoAssets, releaseDate: 1785835800000 },
    ]),
    KNOWN,
  );
  assert.equal(good.length, 2);
  assert.equal(good[0]!.url, "https://www.binance.com/en/support/announcement/abc");
  assert.deepEqual(good[0]!.assets, ["ACX", "HFT", "PIVX", "PYR", "VANRY", "VIC"]);
  assert.deepEqual(good[1]!.assets, []);

  // An undocumented feed can change shape at any time; that must never throw
  // inside a process holding live orders.
  for (const junk of [null, {}, { data: {} }, { data: { catalogs: "nope" } }, 42, "text"]) {
    assert.deepEqual(parseAdvisories(junk, KNOWN), [], `${JSON.stringify(junk)} must be tolerated`);
  }
  const partial = parseAdvisories(
    payload([{ id: 1, code: "x", title: REAL.aeur, releaseDate: 5 }] as never),
    KNOWN,
  );
  assert.equal(partial.length, 1, "a good row survives beside bad ones");
});

test("the incumbent warning is silent unless the traded pair is actually named", () => {
  const advisories = parseAdvisories(
    payload([{ id: 1, code: "abc", title: REAL.delistMany, releaseDate: 1785727810683 }]),
    KNOWN,
  );

  // Silence is the normal case. A feature that shouts every run is one the
  // operator stops reading.
  assert.equal(incumbentWarning(advisories, "LINK", "LINKUSDT"), null);

  const warn = incumbentWarning(advisories, "HFT", "HFTUSDT");
  assert.ok(warn !== null);
  assert.match(warn, /HFTUSDT is named in 1 exchange announcement/);
  assert.match(warn, /information, not a decision/, "it must not read as an instruction");
  assert.match(warn, /nothing has been changed and no order was affected/);
  assert.match(warn, /https:\/\/www\.binance\.com\/en\/support\/announcement\/abc/, "source is linked");
});

test("advisories for an asset come back newest first", () => {
  const advisories = parseAdvisories(
    payload([
      { id: 1, code: "old", title: "Binance Will Delist LINK", releaseDate: 1000 },
      { id: 2, code: "new", title: "Notice Regarding the Removal of LINK", releaseDate: 9000 },
    ]),
    KNOWN,
  );
  const hits = advisoriesForAsset(advisories, "LINK");
  assert.deepEqual(
    hits.map((h) => h.id),
    [2, 1],
  );
});

test("an unreachable feed reports itself and never pretends there is no news", () => {
  const text = formatAdvisories([], true);
  assert.match(text, /could not reach/);
  assert.match(text, /never blocks a scan, a rotation, or an order/);
  // Nothing to say is different from being unable to look.
  assert.equal(formatAdvisories([], false), "");
});

test("unattributed notices are counted, not guessed at", () => {
  const advisories = parseAdvisories(
    payload([
      { id: 1, code: "a", title: REAL.delistMany, releaseDate: 2 },
      { id: 2, code: "b", title: REAL.removalNoAssets, releaseDate: 1 },
      { id: 3, code: "c", title: "Notice of Removal of Margin Trading Pairs - 2026-07-30", releaseDate: 0 },
    ]),
    KNOWN,
  );
  const text = formatAdvisories(advisories, false);
  assert.match(text, /\[ACX, HFT, PIVX, PYR, VANRY, VIC\]/);
  assert.match(text, /2 further notice\(s\) name no asset we could match/);
  assert.match(text, /not guessed at/);
});

test("every fetch failure degrades to silence, and sources are tried in order", async () => {
  const tried: string[] = [];

  // Total failure: the process holding live orders must not see an exception.
  const dead = await fetchAdvisories(KNOWN, {
    get: (url) => {
      tried.push(url);
      return Promise.reject(new Error("ECONNRESET"));
    },
  });
  assert.deepEqual(dead.advisories, []);
  assert.equal(dead.unreachable, true);
  assert.equal(tried.length, ADVISORY_SOURCES.length, "every source is attempted before giving up");

  // Measured on 2026-08-09: the composite path started returning HTTP 400 to
  // the same request that had just worked. The fallback is why that is a
  // non-event.
  const failover = await fetchAdvisories(KNOWN, {
    sources: ["https://first.invalid", "https://second.invalid"],
    get: (url) =>
      url.startsWith("https://first.invalid")
        ? Promise.reject(new Error("HTTP 400"))
        : Promise.resolve(payload([{ id: 7, code: "z", title: REAL.delistMany, releaseDate: 1 }])),
  });
  assert.equal(failover.unreachable, false);
  assert.equal(failover.advisories.length, 1);

  // A source that answers with junk is treated as a failure, not as "no news".
  const junk = await fetchAdvisories(KNOWN, {
    sources: ["https://only.invalid"],
    get: () => Promise.resolve({ unexpected: true }),
  });
  assert.equal(junk.unreachable, true);
});
