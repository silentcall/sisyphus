// Ink dashboard (BUILD_SPEC.md Section 6). Plain language, sentence case.
// The component is a thin view over DashboardModel; all logic that matters
// (kill-switch arming, range bar, grid rows) is exported and unit-tested.
//
// Keys: `k` twice within 3 s = kill switch (cancel all, halt).
//       `q` = graceful shutdown — the engine stops and RESTING ORDERS STAY
//       on the exchange; the footer says so explicitly.

import React, { useEffect, useState } from "react";
import { Box, Text, render, useInput, useStdin, useStdout } from "ink";

import type { ModeLabel, OrderRow } from "./state.js";
import type { EventRow } from "./state.js";

// ---------------------------------------------------------------------------
// View-model helpers (pure, tested)
// ---------------------------------------------------------------------------

/** Two `k` presses within windowMs fire the kill switch. */
export class KillSwitchArmer {
  #armedAt: number | null = null;
  readonly #windowMs: number;
  readonly #nowFn: () => number;

  constructor(windowMs = 3000, nowFn: () => number = Date.now) {
    this.#windowMs = windowMs;
    this.#nowFn = nowFn;
  }

  get armed(): boolean {
    return this.#armedAt !== null && this.#nowFn() - this.#armedAt <= this.#windowMs;
  }

  press(): "armed" | "fired" {
    if (this.armed) {
      this.#armedAt = null;
      return "fired";
    }
    this.#armedAt = this.#nowFn();
    return "armed";
  }

  disarm(): void {
    this.#armedAt = null;
  }
}

/** ASCII position bar: where price sits inside [lower, upper], clamped. */
export function rangeBar(lower: number, upper: number, price: number, innerWidth = 21): string {
  const pos = upper > lower ? Math.min(Math.max((price - lower) / (upper - lower), 0), 1) : 0;
  const idx = Math.round(pos * (innerWidth - 1));
  const cells = Array.from({ length: innerWidth }, (_, i) => (i === idx ? "|" : "-"));
  return `[${cells.join("")}]`;
}

export interface LevelRowView {
  index: number;
  price: string;
  side: "BUY" | "SELL" | null;
  status: string | null;
  /** Resting size at this level, so the web ladder can draw depth. Null when
   *  the level is empty. The TUI does not render it; the width of a terminal
   *  column is better spent on price and status. */
  qty: string | null;
}

function remainingQty(order: OrderRow | undefined): string | null {
  if (order === undefined || order.origQty.trim() === "" || order.executedQty.trim() === "") return null;
  const original = Number(order.origQty);
  const executed = Number(order.executedQty);
  const remaining = original - executed;
  if (!Number.isFinite(original) || !Number.isFinite(executed) || !Number.isFinite(remaining)) return null;

  const precision = [order.origQty, order.executedQty].reduce<number | null>((highest, value) => {
    if (highest === null) return null;
    const match = /^[+-]?\d+(?:\.(\d+))?$/.exec(value.trim());
    if (match === null) return null;
    return Math.max(highest, match[1]?.length ?? 0);
  }, 0);
  const clamped = Math.max(0, remaining);
  return precision === null || precision > 100 ? String(clamped) : clamped.toFixed(precision);
}

/** Grid table rows, TOP level first, with the resting open order per level. */
export function levelRows(prices: readonly string[], openOrders: readonly OrderRow[]): LevelRowView[] {
  const rows: LevelRowView[] = [];
  for (let i = prices.length - 1; i >= 0; i--) {
    const order = openOrders.find((o) => o.level === i);
    rows.push({
      index: i,
      price: prices[i]!,
      side: order?.side ?? null,
      status: order?.status ?? null,
      qty: remainingQty(order),
    });
  }
  return rows;
}

export interface FillRowView {
  clientOrderId: string;
  ts: number;
  side: "BUY" | "SELL";
  level: number;
  qty: string;
  avgPrice: string;
  quote: string;
  partial: boolean;
}

/** Trade-history rows from orders that have any executed quantity (newest first). */
export function fillRows(orders: readonly OrderRow[]): FillRowView[] {
  return orders.map((o) => {
    const qty = Number(o.executedQty);
    const quote = Number(o.cummulativeQuoteQty);
    return {
      clientOrderId: o.clientOrderId,
      ts: o.updatedAt,
      side: o.side,
      level: o.level,
      qty: o.executedQty,
      avgPrice: qty > 0 ? (quote / qty).toFixed(2) : "…",
      quote: quote.toFixed(2),
      partial: o.status === "PARTIALLY_FILLED",
    };
  });
}

/**
 * How many trades/events rows fit without the dashboard exceeding the
 * terminal height. Taller than the terminal makes ink CLEAR the whole screen
 * on every repaint (the "blinking" failure mode) instead of updating in place.
 */
export function listBudget(terminalRows: number): { fills: number; events: number } {
  // 27 fixed lines: the 26 the dashboard always had plus the autopilot line.
  const spare = Math.max(0, terminalRows - 27);
  return {
    fills: Math.min(8, 2 + Math.ceil(spare / 2)),
    events: Math.min(10, 3 + Math.floor(spare / 2)),
  };
}

export function fmtPnl(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(4)}`;
}

export function fmtClock(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19);
}

// ---------------------------------------------------------------------------
// Dashboard model + component
// ---------------------------------------------------------------------------

export interface DashboardModel {
  mode: ModeLabel;
  symbol: string;
  bid: number;
  ask: number;
  lowerBound: number;
  upperBound: number;
  apiWeight: number | null;
  gate: { green: boolean; reasons: string[] };
  halted: boolean;
  haltReason: string | null;
  buysPaused: string | null;
  /** True while blind to fills after a user-data stream disconnect, until a
   *  reconnect+reconciliation barrier confirms nothing was missed. */
  userStreamGap: boolean;
  levels: LevelRowView[];
  perf: {
    cyclesToday: number;
    pnlToday: number;
    cyclesAll: number;
    pnlAll: number;
    unrealized: number;
    unrealizedLimit: number;
    inventoryBase: number;
    unrepresentedBase: number;
    banked: number;
  };
  fills: FillRowView[];
  events: EventRow[];
  killArmed: boolean;
  /** Stage B one-liner (next scan, last decision); null when autopilot is off. */
  autopilot: string | null;
}

export interface DashboardProps {
  model: DashboardModel;
  onKillPress: () => void;
  onQuit: () => void;
}

const MODE_COLOR: Record<DashboardModel["mode"], string> = {
  TESTNET: "yellow",
  LIVE: "red",
  SHADOW: "cyan",
  // Live market data, no orders placed — not testnet-safe prices, not real money.
  "SHADOW-LIVE": "magenta",
};

export function Dashboard({ model, onKillPress, onQuit }: DashboardProps): React.ReactElement {
  // Raw mode is unavailable when stdin is piped (headless runs) — keys off there.
  const { isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const budget = listBudget(stdout?.rows ?? 40);
  const fills = model.fills.slice(0, budget.fills);
  const events = model.events.slice(0, budget.events);
  useInput(
    (input) => {
      if (input === "k") onKillPress();
      if (input === "q") onQuit();
    },
    // ink checks `isActive === false` strictly, and isRawModeSupported is
    // stdin.isTTY, which is undefined (not false) on a non-TTY — coerce.
    { isActive: isRawModeSupported === true },
  );

  const mid = model.bid > 0 && model.ask > 0 ? (model.bid + model.ask) / 2 : 0;

  return (
    <Box flexDirection="column">
      {/* Status */}
      <Box borderStyle="round" paddingX={1} gap={2}>
        <Text backgroundColor={MODE_COLOR[model.mode]} color="black" bold>
          {` ${model.mode} `}
        </Text>
        <Text bold>{model.symbol}</Text>
        <Text>price {mid > 0 ? mid.toFixed(2) : "…"}</Text>
        <Text dimColor>
          {model.lowerBound} {rangeBar(model.lowerBound, model.upperBound, mid)} {model.upperBound}
        </Text>
        <Text dimColor>weight {model.apiWeight ?? "…"}</Text>
      </Box>

      {/* Gate / halt */}
      <Box borderStyle="round" paddingX={1} flexDirection="column">
        {model.halted ? (
          <Text color="red" bold>
            HALTED — {model.haltReason ?? "unknown reason"} (manual restart required)
          </Text>
        ) : model.gate.green ? (
          <Text color="green" bold>
            Trading — all gate checks green
          </Text>
        ) : (
          <Box flexDirection="column">
            <Text color="red" bold>
              Paused — new orders blocked
            </Text>
            {model.gate.reasons.map((r) => (
              <Text key={r} color="red">
                {"  · "}
                {r}
              </Text>
            ))}
          </Box>
        )}
        {model.buysPaused !== null && !model.halted && (
          <Text color="yellow">buys paused: {model.buysPaused}</Text>
        )}
        {model.userStreamGap && !model.halted && (
          <Text color="yellow">buys paused: user-data stream gap, reconciling on reconnect</Text>
        )}
        {model.autopilot !== null && <Text dimColor>autopilot: {model.autopilot}</Text>}
      </Box>

      <Box gap={1}>
        {/* Grid */}
        <Box borderStyle="round" paddingX={1} flexDirection="column" minWidth={34}>
          <Text bold>Grid</Text>
          {model.levels.map((l) => {
            // Marker on the highest level at or below current mid price.
            const isNearPrice =
              mid > 0 && l.index === (model.levels.find((x) => Number(x.price) <= mid)?.index ?? -1);
            return (
              <Text key={l.index}>
                <Text dimColor>{`L${String(l.index).padStart(2, " ")} `}</Text>
                {l.price.padStart(10, " ")}{" "}
                {l.side === null ? (
                  <Text dimColor>—</Text>
                ) : (
                  <>
                    <Text color={l.side === "BUY" ? "green" : "cyan"}>{l.side}</Text>
                    <Text dimColor> {l.status === "PARTIALLY_FILLED" ? "PARTIAL" : l.status}</Text>
                  </>
                )}
                {isNearPrice && <Text color="yellow"> ← price</Text>}
              </Text>
            );
          })}
        </Box>

        <Box flexDirection="column" flexGrow={1}>
          {/* Performance */}
          <Box borderStyle="round" paddingX={1} flexDirection="column">
            <Text bold>Performance</Text>
            <Text>
              today: {model.perf.cyclesToday} cycles, PnL{" "}
              <Text color={model.perf.pnlToday >= 0 ? "green" : "red"}>{fmtPnl(model.perf.pnlToday)}</Text>{" "}
              (net of actual fees)
            </Text>
            <Text>
              all-time: {model.perf.cyclesAll} cycles, PnL{" "}
              <Text color={model.perf.pnlAll >= 0 ? "green" : "red"}>{fmtPnl(model.perf.pnlAll)}</Text>
            </Text>
            <Text>
              unrealized:{" "}
              <Text color={model.perf.unrealized >= 0 ? "green" : "red"}>
                {fmtPnl(model.perf.unrealized)}
              </Text>{" "}
              on {model.perf.inventoryBase.toFixed(8)} base
              <Text dimColor> (halt at -{model.perf.unrealizedLimit})</Text>
            </Text>
            {model.perf.unrepresentedBase > 0 && (
              <Text color="red" bold>
                UNPROTECTED: {model.perf.unrepresentedBase.toFixed(8)} base has no resting or pending SELL
              </Text>
            )}
            {model.perf.banked > 0 && (
              <Text>
                banked: <Text color="green">{fmtPnl(model.perf.banked)}</Text>
                <Text dimColor> — move it off the exchange; the bot never trades it</Text>
              </Text>
            )}
            {model.perf.cyclesAll === 0 && model.fills.length > 0 && (
              <Text dimColor>PnL stays 0 until a buy's paired sell fills — one full cycle realizes it</Text>
            )}
          </Box>

          {/* Trades */}
          <Box borderStyle="round" paddingX={1} flexDirection="column">
            <Text bold>Trades</Text>
            {fills.length === 0 && <Text dimColor>no fills yet</Text>}
            {fills.map((f) => (
              <Text key={f.clientOrderId} wrap="truncate-end">
                <Text dimColor>{fmtClock(f.ts)} </Text>
                <Text color={f.side === "BUY" ? "green" : "cyan"}>{f.side.padEnd(4)}</Text>
                <Text dimColor>{` L${f.level} `}</Text>
                {f.qty} @ {f.avgPrice} = {f.quote}
                {f.partial && <Text color="yellow"> PARTIAL</Text>}
              </Text>
            ))}
          </Box>

          {/* Events */}
          <Box borderStyle="round" paddingX={1} flexDirection="column" flexGrow={1}>
            <Text bold>Events</Text>
            {events.length === 0 && <Text dimColor>none yet</Text>}
            {events.map((e) => (
              <Text key={e.id} wrap="truncate-end">
                <Text dimColor>{fmtClock(e.ts)} </Text>
                <Text color="magenta">{e.kind}</Text> {e.message}
              </Text>
            ))}
          </Box>
        </Box>
      </Box>

      {/* Keys */}
      <Box paddingX={1}>
        {model.killArmed ? (
          <Text backgroundColor="red" color="white" bold>
            {" kill switch armed — press k again within 3 s to cancel ALL orders and halt "}
          </Text>
        ) : (
          <Text dimColor>
            k k = kill switch (cancel all orders, halt) · q = quit — engine stops, resting orders STAY on the
            exchange
          </Text>
        )}
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface DashboardHandle {
  refresh: () => void;
  unmount: () => void;
  waitUntilExit: () => Promise<void>;
}

export function startDashboard(opts: {
  getModel: () => DashboardModel;
  onKillPress: () => void;
  onQuit: () => void;
  refreshMs?: number;
}): DashboardHandle {
  let forceRefresh: (() => void) | null = null;

  function Root(): React.ReactElement {
    const [model, setModel] = useState(opts.getModel);
    useEffect(() => {
      // Returning the previous reference when nothing visible changed makes
      // React bail out entirely — the terminal is not repainted for identical
      // frames (repainting 2x/s regardless is what reads as "blinking").
      forceRefresh = () => {
        const next = opts.getModel();
        setModel((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      };
      const t = setInterval(forceRefresh, opts.refreshMs ?? 500);
      return () => clearInterval(t);
    }, []);
    return <Dashboard model={model} onKillPress={opts.onKillPress} onQuit={opts.onQuit} />;
  }

  const instance = render(<Root />, { exitOnCtrlC: false });
  return {
    refresh: () => forceRefresh?.(),
    unmount: () => instance.unmount(),
    waitUntilExit: async () => {
      await instance.waitUntilExit();
    },
  };
}
