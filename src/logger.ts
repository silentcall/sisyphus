// Append-only file log for troubleshooting. Plain text, one event per line:
//   2026-07-12T10:15:23.456Z [kind] message
//
// Rules: no dependencies, logging must NEVER crash or stall the engine (all
// failures are swallowed), and credentials never pass through here — callers
// only log event/reason strings that are already secret-free.

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_LOG_PATH = "gridbot.log";

export function formatLogLine(ts: number, kind: string, message: string): string {
  return `${new Date(ts).toISOString()} [${kind}] ${message}\n`;
}

export class FileLogger {
  readonly path: string;
  readonly #nowFn: () => number;
  #broken = false;

  constructor(path = DEFAULT_LOG_PATH, opts: { maxBytes?: number; nowFn?: () => number } = {}) {
    this.path = path;
    this.#nowFn = opts.nowFn ?? Date.now;
    const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
    try {
      const dir = dirname(path);
      if (dir !== ".") mkdirSync(dir, { recursive: true });
      // Startup rotation: keep exactly one previous generation as <path>.1
      if (existsSync(path) && statSync(path).size > maxBytes) {
        renameSync(path, `${path}.1`);
      }
    } catch {
      this.#broken = true; // e.g. read-only filesystem: run without a log file
    }
  }

  /** Append one line; multi-line messages become one line per row, tagged alike. */
  line(kind: string, message: string): void {
    if (this.#broken) return;
    try {
      const rows = message.split("\n").filter((r) => r.trim() !== "");
      const ts = this.#nowFn();
      appendFileSync(this.path, rows.map((r) => formatLogLine(ts, kind, r)).join(""));
    } catch {
      // never let logging take the engine down
    }
  }
}
