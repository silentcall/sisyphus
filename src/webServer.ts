// Web control server (BUILD_SPEC.md 21.2/21.3a, step 42).
//
// node:http only — no Express, no bundler, no new dependency (the runtime
// dependency count stays at exactly four). TLS is NOT handled here: 21.2 puts
// a reverse proxy in front and this server binds to localhost, so the proxy is
// the only publicly reachable thing and the only place certificates live.
// Never hand-roll TLS in-process.
//
// This step serves read-only endpoints and the static page. Write endpoints
// (config, start/stop/kill, rotate) are step 43 and land behind the same
// session check plus their own action rate limit and double-confirm.
//
// Everything in 21.3a is treated as a hard requirement, so the defaults here
// are deliberately unfriendly: security headers on EVERY response including
// errors, no CORS header ever set, static paths resolved and prefix-checked
// before they reach the filesystem, bodies capped before parsing, sockets
// given hard timeouts, and error bodies that say nothing about internals.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

import { ledgerEnvironment, type GridStore } from "./state.js";
import type { DashboardModel } from "./ui.js";
import {
  clearedSessionCookie,
  hasCsrfHeader,
  sessionCookie,
  WebAuth,
  SESSION_TTL_MS,
  type Session,
} from "./webAuth.js";
import {
  runControlAction,
  webConfigPayload,
  type ControlAction,
  type ControlDeps,
  type StagedConfigSnapshot,
} from "./webControl.js";
import type { GridBotConfig } from "./config.js";
import { BACKTEST_FIELDS, type BacktestState } from "./backtestPreview.js";
import { candidatesPayload } from "./candidates.js";
import type { ControlPhase } from "./sessionTransition.js";
import type { CredentialRestrictionVerifier } from "./credentials.js";

/** The write surface, enumerated. A path not in this map is not an action. */
const CONTROL_ROUTES: Readonly<Record<string, ControlAction>> = Object.freeze({
  "/api/control/config": "config",
  "/api/control/apply": "apply",
  "/api/control/kill": "kill",
  "/api/control/stop": "stop",
  "/api/control/restart": "restart",
  "/api/control/rotate": "rotate",
  "/api/control/screen": "screen",
  "/api/control/backtest": "backtest",
});

/** 21.3a: reject oversized bodies BEFORE parsing. Every request this server
 *  accepts is a handful of JSON fields; 16 KiB is generous. */
export const MAX_BODY_BYTES = 16 * 1024;

/** 21.3a: an unauthenticated slow-request flood must not wedge the process
 *  that is running the trading engine. */
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 20_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;

/** A browser uses only a handful of parallel keep-alive sockets. 128 leaves
 *  ample room for an operator's phone and desktop reconnecting together, but
 *  rejects a flood hundreds of descriptors before it can approach the
 *  process or host fd limit shared with the live-order engine. */
export const MAX_CONNECTIONS = 128;

/** One response can never ask SQLite for more than this many event rows. */
export const MAX_EVENTS_PER_RESPONSE = 200;
/** 24.1: cycles per response. The Activity card shows the recent ones. */
export const MAX_CYCLES_PER_RESPONSE = 500;

/**
 * How often Node sweeps connections for expired timeouts. The default is 30s,
 * which would let a stalled request sit for headersTimeout + 30s before being
 * dropped — the timeout above would be nearly meaningless against a slowloris
 * opener. Sweeping every second makes the stated limits the real ones.
 */
export const CONNECTION_CHECK_INTERVAL_MS = 1_000;

/**
 * 21.3a security headers, applied to every response including 4xx/5xx.
 *
 * The CSP is deliberately strict: the page is same-origin static assets with
 * no inline script and no remote anything. `frame-ancestors 'none'` backs up
 * X-Frame-Options — clickjacking a kill-switch button is a real attack, not a
 * theoretical one. `form-action 'none'` means even a injected form cannot post
 * anywhere.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  // Defence in depth: TLS terminates at the proxy, but a browser that has seen
  // this header will refuse plaintext to this host regardless.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Referrer-Policy": "no-referrer",
  // Nothing here needs a device; deny the lot rather than enumerate.
  "Permissions-Policy": "geolocation=(), microphone=(), camera=(), payment=()",
  "Cache-Control": "no-store",
});

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
});

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 21.3a: resolve the request path against the static root and prefix-check the
 * result. The raw request path never reaches the filesystem, so `../../.env`,
 * an encoded `%2e%2e%2f`, a NUL byte, or an absolute path all fail here rather
 * than serving a secret. Returns null when the path is not servable.
 */
export function safeStaticPath(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // malformed percent-encoding is not a path we need to serve
  }
  if (decoded.includes("\0")) return null;
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (rel === "") return null;
  const rootResolved = resolve(root);
  const target = resolve(join(rootResolved, rel));
  // The prefix check is what actually enforces containment; the separator
  // guards against /srv/webroot-evil matching a /srv/webroot prefix.
  if (target !== rootResolved && !target.startsWith(rootResolved + sep)) return null;
  // Only the extensions the control page actually uses are servable at all —
  // an allowlist beats trying to enumerate what must stay hidden.
  if (!Object.hasOwn(CONTENT_TYPES, extname(target).toLowerCase())) return null;
  return target;
}

/** Strip the IPv4-mapped IPv6 prefix so a peer compares equal either way. */
function unmapIpv4(addr: string): string {
  return addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;
}

/**
 * The container's default gateway, parsed from /proc/net/route contents.
 *
 * Under Docker, a published port arrives from the bridge gateway rather than
 * loopback, so without this the proxy's X-Forwarded-For is discarded and every
 * request files under one address. Compose allocates network subnets
 * dynamically, so the gateway must be discovered at runtime and never
 * hardcoded. Returns null when there is no default route to read.
 */
export function parseDefaultGateway(procNetRoute: string): string | null {
  for (const line of procNetRoute.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    const dest = f[1];
    const gw = f[2];
    if (dest !== "00000000" || gw === undefined || gw === "00000000") continue;
    if (!/^[0-9A-Fa-f]{8}$/.test(gw)) continue;
    // Little-endian hex: 010012AC is 172.18.0.1.
    const octets = [gw.slice(6, 8), gw.slice(4, 6), gw.slice(2, 4), gw.slice(0, 2)];
    return octets.map((o) => parseInt(o, 16)).join(".");
  }
  return null;
}

/**
 * The client's address for rate-limiting purposes.
 *
 * X-Forwarded-For is trusted ONLY when the socket peer is loopback (the
 * reverse proxy 21.2 requires) or `trustedPeer`, the opt-in Docker gateway.
 * Trusting it unconditionally would let anyone spoof a header and walk around
 * the per-IP lockout; ignoring it entirely would lump every request under one
 * address and lock the operator out on someone else's brute force. The
 * rightmost entry is the address the trusted proxy itself observed.
 */
export function clientIp(req: IncomingMessage, trustedPeer?: string): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  const bare = unmapIpv4(peer);
  const loopback = bare === "127.0.0.1" || peer === "::1";
  const trusted = trustedPeer !== undefined && trustedPeer !== "" && bare === unmapIpv4(trustedPeer);
  if (!loopback && !trusted) return peer;
  const raw = req.headers["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (header === undefined || header.trim() === "") return peer;
  const parts = header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  return parts[parts.length - 1] ?? peer;
}

export interface WebResponse {
  status: number;
  body: string | Buffer;
  contentType?: string;
  /** Extra headers on top of SECURITY_HEADERS (e.g. Set-Cookie). */
  headers?: Record<string, string>;
  /** Lifecycle work that would otherwise cut off this response. */
  afterResponse?: () => void;
}

export function json(
  status: number,
  value: unknown,
  headers?: Record<string, string>,
  afterResponse?: () => void,
): WebResponse {
  return {
    status,
    body: JSON.stringify(value),
    contentType: "application/json; charset=utf-8",
    headers,
    afterResponse,
  };
}

/**
 * 21.3a: generic error bodies. No stack traces, no file paths, no internal
 * state ever reaches a client — details go to the event log instead. Callers
 * pass a short, fixed string, never an exception message.
 */
export function errorResponse(status: number, message: string): WebResponse {
  return json(status, { error: message });
}

/** Six hours of 1m candles: the gate's own baseline window. */
export const MARKET_CANDLES = 360;

export interface WebServerDeps {
  auth: WebAuth;
  store: GridStore;
  /** Live dashboard state — the same model ui.tsx renders (21.1). */
  status: () => DashboardModel;
  /** Session lifecycle state that `halted` alone cannot express. */
  phase: () => ControlPhase;
  /** Running startup config and an asynchronously refreshed staged snapshot. */
  config?: GridBotConfig;
  stagedConfig?: () => StagedConfigSnapshot;
  /** Directory holding the static control page. */
  staticDir: string;
  /** false only for local plaintext testing; production is always true. */
  secureCookies?: boolean;
  /** How old the persisted scan may be before the candidates panel calls it
   *  stale. Derived from scanIntervalHours; display only, never a refusal. */
  scanMaxAgeMs?: number;
  /** Mutable reference refreshed by background work. Request handling only
   * reads this prebuilt value and therefore cannot trigger SQLite history
   * scans. Omitted = the route 404s rather than existing half-wired. */
  reportSnapshot?: { current: { text: string; capturedAtMs: number } };
  /** Validated https links to sibling instances, or null. Rendered as nav
   *  links; validated at startup (resolvePeerLinks), never from a request. */
  peerLinks?: { paper: string | null; live: string | null };
  /** 23.7: prebuilt performance snapshot. The heartbeat owns the build; a
   *  request reads the current value and nothing else. Omitted = 404. */
  performanceSnapshot?: { current: unknown };
  /** Amendment 2026-09-27c: recent CLOSED 1m candles from the bot's own
   *  in-memory ring (startup klines plus the market stream). Requests only
   *  read it; nothing here calls the exchange. Omitted = the route 404s. */
  market?: () => { candles: readonly { openTime: number; close: number }[] };
  /** 24.2: the Bot page's backtest job, written by the worker's completion
   *  handler in index.ts. Requests only read it. */
  backtestSnapshot?: { current: BacktestState };
  /** Prebuilt persisted credential snapshot. snapshot() is pure projection;
   * only the verifier's background tick owns its signed REST method. */
  credentials?: Pick<CredentialRestrictionVerifier, "snapshot">;
  /** Pure sizing calculator (20.2). Balance is an INPUT the operator supplies,
   *  exactly as `--balance` is on the CLI — nothing here reads an account. */
  advise?: (input: { balanceQuote: number; riskPct: number; numGrids: number }) => unknown;
  /** Socket peer whose X-Forwarded-For is trusted in addition to loopback —
   *  the Docker bridge gateway, opt-in via WEB_TRUST_PROXY_GATEWAY. Unset
   *  outside a container, where loopback alone is correct. */
  trustedProxyPeer?: string;
  now?: () => number;
  /** Detailed diagnostics; never sent to a client. */
  log?: (s: string) => void;
  /** Step 43's write paths. Omitted = a read-only server: every control
   *  endpoint 404s rather than existing in a half-wired state. */
  control?: ControlDeps;
}

/** Read a request body, refusing anything over the cap without parsing it. */
export async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        // Destroy rather than drain: an oversized upload must cost the sender,
        // not this process.
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(null));
  });
}

export function parseJsonBody(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The read-only projection of the dashboard model, plus session metadata. */
export function statusPayload(
  model: DashboardModel,
  phase: ControlPhase,
  peerLinks: { paper: string | null; live: string | null } = { paper: null, live: null },
): Record<string, unknown> {
  return {
    phase,
    links: { paper: peerLinks.paper, live: peerLinks.live },
    mode: model.mode,
    symbol: model.symbol,
    bid: model.bid,
    ask: model.ask,
    lowerBound: model.lowerBound,
    upperBound: model.upperBound,
    gate: model.gate,
    halted: model.halted,
    haltReason: model.haltReason,
    buysPaused: model.buysPaused,
    userStreamGap: model.userStreamGap,
    apiWeight: model.apiWeight,
    autopilot: model.autopilot,
    levels: model.levels,
    perf: model.perf,
    fills: model.fills,
  };
}

export interface GuardDeps {
  auth: WebAuth;
  staticDir: string;
  /** What "/" serves; index.html unless set. */
  indexPath?: string;
  secureCookies?: boolean;
  trustedProxyPeer?: string;
}

/** What every control server shares: sign-in, static files, the session check and sign-out.
 *  Returns the finished response, or the session for the caller's own routes. */
export async function guard(deps: GuardDeps, req: IncomingMessage): Promise<WebResponse | Session> {
  const secure = deps.secureCookies !== false;
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const ip = clientIp(req, deps.trustedProxyPeer);

  // ---- login: the only unauthenticated API route --------------------------
  if (path === "/api/login") {
    if (method !== "POST") return errorResponse(405, "method not allowed");
    if (!hasCsrfHeader(req.headers)) return errorResponse(403, "forbidden");
    const body = parseJsonBody(await readBody(req));
    if (body === null) return errorResponse(400, "bad request");
    const token = typeof body["token"] === "string" ? body["token"] : "";
    const result = await deps.auth.login(token, ip);
    if (!result.ok) {
      // A locked-out client is told to back off; a wrong token is told
      // nothing beyond "no". Neither response reveals whether the token
      // exists, is close, or how long it is.
      return result.reason === "locked"
        ? json(
            429,
            { error: "too many attempts" },
            { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) },
          )
        : errorResponse(401, "unauthorized");
    }
    return json(
      200,
      { ok: true, expiresAtMs: result.expiresAtMs },
      { "Set-Cookie": sessionCookie(result.sessionId, { secure }) },
    );
  }

  // ---- static assets (unauthenticated: the login page must be reachable) --
  if (!path.startsWith("/api/")) {
    if (method !== "GET" && method !== "HEAD") return errorResponse(405, "method not allowed");
    const file = safeStaticPath(deps.staticDir, path === "/" ? (deps.indexPath ?? path) : path);
    if (file === null) return errorResponse(404, "not found");
    try {
      const content = await readFile(file);
      return {
        status: 200,
        body: method === "HEAD" ? "" : content,
        contentType: contentTypeFor(file),
      };
    } catch {
      // A missing file and an unreadable one look identical to the client.
      return errorResponse(404, "not found");
    }
  }

  // ---- everything below requires a valid session --------------------------
  const session = deps.auth.authenticate(req.headers.cookie, ip);
  if (session === null) return errorResponse(401, "unauthorized");

  if (path === "/api/logout") {
    if (method !== "POST") return errorResponse(405, "method not allowed");
    if (!hasCsrfHeader(req.headers)) return errorResponse(403, "forbidden");
    deps.auth.logout(req.headers.cookie);
    return json(200, { ok: true }, { "Set-Cookie": clearedSessionCookie({ secure }) });
  }

  return session;
}

export async function handleRequest(deps: WebServerDeps, req: IncomingMessage): Promise<WebResponse> {
  const session = await guard(deps, req);
  if ("status" in session) return session;
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (path === "/api/status") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    return json(200, {
      ...statusPayload(deps.status(), deps.phase(), deps.peerLinks),
      session: { ip: session.ip, expiresAtMs: session.lastSeenAtMs + SESSION_TTL_MS },
    });
  }

  if (path === "/api/config") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.config === undefined || deps.stagedConfig === undefined) return errorResponse(404, "not found");
    return json(200, webConfigPayload(deps.config, deps.stagedConfig()));
  }

  if (path === "/api/events") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    const raw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(raw) ? Math.min(MAX_EVENTS_PER_RESPONSE, Math.max(1, Math.trunc(raw))) : 50;
    const beforeRaw = url.searchParams.get("beforeId");
    const beforeId = beforeRaw === null ? undefined : Number(beforeRaw);
    if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId <= 0)) {
      return errorResponse(400, "bad request");
    }
    const afterRaw = url.searchParams.get("afterId");
    const afterId = afterRaw === null ? undefined : Number(afterRaw);
    if (afterId !== undefined && (!Number.isSafeInteger(afterId) || afterId <= 0)) {
      return errorResponse(400, "bad request");
    }
    if (beforeId !== undefined && afterId !== undefined) return errorResponse(400, "bad request");
    const kindRaw = url.searchParams.get("kind");
    const kind = kindRaw === null || kindRaw.trim() === "" ? undefined : kindRaw.trim();
    if (kind !== undefined && kind.length > 100) return errorResponse(400, "bad request");
    const events = deps.store.eventsPage({
      limit,
      ...(beforeId === undefined ? {} : { beforeId }),
      ...(afterId === undefined ? {} : { afterId }),
      ...(kind === undefined ? {} : { kind }),
    });
    return json(200, { events, cap: MAX_EVENTS_PER_RESPONSE });
  }

  // 24.1: resting orders for the running symbol. One SQLite read, explicit
  // allow-list (rule 11): no exchange ids, pair ids or fee internals leave.
  if (path === "/api/orders") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.config === undefined) return errorResponse(404, "not found");
    const symbol = deps.config.symbol;
    const orders = deps.store
      .openOrders()
      .filter((o) => o.symbol === symbol)
      .map((o) => ({
        clientOrderId: o.clientOrderId,
        side: o.side,
        generation: o.generation,
        level: o.level,
        price: o.price,
        origQty: o.origQty,
        executedQty: o.executedQty,
        status: o.status,
        createdAt: o.createdAt,
      }));
    // The engine's current generation, from the same meta key index.ts reads at
    // start. An order from an earlier generation is resting on the PREVIOUS
    // grid: its level number means a different price on the current one.
    const generationRaw = Number(deps.store.getMeta("generation") ?? "1");
    const currentGeneration = Number.isSafeInteger(generationRaw) && generationRaw > 0 ? generationRaw : null;
    return json(200, { symbol, currentGeneration, orders });
  }

  // 24.1: completed buy-then-sell cycles, scoped exactly as the performance
  // snapshot scopes realized PnL (symbol + ledger environment), so this list
  // and the Result card can never disagree about which cycles count.
  if (path === "/api/cycles") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.config === undefined) return errorResponse(404, "not found");
    const raw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(raw) ? Math.min(MAX_CYCLES_PER_RESPONSE, Math.max(1, Math.trunc(raw))) : 50;
    const scope = { symbol: deps.config.symbol, environment: ledgerEnvironment(deps.config) };
    const cycles = deps.store
      .recentCycles(limit, scope)
      .reverse()
      .map((c) => ({
        id: c.id,
        generation: c.generation,
        level: c.level,
        qty: c.qty,
        buyQuote: c.buyQuote,
        sellQuote: c.sellQuote,
        feeQuote: c.feeQuote,
        pnlQuote: c.pnlQuote,
        // Excluded from realized totals until every fee is valued; the page
        // must say so rather than show it as an ordinary net.
        unvalued: c.unvalued === 1,
        closedAt: c.closedAt,
      }));
    return json(200, { symbol: deps.config.symbol, cycles, cap: MAX_CYCLES_PER_RESPONSE });
  }

  // Read-only: the LATEST PERSISTED scan, never a fresh one. A scan fetches
  // exchangeInfo, tickers and klines for the whole universe, and this server
  // shares an event loop and an API weight budget with the engine placing
  // orders — so scanning on request would make the control page compete with
  // the trading loop.
  if (path === "/api/candidates") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    const now = (deps.now ?? Date.now)();
    const maxAge = deps.scanMaxAgeMs ?? 6 * 3_600_000;
    return json(200, candidatesPayload(deps.store.latestScanRows(), now, maxAge));
  }

  if (path === "/api/report") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.reportSnapshot === undefined) return errorResponse(404, "not found");
    return json(200, deps.reportSnapshot.current);
  }

  if (path === "/api/performance") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.performanceSnapshot === undefined) return errorResponse(404, "not found");
    if (deps.performanceSnapshot.current === null) return errorResponse(503, "not ready");
    return json(200, deps.performanceSnapshot.current);
  }

  // Amendment 2026-09-27c: the Market card's chart. Allow-listed pairs only.
  if (path === "/api/market") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.market === undefined || deps.config === undefined) return errorResponse(404, "not found");
    const candles = deps
      .market()
      .candles.slice(-MARKET_CANDLES)
      .map((c) => [c.openTime, c.close]);
    return json(200, { symbol: deps.config.symbol, candles });
  }

  // 24.2: the latest backtest job, allow-listed. Never starts or computes one.
  if (path === "/api/backtest") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.backtestSnapshot === undefined) return errorResponse(404, "not found");
    const b = deps.backtestSnapshot.current;
    if (b.state === "idle") return json(200, { state: "idle" });
    // Field by field, never a spread (rule 11).
    const overrides: Record<string, number> = {};
    for (const field of BACKTEST_FIELDS) {
      const value = b.overrides[field];
      if (typeof value === "number") overrides[field] = value;
    }
    const base = { state: b.state, startedAtMs: b.startedAtMs, days: b.days, overrides };
    if (b.state === "running") return json(200, base);
    if (b.state === "failed") return json(200, { ...base, finishedAtMs: b.finishedAtMs, error: b.error });
    const m = b.summary;
    return json(200, {
      ...base,
      finishedAtMs: b.finishedAtMs,
      summary: {
        days: m.days,
        cycles: m.cycles,
        netQuote: m.netQuote,
        feeQuote: m.feeQuote,
        worstDrawdownQuote: m.worstDrawdownQuote,
        outOfRangePct: m.outOfRangePct,
        gateRedPct: m.gateRedPct,
        halted: m.halted,
        haltReason: m.haltReason,
      },
    });
  }

  if (path === "/api/credentials") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.credentials === undefined) return errorResponse(404, "not found");
    return json(200, deps.credentials.snapshot());
  }

  // Sizing advice. Pure arithmetic over exchange filters already in memory:
  // no exchange call, no config write, no order. Balance is supplied by the
  // operator because 20.2/20.6 deliberately keep it manual.
  if (path === "/api/advise") {
    if (method !== "GET") return errorResponse(405, "method not allowed");
    if (deps.advise === undefined) return errorResponse(404, "not found");
    const numeric = (key: string, fallback: number): number => {
      const raw = url.searchParams.get(key);
      if (raw === null || raw.trim() === "") return fallback;
      return Number(raw);
    };
    const input = {
      balanceQuote: numeric("balance", NaN),
      riskPct: numeric("riskPct", 100),
      numGrids: numeric("numGrids", 10),
    };
    try {
      return json(200, { advice: deps.advise(input) });
    } catch (e) {
      // adviseSizing throws on out-of-range input; its message is written for
      // the operator, so pass it through rather than inventing a new one.
      return errorResponse(400, (e as Error).message);
    }
  }

  // ---- control actions (step 43) ------------------------------------------
  const action = CONTROL_ROUTES[path];
  if (action !== undefined) {
    if (deps.control === undefined) return errorResponse(404, "not found");
    if (method !== "POST") return errorResponse(405, "method not allowed");
    // Belt and braces: the session check above already ran, but a
    // state-changing request must ALSO carry the custom header (21.3).
    if (!hasCsrfHeader(req.headers)) return errorResponse(403, "forbidden");
    const body = parseJsonBody(await readBody(req));
    if (body === null) return errorResponse(400, "bad request");
    const confirmToken = typeof body["confirmToken"] === "string" ? body["confirmToken"] : undefined;
    const rawPayload = body["payload"];
    const payload =
      typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const outcome = await runControlAction(deps.control, {
      action,
      payload,
      // The session id never leaves the server; its hash identifies the
      // session for rate limiting and confirmation binding.
      sessionId: session.hashedId,
      confirmToken,
    });
    return json(outcome.status, outcome.body, undefined, outcome.afterResponse);
  }

  return errorResponse(404, "not found");
}

export function writeResponse(res: ServerResponse, r: WebResponse): void {
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "Content-Type": r.contentType ?? "text/plain; charset=utf-8",
    ...r.headers,
  };
  // 21.3a: no Access-Control-Allow-Origin, ever. Same-origin only — nothing
  // outside the served page may call these endpoints, credentialed or not.
  res.writeHead(r.status, headers);
  res.end(r.body, () => r.afterResponse?.());
}

export interface ServerTimeouts {
  headersMs?: number;
  requestMs?: number;
  keepAliveMs?: number;
  checkIntervalMs?: number;
  maxConnections?: number;
}

export function createControlServer(deps: WebServerDeps, timeouts: ServerTimeouts = {}): Server {
  return createGuardedServer(
    (req) => handleRequest(deps, req),
    (req, e) => {
      // Details to the log, never to the client (21.3a).
      deps.log?.(`web: request failed: ${(e as Error).stack ?? String(e)}`);
      deps.store.addEvent("web", `request error on ${req.url ?? "?"}`, (deps.now ?? Date.now)());
    },
    timeouts,
  );
}

export function createGuardedServer(
  handle: (req: IncomingMessage) => Promise<WebResponse>,
  onError: (req: IncomingMessage, e: unknown) => void,
  timeouts: ServerTimeouts = {},
): Server {
  const server = createServer(
    {
      connectionsCheckingInterval: timeouts.checkIntervalMs ?? CONNECTION_CHECK_INTERVAL_MS,
    },
    (req, res) => {
      handle(req).then(
        (r) => writeResponse(res, r),
        (e: unknown) => {
          onError(req, e);
          if (!res.headersSent) writeResponse(res, errorResponse(500, "internal error"));
          else res.end();
        },
      );
    },
  );
  // 21.3a: hard connection limits so a slow-request flood cannot hold sockets
  // open against the process running the engine.
  server.headersTimeout = timeouts.headersMs ?? HEADERS_TIMEOUT_MS;
  server.requestTimeout = timeouts.requestMs ?? REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = timeouts.keepAliveMs ?? KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = timeouts.maxConnections ?? MAX_CONNECTIONS;
  server.maxRequestsPerSocket = 0;
  return server;
}
