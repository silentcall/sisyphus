import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseMatrix,
  variantConfig,
  createInstances,
  fanOut,
  labReport,
  parseLabArgs,
  shadowDbPath,
  startInstance,
  finalHalt,
  type LabInstance,
} from "./lab.js";
import type { BinanceRest } from "./binanceRest.js";
import { parseSymbolFilters } from "./exchangeFilters.js";
import { ConfigError } from "./config.js";
import type { GateLike } from "./engine.js";
import { GridStore } from "./state.js";

const BASE_RAW = {
  useTestnet: true,
  shadowMode: false,
  symbol: "BTCUSDT",
  lowerBound: 50_000,
  upperBound: 60_000,
  numGrids: 10,
  quotePerOrder: 10,
  totalQuoteCapital: 120,
  feePctPerSide: 0.001,
  telegramEnabled: false,
};

const FILTERS = parseSymbolFilters({
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  filters: [
    {
      filterType: "PRICE_FILTER",
      minPrice: "0.01000000",
      maxPrice: "1000000.00000000",
      tickSize: "0.01000000",
    },
    { filterType: "LOT_SIZE", minQty: "0.00001000", maxQty: "9000.00000000", stepSize: "0.00001000" },
    { filterType: "NOTIONAL", minNotional: "5.00000000" },
  ],
});

test("parseMatrix: labels are validated, unique, and shaped for DB filenames", () => {
  const ok = parseMatrix(
    JSON.stringify([
      { label: "base", overrides: {} },
      { label: "tight-6", overrides: { numGrids: 6 } },
    ]),
  );
  assert.deepEqual(
    ok.map((v) => v.label),
    ["base", "tight-6"],
  );
  assert.equal(shadowDbPath("tight-6", true), "gridbot.shadow.tight-6.db");
  assert.equal(shadowDbPath("tight-6", false), "gridbot.shadow.tight-6.live.db");

  assert.throws(() => parseMatrix("[]"), /non-empty/);
  assert.throws(() => parseMatrix(JSON.stringify([{ label: "Bad Label", overrides: {} }])), /kebab-case/);
  assert.throws(
    () =>
      parseMatrix(
        JSON.stringify([
          { label: "a", overrides: {} },
          { label: "a", overrides: {} },
        ]),
      ),
    /duplicate/,
  );
  assert.throws(() => parseMatrix(JSON.stringify([{ label: "a", overrides: [] }])), /object/);
});

test("variantConfig: applies overrides, forces shadow, and pins symbol/testnet/autopilot", () => {
  const c = variantConfig(BASE_RAW, {
    label: "tight",
    overrides: { lowerBound: 54_000, upperBound: 56_000, numGrids: 4 },
  });
  assert.equal(c.shadowMode, true, "the lab NEVER places real orders");
  assert.equal(c.autopilotEnabled, false, "Stage B never runs inside a variant");
  assert.equal(c.numGrids, 4);
  assert.throws(
    () => variantConfig(BASE_RAW, { label: "x", overrides: { symbol: "ETHUSDT" } }),
    /ONE market stream/,
  );
  assert.throws(
    () => variantConfig(BASE_RAW, { label: "x", overrides: { useTestnet: false } }),
    /fixed by the base/,
  );
  assert.throws(
    () => variantConfig(BASE_RAW, { label: "x", overrides: { numGrids: 0 } }),
    ConfigError,
    "variant configs pass the bot's own validation",
  );
});

test("live-data effective config uses mainnet and a suffixed DB without mutating the base config file", () => {
  const configBefore = readFileSync("gridbot.config.example.json", "utf8");
  const baseRaw = JSON.parse(configBefore) as Record<string, unknown>;
  assert.equal(baseRaw["useTestnet"], true, "fixture config starts on testnet");

  const effectiveRaw = {
    ...baseRaw,
    // the example ships placeholder bounds of 0
    lowerBound: BASE_RAW.lowerBound,
    upperBound: BASE_RAW.upperBound,
    useTestnet: false,
  };
  const config = variantConfig(effectiveRaw, { label: "live", overrides: {} });

  assert.equal(config.useTestnet, false);
  assert.equal(shadowDbPath("live", config.useTestnet), "gridbot.shadow.live.live.db");
  assert.equal(baseRaw["useTestnet"], true, "the parsed base object was not mutated");
  assert.equal(
    readFileSync("gridbot.config.example.json", "utf8"),
    configBefore,
    "the config file on disk was not mutated",
  );
});

test("normal lab config keeps testnet and the legacy unsuffixed DB path", () => {
  const config = variantConfig(BASE_RAW, { label: "normal", overrides: {} });
  assert.equal(config.useTestnet, BASE_RAW.useTestnet);
  assert.equal(shadowDbPath("normal", config.useTestnet), "gridbot.shadow.normal.db");
});

// ---------------------------------------------------------------------------
// Integration: two variants, one tick stream, isolated DBs
// ---------------------------------------------------------------------------

function greenGate(): GateLike {
  return { onCandleClose() {}, onBookTicker() {}, evaluate: () => ({ green: true, reasons: [] }) };
}

function createLabConfigDb(path: string, label: string, useTestnet: unknown, includeUseTestnet = true): void {
  const store = new GridStore(path);
  store.setMeta(
    "labConfig",
    JSON.stringify({
      label,
      overrides: {},
      symbol: "BTCUSDT",
      lowerBound: 50_000,
      upperBound: 60_000,
      numGrids: 10,
      totalQuoteCapital: 120,
      ...(includeUseTestnet ? { useTestnet } : {}),
    }),
  );
  store.close();
}

test("createInstances rejects a DB recorded for another environment but accepts a DB without labConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-guard-"));
  const mismatchPath = join(dir, "mismatch.db");
  createLabConfigDb(mismatchPath, "mismatch", false);

  assert.throws(
    () =>
      createInstances({
        variants: [{ label: "mismatch", overrides: {} }],
        baseRaw: BASE_RAW,
        filters: FILTERS,
        seedCandles: [],
        onEvent: () => {},
        gateFactory: greenGate,
        dbPathFor: () => mismatchPath,
      }),
    /variant "mismatch": existing DB was recorded under useTestnet=false, this run resolves to useTestnet=true — pick a different label or remove the DB file/,
  );

  const emptyPath = join(dir, "empty.db");
  new GridStore(emptyPath).close();
  const instances = createInstances({
    variants: [{ label: "empty", overrides: {} }],
    baseRaw: BASE_RAW,
    filters: FILTERS,
    seedCandles: [],
    onEvent: () => {},
    gateFactory: greenGate,
    dbPathFor: (_label, useTestnet) => {
      assert.equal(useTestnet, true);
      return emptyPath;
    },
  });
  assert.equal(instances[0]!.store.getMeta("labConfig") !== undefined, true);
  instances[0]!.store.close();
});

test("labReport partitions REST clients and kline cache by useTestnet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-report-"));
  createLabConfigDb(join(dir, "gridbot.shadow.testnet.db"), "testnet", true);
  createLabConfigDb(join(dir, "gridbot.shadow.mainnet.live.db"), "mainnet", false);

  const environments: boolean[] = [];
  const clients = new Map<boolean, BinanceRest>();
  const fetches: { client: BinanceRest; symbol: string; start: number; end: number }[] = [];
  const nowMs = Date.UTC(2026, 6, 22, 12);
  await labReport({
    directory: dir,
    nowMs,
    log: () => {},
    restFactory: (useTestnet) => {
      environments.push(useTestnet);
      const client = { publicGet: async () => [] } as unknown as BinanceRest;
      clients.set(useTestnet, client);
      return client;
    },
    fetchKlines: async (client, symbol, start, end) => {
      fetches.push({ client, symbol, start, end });
      return [{ openTime: start, high: 55_000, low: 55_000, close: 55_000 }];
    },
  });

  assert.deepEqual(new Set(environments), new Set([true, false]));
  assert.equal(environments.length, 2, "one REST client is created per environment");
  assert.equal(fetches.length, 2, "identical symbol/time windows do not collide across environments");
  assert.equal(fetches[0]!.symbol, fetches[1]!.symbol);
  assert.equal(fetches[0]!.start, fetches[1]!.start);
  assert.equal(fetches[0]!.end, fetches[1]!.end);
  assert.notEqual(fetches[0]!.client, fetches[1]!.client);
  assert.ok(fetches.some((f) => f.client === clients.get(true)));
  assert.ok(fetches.some((f) => f.client === clients.get(false)));
});

test("labReport skips labConfig with missing or non-boolean useTestnet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-report-invalid-"));
  createLabConfigDb(join(dir, "gridbot.shadow.missing.db"), "missing", undefined, false);
  createLabConfigDb(join(dir, "gridbot.shadow.invalid.live.db"), "invalid", "false");
  const messages: string[] = [];
  let clientsCreated = 0;

  await assert.doesNotReject(() =>
    labReport({
      directory: dir,
      log: (message) => messages.push(message),
      restFactory: () => {
        clientsCreated += 1;
        return { publicGet: async () => [] } as unknown as BinanceRest;
      },
    }),
  );

  assert.equal(clientsCreated, 0, "invalid metadata never defaults to a mainnet client");
  assert.ok(
    messages.some(
      (m) => m === "gridbot.shadow.missing.db: labConfig.useTestnet is missing or non-boolean — skipped",
    ),
  );
  assert.ok(
    messages.some(
      (m) => m === "gridbot.shadow.invalid.live.db: labConfig.useTestnet is missing or non-boolean — skipped",
    ),
  );
});

test("CLI parsing recognizes --live-data and preserves the matrix path for runLab", () => {
  assert.deepEqual(parseLabArgs(["--matrix", "one.json", "--live-data"]), {
    report: false,
    matrixPath: "one.json",
    liveData: true,
  });
  assert.deepEqual(parseLabArgs([]), {
    report: false,
    matrixPath: "lab.config.json",
    liveData: false,
  });
});

async function tick(instances: readonly LabInstance[], bid: number, ask: number): Promise<void> {
  // Same order as the real fanOut, but awaited so the test sees settled state.
  for (const i of instances) {
    i.gateway.onBookTicker(bid, ask);
    await i.engine.onBookTicker(bid, ask);
  }
}

test("lab integration: variants trade the same ticks into separate DBs; tighter grid cycles first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-"));
  const events: string[] = [];
  const instances = createInstances({
    variants: [
      { label: "tight", overrides: { lowerBound: 54_000, upperBound: 56_000, numGrids: 4 } }, // 500-step
      { label: "wide", overrides: { lowerBound: 30_000, upperBound: 80_000, numGrids: 5 } }, // 10000-step
    ],
    baseRaw: BASE_RAW,
    filters: FILTERS,
    seedCandles: [],
    onEvent: (label, kind, m) => events.push(`${label}|${kind}: ${m}`),
    gateFactory: greenGate,
    dbPathFor: (label) => join(dir, `${label}.db`),
  });
  const [tight, wide] = instances as [LabInstance, LabInstance];

  for (const i of instances) await i.engine.start(55_499, 55_501);
  assert.ok(tight.store.openOrders().length > 0, "tight grid arms buys below price");
  assert.ok(wide.store.openOrders().length > 0, "wide grid arms buys below price");

  // Price dips through 55000: tight's L2 buy fills; wide's nearest buy (50000) doesn't.
  // The paired SELL processes against the pre-dip book (report enqueues before the
  // book update — same ordering as the real shadow path), so it reprices to L4 56000.
  await tick(instances, 54_988, 54_990);
  // Price recovers through the paired sell.
  await tick(instances, 56_100, 56_102);

  const tightCycles = tight.store.realizedSince(0);
  const wideCycles = wide.store.realizedSince(0);
  assert.equal(tightCycles.cycles, 1, "tight variant completed a full buy->sell cycle");
  assert.equal(wideCycles.cycles, 0, "wide variant saw the same ticks and caught nothing");
  assert.ok(tightCycles.pnlQuote > 0);

  // Isolation: each store only knows its own generation-1 orders.
  assert.ok(tight.store.filledOrders().length >= 2);
  assert.equal(wide.store.filledOrders().length, 0);

  for (const i of instances) i.store.close();
});

test("lab fanOut: a halt ends the variant for good, across a restart; a detached one hears no ticks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-lab-"));
  const open = (): LabInstance[] =>
    createInstances({
      variants: [
        { label: "a", overrides: {} },
        { label: "b", overrides: {} },
      ],
      baseRaw: BASE_RAW,
      filters: FILTERS,
      seedCandles: [],
      onEvent: () => {},
      gateFactory: greenGate,
      dbPathFor: (label) => join(dir, `${label}.db`),
    });
  let instances = open();
  for (const i of instances) await startInstance(i, 55_499, 55_501);
  const [a, b] = instances as [LabInstance, LabInstance];
  await a.engine.haltNow("unrealized loss");
  b.detached = true;
  fanOut(instances).onBookTicker(54_000, 54_001);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(b.store.filledOrders().length, 0, "a detached variant must not fill");
  for (const i of instances) i.store.close();

  instances = open();
  for (const i of instances) await startInstance(i, 55_499, 55_501);
  assert.match(finalHalt(instances[0]!.store) ?? "", /unrealized loss/);
  assert.equal(instances[0]!.gateway.openCount, 0, "a halted variant must not re-arm on restart");
  assert.ok(instances[1]!.gateway.openCount > 0);
  for (const i of instances) i.store.close();
});
