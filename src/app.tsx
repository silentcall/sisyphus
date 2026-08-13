// GridBot launcher app: `npm start`. A full-screen menu so nothing needs to be
// typed — Setup, Start, Flatten, and Events are all arrow-keys + Enter. Each
// action runs the existing entrypoint (dist/index.js, dist/setup.js,
// dist/flatten.js) as a child process that owns the terminal, then control
// returns here. No new dependencies, no network surface: still spec Section 7.

import React, { useState } from "react";
import { render, Box, Text, useInput } from "ink";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL, fileURLToPath } from "node:url";

import { loadConfigFile, type GridBotConfig } from "./config.js";
import { GridStore, type EventRow } from "./state.js";
import { fmtClock } from "./ui.js";

// ---------------------------------------------------------------------------
// State + pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export type MenuChoice = "start" | "setup" | "flatten" | "events" | "quit";

export interface AppState {
  config: GridBotConfig | null;
  configError: string | null;
  envExists: boolean;
  lastHalt: string | null;
}

export function dbPath(config: Pick<GridBotConfig, "shadowMode">): string {
  return config.shadowMode ? "gridbot.shadow.db" : "gridbot.db";
}

export function modeOf(config: Pick<GridBotConfig, "shadowMode" | "useTestnet">): string {
  return config.shadowMode ? "SHADOW" : config.useTestnet ? "TESTNET" : "LIVE";
}

export function describeConfig(s: AppState): string {
  if (!s.config) return "not configured yet — run Setup first";
  const c = s.config;
  return `${modeOf(c)} · ${c.symbol} · range [${c.lowerBound}, ${c.upperBound}] · ${c.numGrids} grids x ${c.quotePerOrder} USDT`;
}

export interface MenuItem {
  id: MenuChoice;
  label: string;
  disabled: boolean;
  hint?: string;
}

export function buildMenuItems(s: AppState): MenuItem[] {
  const configured = s.config !== null;
  const ready = configured && s.envExists;
  const notReadyHint = !configured
    ? "run Setup first"
    : !s.envExists
      ? "no .env — run Setup to add credentials"
      : undefined;
  return [
    {
      id: "start",
      label: s.config ? `Start bot (${modeOf(s.config)} ${s.config.symbol})` : "Start bot",
      disabled: !ready,
      ...(notReadyHint !== undefined ? { hint: notReadyHint } : {}),
    },
    { id: "setup", label: "Setup / edit configuration", disabled: false },
    {
      id: "flatten",
      label: "Flatten — cancel ALL open orders",
      disabled: !ready,
      ...(notReadyHint !== undefined ? { hint: notReadyHint } : {}),
    },
    {
      id: "events",
      label: "View recent events",
      disabled: !configured,
      ...(configured ? {} : { hint: "run Setup first" }),
    },
    { id: "quit", label: "Quit", disabled: false },
  ];
}

export function loadAppState(
  deps: { loadConfig?: () => GridBotConfig; exists?: (p: string) => boolean } = {},
): AppState {
  const loadConfig = deps.loadConfig ?? loadConfigFile;
  const exists = deps.exists ?? existsSync;
  let config: GridBotConfig | null = null;
  let configError: string | null = null;
  try {
    config = loadConfig();
  } catch (e) {
    configError = (e as Error).message;
  }
  let lastHalt: string | null = null;
  if (config) {
    try {
      const store = new GridStore(dbPath(config));
      lastHalt = store.getMeta("lastHalt") ?? null;
      store.close();
    } catch {
      // no DB yet — fine
    }
  }
  return { config, configError, envExists: exists(".env"), lastHalt };
}

function loadRecentEvents(state: AppState): EventRow[] {
  if (!state.config) return [];
  try {
    const store = new GridStore(dbPath(state.config));
    const events = store.recentEvents(15);
    store.close();
    return events;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Menu component
// ---------------------------------------------------------------------------

function MenuApp({
  state,
  onDone,
}: {
  state: AppState;
  onDone: (c: MenuChoice) => void;
}): React.ReactElement {
  const items = buildMenuItems(state);
  const enabled = items.map((it, i) => (it.disabled ? -1 : i)).filter((i) => i >= 0);
  const [cursor, setCursor] = useState(enabled[0] ?? 0);
  const [screen, setScreen] = useState<"menu" | "confirmFlatten" | "events">("menu");
  const [events, setEvents] = useState<EventRow[]>([]);

  const move = (dir: 1 | -1): void => {
    const pos = enabled.indexOf(cursor);
    const next = enabled[(pos + dir + enabled.length) % enabled.length];
    if (next !== undefined) setCursor(next);
  };

  useInput((input, key) => {
    if (screen === "menu") {
      if (key.upArrow) move(-1);
      else if (key.downArrow) move(1);
      else if (input === "q") onDone("quit");
      else if (key.return) {
        const item = items[cursor];
        if (!item || item.disabled) return;
        if (item.id === "flatten") setScreen("confirmFlatten");
        else if (item.id === "events") {
          setEvents(loadRecentEvents(state));
          setScreen("events");
        } else onDone(item.id);
      }
    } else if (screen === "confirmFlatten") {
      if (key.return) onDone("flatten");
      else setScreen("menu");
    } else {
      setScreen("menu"); // events: any key returns
    }
  });

  if (screen === "confirmFlatten") {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="red" paddingX={1}>
        <Text color="red" bold>
          Flatten cancels ALL open orders on {state.config?.symbol ?? "the symbol"} — including any placed
          manually.
        </Text>
        <Text>Enter = proceed · any other key = back</Text>
      </Box>
    );
  }

  if (screen === "events") {
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text bold>Recent events ({dbPath(state.config!)})</Text>
        {events.length === 0 && <Text dimColor>none recorded yet</Text>}
        {events.map((e) => (
          <Text key={e.id} wrap="truncate-end">
            <Text dimColor>{fmtClock(e.ts)} </Text>
            <Text color="magenta">{e.kind}</Text> {e.message}
          </Text>
        ))}
        <Text dimColor>press any key to go back</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box borderStyle="round" paddingX={1} flexDirection="column">
        <Text bold>GridBot</Text>
        <Text dimColor>{describeConfig(state)}</Text>
        {state.configError !== null && state.config === null && (
          <Text color="yellow">config problem: run Setup to fix it</Text>
        )}
        {!state.envExists && <Text color="yellow">.env missing — Setup will create it</Text>}
        {state.lastHalt !== null && <Text color="red">last halt: {state.lastHalt}</Text>}
      </Box>
      <Box borderStyle="round" paddingX={1} flexDirection="column">
        {items.map((item, i) => (
          <Text key={item.id} dimColor={item.disabled}>
            {i === cursor ? "▶ " : "  "}
            {item.label}
            {item.disabled && item.hint ? `  (${item.hint})` : ""}
          </Text>
        ))}
      </Box>
      <Box paddingX={1}>
        <Text dimColor>↑↓ move · Enter select · q quit</Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// App loop: menu -> child process owns the terminal -> back to menu
// ---------------------------------------------------------------------------

function showMenu(state: AppState): Promise<MenuChoice> {
  return new Promise((resolve) => {
    const app = render(
      <MenuApp
        state={state}
        onDone={(choice) => {
          app.unmount();
          resolve(choice);
        }}
      />,
      { exitOnCtrlC: false },
    );
  });
}

function runChild(scriptRelativeToDist: string): Promise<number> {
  const script = fileURLToPath(new URL(scriptRelativeToDist, import.meta.url));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--env-file-if-exists=.env", script], { stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 0));
    child.on("error", (error) => {
      console.error(`could not start ${scriptRelativeToDist}: ${error.message}`);
      resolve(1);
    });
  });
}

function pressEnterToReturn(): Promise<void> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question("\nPress Enter to return to the menu… ", () => {
      rl.close();
      resolve();
    });
  });
}

async function main(): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error("The GridBot app needs an interactive terminal.");
    console.error("Headless alternative: npm run bot (dashboard off, logs to stdout).");
    process.exit(1);
  }

  for (;;) {
    const choice = await showMenu(loadAppState());
    if (choice === "quit") break;
    if (choice === "start") await runChild("./index.js");
    else if (choice === "setup") await runChild("./setup.js");
    else if (choice === "flatten") await runChild("./flatten.js");
    if (choice !== "events") await pressEnterToReturn();
  }
  console.log("bye — nothing is left running (resting orders, if any, stay on the exchange).");
}

const runDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (runDirectly) {
  main().catch((e: unknown) => {
    console.error(`app failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
