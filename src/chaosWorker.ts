// Chaos-test worker (BUILD_SPEC.md Section 8): runs a simulated trading session
// with the SAME write-ahead ordering as the real engine, against a fake exchange
// persisted to disk. The parent test SIGKILLs this process at a random moment,
// then reconciles what's left. Not part of the production bot.
//
// usage: node dist/chaosWorker.js <dbPath> <exchangePath> <seed> <iterations>

import { writeFileSync, renameSync, readFileSync, existsSync } from "node:fs";

import { GridStore } from "./state.js";
import { buildClientOrderId, makeOrderIdSuffix } from "./grid.js";
import type { ExchangeOrder } from "./reconcile.js";

const MAX_LEVEL = 10;

/** Deterministic LCG so failures are reproducible from the seed. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Fake exchange whose entire state persists to a JSON file after EVERY mutation
 * (write-temp + atomic rename, so a kill can never leave a torn file). This is
 * the independent "truth" that survives the process kill.
 */
class SimExchange {
  #path: string;
  #orders: Record<string, ExchangeOrder> = {};
  #nextId = 1;

  constructor(path: string) {
    this.#path = path;
    if (existsSync(path)) {
      const data = JSON.parse(readFileSync(path, "utf8")) as {
        orders: Record<string, ExchangeOrder>;
        nextId: number;
      };
      this.#orders = data.orders;
      this.#nextId = data.nextId;
    }
  }

  #persist(): void {
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ orders: this.#orders, nextId: this.#nextId }));
    renameSync(tmp, this.#path);
  }

  place(clientOrderId: string, side: "BUY" | "SELL", price: string, qty: string): ExchangeOrder {
    const order: ExchangeOrder = {
      clientOrderId,
      orderId: this.#nextId++,
      symbol: "BTCUSDT",
      side,
      price,
      origQty: qty,
      executedQty: "0.00000",
      cummulativeQuoteQty: "0",
      status: "NEW",
    };
    this.#orders[clientOrderId] = order;
    this.#persist();
    return order;
  }

  open(): ExchangeOrder[] {
    return Object.values(this.#orders).filter((o) => o.status === "NEW" || o.status === "PARTIALLY_FILLED");
  }

  fill(clientOrderId: string, fraction: number): ExchangeOrder {
    const o = this.#orders[clientOrderId];
    if (!o) throw new Error(`no such order ${clientOrderId}`);
    const orig = Number(o.origQty);
    const target = fraction >= 1 ? orig : Math.max(Number(o.executedQty), orig * fraction);
    o.executedQty = target.toFixed(5);
    o.cummulativeQuoteQty = (target * Number(o.price)).toFixed(2);
    o.status = fraction >= 1 ? "FILLED" : "PARTIALLY_FILLED";
    this.#persist();
    return o;
  }

  cancel(clientOrderId: string): ExchangeOrder {
    const o = this.#orders[clientOrderId];
    if (!o) throw new Error(`no such order ${clientOrderId}`);
    o.status = "CANCELED";
    this.#persist();
    return o;
  }
}

function priceForLevel(level: number): string {
  return (50000 + level * 1000).toFixed(2);
}

async function main(): Promise<void> {
  const [dbPath, exchangePath, seedArg, iterArg] = process.argv.slice(2);
  if (!dbPath || !exchangePath)
    throw new Error("usage: chaosWorker <dbPath> <exchangePath> <seed> <iterations>");
  const rnd = lcg(Number(seedArg ?? 1));
  const iterations = Number(iterArg ?? 300);

  const store = new GridStore(dbPath);
  store.assertLedgerEnvironment("testnet");
  const exch = new SimExchange(exchangePath);

  // Same ordering as the real engine: write-ahead row -> REST call -> ack -> reports.
  const placeOrder = async (side: "BUY" | "SELL", level: number, pairId: string | null): Promise<string> => {
    const clientOrderId = buildClientOrderId(1, side, level, makeOrderIdSuffix());
    store.recordPendingNew({
      clientOrderId,
      symbol: "BTCUSDT",
      side,
      generation: 1,
      level,
      price: priceForLevel(level),
      origQty: "0.00016",
      pairClientOrderId: pairId,
    });
    await sleep(rnd() * 3); // crash window: PENDING_NEW, nothing on exchange
    const placed = exch.place(clientOrderId, side, priceForLevel(level), "0.00016");
    await sleep(rnd() * 3); // crash window: on exchange, not acked locally
    store.ackOrder(clientOrderId, placed.orderId);
    return clientOrderId;
  };

  for (let i = 0; i < iterations; i++) {
    const roll = rnd();
    const openOnExchange = exch.open();

    if (roll < 0.45 || openOnExchange.length === 0) {
      // Standalone placements are BUYs only. The engine never places a SELL
      // without a source BUY (Section 2: never sell base the bot didn't buy),
      // and reconcile is built on that: a SELL cancelled out-of-band with base
      // remaining is restored as an obligation on its source BUY, and one with
      // NO source identity is refused — correctly. Simulating unpaired SELLs
      // here produced exactly that refusal at a random kill point (~1 run in
      // 4) and read as a reconcile fault when it was a harness impossibility.
      const level = Math.floor(rnd() * MAX_LEVEL);
      rnd(); // keep the LCG sequence identical to the seeds' recorded behaviour
      await placeOrder("BUY", level, null);
    } else {
      const target = openOnExchange[Math.floor(rnd() * openOnExchange.length)]!;
      if (roll < 0.7) {
        // Full fill; on a BUY, chain the paired SELL like replace-on-fill does.
        const filled = exch.fill(target.clientOrderId, 1);
        await sleep(rnd() * 3); // crash window: filled on exchange, report not applied
        const fee = Number(filled.cummulativeQuoteQty) * 0.00075;
        store.applyTrade({
          symbol: filled.symbol,
          tradeId: filled.orderId,
          clientOrderId: filled.clientOrderId,
          feeAsset: "USDT",
          feeRaw: fee,
          feeQuote: fee,
          feeBase: 0,
        });
        const local = store.getOrder(filled.clientOrderId);
        if (local && local.side === "BUY" && local.level < MAX_LEVEL) {
          store.applyOrderStateWithPendingPair(
            {
              clientOrderId: filled.clientOrderId,
              status: "FILLED",
              executedQty: filled.executedQty,
              cummulativeQuoteQty: filled.cummulativeQuoteQty,
            },
            {
              originClientOrderId: filled.clientOrderId,
              symbol: local.symbol,
              side: "SELL",
              level: local.level + 1,
              generation: local.generation,
              qty: filled.executedQty,
              costBasisQuote: Number(filled.cummulativeQuoteQty) + fee,
              createdAt: Date.now(),
            },
          );
          await sleep(rnd() * 3);
          const sellId = await placeOrder("SELL", local.level + 1, filled.clientOrderId);
          store.setPair(filled.clientOrderId, sellId);
          const pending = store
            .pendingPairs(local.symbol)
            .find((p) => p.originClientOrderId === filled.clientOrderId);
          if (pending) store.removePendingPair(pending.id);
        } else if (local && local.side === "SELL") {
          store.applyOrderState({
            clientOrderId: filled.clientOrderId,
            status: "FILLED",
            executedQty: filled.executedQty,
            cummulativeQuoteQty: filled.cummulativeQuoteQty,
          });
          store.transaction(() => {
            store.recordCycle({
              symbol: local.symbol,
              environment: "testnet",
              generation: 1,
              level: local.level,
              qty: filled.executedQty,
              buyClientOrderId: local.pairClientOrderId ?? "unknown",
              sellClientOrderId: filled.clientOrderId,
              buyQuote: Number(filled.cummulativeQuoteQty) * 0.99,
              sellQuote: Number(filled.cummulativeQuoteQty),
              feeQuote: Number(filled.cummulativeQuoteQty) * 0.0015,
              pnlQuote: Number(filled.cummulativeQuoteQty) * 0.0085,
              closedAt: Date.now(),
            });
          });
        }
      } else if (roll < 0.85) {
        const part = exch.fill(target.clientOrderId, 0.5);
        await sleep(rnd() * 3);
        store.applyOrderState({
          clientOrderId: part.clientOrderId,
          status: "PARTIALLY_FILLED",
          executedQty: part.executedQty,
          cummulativeQuoteQty: part.cummulativeQuoteQty,
        });
      } else {
        const canceled = exch.cancel(target.clientOrderId);
        await sleep(rnd() * 3); // crash window: canceled on exchange, still open locally
        store.applyOrderState({
          clientOrderId: canceled.clientOrderId,
          status: "CANCELED",
          executedQty: canceled.executedQty,
          cummulativeQuoteQty: canceled.cummulativeQuoteQty,
        });
      }
    }
    await sleep(1 + rnd() * 2);
  }

  store.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
