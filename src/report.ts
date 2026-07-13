// Offline performance report: `npm run report` reads the SQLite DB and prints
// the numbers the Section 9 promotion gates are judged on — cycles/day, net
// PnL, hold times, inventory, order outcomes. Never talks to the exchange,
// never touches the engine; safe to run while the bot trades.

import { pathToFileURL } from "node:url";

import { loadConfigFile } from "./config.js";
import { GridStore, type CycleRow, type OrderRow } from "./state.js";

// ---------------------------------------------------------------------------
// Pure aggregation helpers (exported for tests)
// ---------------------------------------------------------------------------

export interface CycleTotals {
  cycles: number;
  grossQuote: number;
  feeQuote: number;
  netQuote: number;
}

export function cycleTotals(cycles: readonly CycleRow[]): CycleTotals {
  let gross = 0;
  let fees = 0;
  for (const c of cycles) {
    gross += c.pnlQuote + c.feeQuote;
    fees += c.feeQuote;
  }
  return { cycles: cycles.length, grossQuote: gross, feeQuote: fees, netQuote: gross - fees };
}

export function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Cycles grouped by UTC day, oldest day first. */
export function cyclesByDay(cycles: readonly CycleRow[]): { day: string; totals: CycleTotals }[] {
  const byDay = new Map<string, CycleRow[]>();
  for (const c of cycles) {
    const day = utcDay(c.closedAt);
    const bucket = byDay.get(day);
    if (bucket) bucket.push(c);
    else byDay.set(day, [c]);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, rows]) => ({ day, totals: cycleTotals(rows) }));
}

/** Cycles grouped by generation+level ("g2 L6"), most cycles first. */
export function cyclesByLevel(cycles: readonly CycleRow[]): { key: string; totals: CycleTotals }[] {
  const byLevel = new Map<string, CycleRow[]>();
  for (const c of cycles) {
    const key = `g${c.generation} L${c.level}`;
    const bucket = byLevel.get(key);
    if (bucket) bucket.push(c);
    else byLevel.set(key, [c]);
  }
  return [...byLevel.entries()]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([key, rows]) => ({ key, totals: cycleTotals(rows) }));
}

/**
 * Hold time per cycle: paired BUY's fill time (its final update) -> cycle close.
 * Cycles whose buy row is missing (adopted "unknown") are skipped.
 */
export function holdMinutes(
  cycles: readonly CycleRow[],
  getOrder: (clientOrderId: string) => OrderRow | undefined,
): number[] {
  const out: number[] = [];
  for (const c of cycles) {
    const buy = getOrder(c.buyClientOrderId);
    if (!buy || buy.updatedAt <= 0 || c.closedAt < buy.updatedAt) continue;
    out.push((c.closedAt - buy.updatedAt) / 60_000);
  }
  return out;
}

/** Base bought and not yet sold back, with its cost basis, from open SELL rows. */
export function openInventory(
  openOrders: readonly OrderRow[],
  getOrder: (clientOrderId: string) => OrderRow | undefined,
): { base: number; costQuote: number; sells: number } {
  let base = 0;
  let costQuote = 0;
  let sells = 0;
  for (const row of openOrders) {
    if (row.side !== "SELL") continue;
    const remaining = Number(row.origQty) - Number(row.executedQty);
    if (!(remaining > 0)) continue;
    sells++;
    base += remaining;
    const buy = row.pairClientOrderId ? getOrder(row.pairClientOrderId) : undefined;
    costQuote +=
      buy && Number(buy.executedQty) > 0
        ? ((Number(buy.cummulativeQuoteQty) + buy.feeQuote) / Number(buy.executedQty)) * remaining
        : Number(row.price) * remaining;
  }
  return { base, costQuote, sells };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const q = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(4)}`;

export function formatReport(input: {
  mode: string;
  symbol: string;
  dbPath: string;
  nowMs: number;
  firstActivityMs: number | null;
  cycles: readonly CycleRow[];
  holds: readonly number[];
  inventory: { base: number; costQuote: number; sells: number };
  orderCounts: readonly { symbol: string; side: string; status: string; n: number }[];
  totalQuoteCapital: number;
  feesRecordedZero: boolean;
  bankedQuote?: number;
}): string {
  const lines: string[] = [];
  const all = cycleTotals(input.cycles);
  const days =
    input.firstActivityMs !== null ? Math.max((input.nowMs - input.firstActivityMs) / 86_400_000, 1 / 24) : null;

  lines.push(`GridBot report — ${input.mode} ${input.symbol} (${input.dbPath})`);
  if (days !== null) lines.push(`period: ${new Date(input.firstActivityMs!).toISOString()} -> now (${days.toFixed(1)} days)`);
  lines.push("");

  lines.push(`Realized cycles (net of recorded fees)`);
  lines.push(`  all-time: ${all.cycles} cycle(s), net ${q(all.netQuote)} (gross ${q(all.grossQuote)}, fees ${all.feeQuote.toFixed(4)})`);
  if ((input.bankedQuote ?? 0) > 0) {
    lines.push(`  banked: ${q(input.bankedQuote!)} (Section 11.8 ledger — move it off the exchange)`);
  }
  for (const { day, totals } of cyclesByDay(input.cycles))
    lines.push(`  ${day}: ${totals.cycles} cycle(s), net ${q(totals.netQuote)}`);
  for (const { key, totals } of cyclesByLevel(input.cycles))
    lines.push(`  ${key}: ${totals.cycles} cycle(s), net ${q(totals.netQuote)}`);
  if (input.holds.length > 0) {
    const sorted = [...input.holds].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    lines.push(`  hold time (buy fill -> cycle close): median ${median.toFixed(0)} min over ${sorted.length} cycle(s)`);
  }
  lines.push("");

  lines.push(`Open inventory (from resting sell orders)`);
  lines.push(
    input.inventory.sells === 0
      ? `  none — no base held awaiting a paired sell`
      : `  ${input.inventory.base.toFixed(8)} base across ${input.inventory.sells} resting sell(s), cost basis ${input.inventory.costQuote.toFixed(4)} quote`,
  );
  lines.push("");

  lines.push(`Orders by symbol`);
  const bySymbol = new Map<string, string[]>();
  for (const c of input.orderCounts) {
    const bucket = bySymbol.get(c.symbol) ?? [];
    bucket.push(`${c.side} ${c.status} ×${c.n}`);
    bySymbol.set(c.symbol, bucket);
  }
  for (const [sym, parts] of bySymbol) lines.push(`  ${sym}: ${parts.join(", ")}`);
  lines.push("");

  if (days !== null && all.cycles > 0) {
    const perDay = all.netQuote / days;
    const pctMonth = ((perDay * 30) / input.totalQuoteCapital) * 100;
    lines.push(`Run rate (informational, small sample)`);
    lines.push(
      `  ${q(perDay)} quote/day -> ~${q(perDay * 30)}/month = ${pctMonth.toFixed(2)}%/month on ${input.totalQuoteCapital} capital`,
    );
  }
  if (input.feesRecordedZero) {
    lines.push(`  NOTE: recorded fees are zero (testnet charges no commission) — live fees would`);
    lines.push(`  cost ~0.2% of notional per cycle, so subtract ~0.02 quote per 10-quote cycle.`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function main(): void {
  const config = loadConfigFile();
  const dbPath = config.shadowMode ? "gridbot.shadow.db" : "gridbot.db";
  const store = new GridStore(dbPath);
  try {
    const cycles = store.allCycles();
    const counts = store.orderCounts();
    const open = store.openOrders();
    const getOrder = (id: string): OrderRow | undefined => store.getOrder(id);
    const firstEventTs = store.recentEvents(1_000_000).at(-1)?.ts ?? null;
    console.log(
      formatReport({
        mode: config.shadowMode ? "SHADOW" : config.useTestnet ? "TESTNET" : "LIVE",
        symbol: config.symbol,
        dbPath,
        nowMs: Date.now(),
        firstActivityMs: firstEventTs,
        cycles,
        holds: holdMinutes(cycles, getOrder),
        inventory: openInventory(open, getOrder),
        orderCounts: counts,
        totalQuoteCapital: config.totalQuoteCapital,
        feesRecordedZero: cycles.length > 0 && cycles.every((c) => c.feeQuote === 0),
        bankedQuote: store.bankedTotal(),
      }),
    );
  } finally {
    store.close();
  }
}

const runDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (runDirectly) main();
