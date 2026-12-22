import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { Readable } from "node:stream";

import {
  clientIp,
  parseDefaultGateway,
  contentTypeFor,
  createControlServer,
  errorResponse,
  handleRequest,
  parseJsonBody,
  safeStaticPath,
  statusPayload,
  MAX_BODY_BYTES,
  MAX_CONNECTIONS,
  MAX_CYCLES_PER_RESPONSE,
  MARKET_CANDLES,
  SECURITY_HEADERS,
  type WebServerDeps,
} from "./webServer.js";
import {
  CONTROL_TOKEN_HASH_META,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE,
  synchronizeControlToken,
  sessionCookie,
  WebAuth,
} from "./webAuth.js";
import { GridStore } from "./state.js";
import { ActionLimiter, ConfirmStore, type ControlDeps } from "./webControl.js";
import type { DashboardModel } from "./ui.js";
import type { IncomingMessage } from "node:http";
import { rangeMarginViolation, synchronizeControlTokenAtStartup } from "./index.js";
import { FileLogger } from "./logger.js";
import { buildConfig, type GridBotConfig } from "./config.js";
import { CONFIG_REFUSED_KEYS, type StagedConfigSnapshot } from "./webControl.js";
import { CredentialRestrictionVerifier } from "./credentials.js";

const TOKEN = "a".repeat(64);
const ROTATED_TOKEN = "0123456789abcdef".repeat(4);
const WEB_DIR = join(import.meta.dirname, "..", "web");

function model(over: Partial<DashboardModel> = {}): DashboardModel {
  return {
    mode: "TESTNET",
    symbol: "LINKUSDT",
    bid: 8.3,
    ask: 8.301,
    lowerBound: 8.045,
    upperBound: 8.673,
    apiWeight: 12,
    gate: { green: true, reasons: [] },
    halted: false,
    haltReason: null,
    buysPaused: null,
    userStreamGap: false,
    levels: [],
    perf: {
      cyclesToday: 2,
      pnlToday: 1.5,
      cyclesAll: 40,
      pnlAll: 22.4,
      unrealized: -3.2,
      unrealizedLimit: 30,
      inventoryBase: 1.2,
      unrepresentedBase: 0,
      banked: 10,
    },
    fills: [],
    events: [],
    killArmed: false,
    autopilot: null,
    ...over,
  };
}

function deps(over: Partial<WebServerDeps> = {}): WebServerDeps & { store: GridStore } {
  const store =
    (over.store as GridStore | undefined) ??
    new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  return {
    auth: new WebAuth({ store, token: TOKEN, alert: async () => true }),
    store,
    status: () => model(),
    phase: () => "running",
    staticDir: WEB_DIR,
    secureCookies: false,
    ...over,
    // Keep the concrete store instance the auth above closed over.
    ...(over.store ? {} : {}),
  } as WebServerDeps & { store: GridStore };
}

/** Start a real server on an ephemeral port and return a fetch bound to it. */
async function serve(d: WebServerDeps): Promise<{
  call: (path: string, init?: RequestInit) => Promise<Response>;
  port: number;
  close: () => Promise<void>;
}> {
  const server = createControlServer(d);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    call: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const csrf = { [CSRF_HEADER]: CSRF_HEADER_VALUE };

test("the server caps concurrent sockets with a test-overridable limit", () => {
  const d = deps();
  const server = createControlServer(d);
  const overridden = createControlServer(d, { maxConnections: 7 });
  try {
    assert.equal(server.maxConnections, MAX_CONNECTIONS);
    assert.equal(overridden.maxConnections, 7);
  } finally {
    // Neither server listened, so there is no socket or event-loop handle to
    // close; close() on a never-started Node server emits ERR_SERVER_NOT_RUNNING.
    d.store.close();
  }
});

async function loginCookie(call: (p: string, i?: RequestInit) => Promise<Response>): Promise<string> {
  const res = await call("/api/login", {
    method: "POST",
    headers: { ...csrf, "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0]!;
}

function directGet(path: string, cookie: string): IncomingMessage {
  const req = Readable.from([]) as unknown as IncomingMessage;
  Object.assign(req, { method: "GET", url: path, headers: { cookie } });
  Object.defineProperty(req, "socket", {
    value: { remoteAddress: "127.0.0.1" },
    configurable: true,
  });
  return req;
}

async function directCookie(d: WebServerDeps): Promise<string> {
  const login = await d.auth.login(TOKEN, "127.0.0.1");
  assert.equal(login.ok, true);
  if (!login.ok) throw new Error("test login failed");
  return sessionCookie(login.sessionId, { secure: false }).split(";")[0]!;
}

function responseJson(response: { body: string | Buffer }): Record<string, any> {
  return JSON.parse(String(response.body)) as Record<string, any>;
}

function configFixture(over: Partial<GridBotConfig> = {}): GridBotConfig {
  const base = buildConfig({ lowerBound: 8, upperBound: 9 });
  return Object.assign({}, base, over);
}

test("acceptance 1: /api/config emits no key outside its allow-list", async () => {
  const running = configFixture() as GridBotConfig & { unexpectedWebhookToken?: string };
  running.unexpectedWebhookToken = "must-never-reach-browser";
  const d = deps({ config: running, stagedConfig: () => ({ state: "unknown" }) });
  try {
    const response = await handleRequest(d, directGet("/api/config", await directCookie(d)));
    assert.equal(response.status, 200);
    const serialized = String(response.body);
    assert.ok(!serialized.includes("unexpectedWebhookToken"));
    assert.ok(!serialized.includes("must-never-reach-browser"));
    const emittedKeys = (responseJson(response)["keys"] as Array<{ key: string }>).map((entry) => entry.key);
    assert.deepEqual(
      emittedKeys.slice().sort(),
      Object.keys(configFixture()).sort(),
      "the explicit allow-list still covers every current non-secret config key",
    );
  } finally {
    d.store.close();
  }
});

test("acceptance 2 server projection carries exact refused-key reasons", async () => {
  const d = deps({ config: configFixture(), stagedConfig: () => ({ state: "unknown" }) });
  try {
    const response = await handleRequest(d, directGet("/api/config", await directCookie(d)));
    const entries = responseJson(response)["keys"] as Array<Record<string, unknown>>;
    for (const [key, reason] of Object.entries(CONFIG_REFUSED_KEYS)) {
      const entry = entries.find((candidate) => candidate["key"] === key);
      assert.deepEqual(entry, {
        key,
        running: configFixture()[key as keyof GridBotConfig],
        access: "refused",
        reason,
      });
    }
  } finally {
    d.store.close();
  }
});

test("acceptance 4: /api/config and /api/events invoke no filesystem or network dependency", async () => {
  let forbiddenCalls = 0;
  const failIo = (): never => {
    forbiddenCalls += 1;
    throw new Error("request-time I/O dependency called");
  };
  const d = deps({
    config: configFixture(),
    stagedConfig: () => ({ state: "unknown" }),
    advise: failIo,
    control: {
      readRawConfig: failIo,
      alert: async () => failIo(),
    } as unknown as ControlDeps,
  });
  try {
    d.store.addEvent("test", "persisted", 1);
    const cookie = await directCookie(d);
    assert.equal((await handleRequest(d, directGet("/api/config", cookie))).status, 200);
    assert.equal((await handleRequest(d, directGet("/api/events", cookie))).status, 200);
    assert.equal(forbiddenCalls, 0);
  } finally {
    d.store.close();
  }
});

test("acceptance 5: beforeId is strictly older, capped, and pages never overlap", async () => {
  const d = deps();
  try {
    for (let id = 1; id <= 450; id += 1) d.store.addEvent("page", `event ${id}`, id);
    const cookie = await directCookie(d);
    const firstResponse = await handleRequest(d, directGet("/api/events?limit=999", cookie));
    const first = responseJson(firstResponse)["events"] as Array<{ id: number }>;
    assert.equal(first.length, 200, "hard response cap");
    const cursor = first.at(-1)!.id;
    const secondResponse = await handleRequest(
      d,
      directGet(`/api/events?limit=200&beforeId=${cursor}`, cookie),
    );
    const second = responseJson(secondResponse)["events"] as Array<{ id: number }>;
    assert.equal(second.length, 200);
    assert.ok(
      second.every((row) => row.id < cursor),
      "every row is strictly older than the cursor",
    );
    const firstIds = new Set(first.map((row) => row.id));
    assert.ok(
      second.every((row) => !firstIds.has(row.id)),
      "adjacent pages are disjoint",
    );
  } finally {
    d.store.close();
  }
});

test("afterId follow pages are indexed cursor slices that cannot skip a burst over the cap", async () => {
  const d = deps();
  try {
    for (let id = 1; id <= 5; id += 1) d.store.addEvent("follow", `seed ${id}`, id);
    const cookie = await directCookie(d);
    const seed = responseJson(await handleRequest(d, directGet("/api/events?kind=follow&limit=1", cookie)))[
      "events"
    ] as Array<{ id: number }>;
    const cursor = seed[0]!.id;
    for (let id = 1; id <= 250; id += 1) d.store.addEvent("follow", `burst ${id}`, 100 + id);

    const seen: number[] = [];
    let afterId = cursor;
    for (const expectedLength of [100, 100, 50]) {
      const response = await handleRequest(
        d,
        directGet(`/api/events?kind=follow&limit=100&afterId=${afterId}`, cookie),
      );
      assert.equal(response.status, 200);
      const page = responseJson(response)["events"] as Array<{ id: number }>;
      assert.equal(page.length, expectedLength);
      assert.ok(page.every((row) => row.id > afterId));
      assert.deepEqual(
        page.map((row) => row.id),
        page.map((row) => row.id).sort((left, right) => left - right),
        "follow pages advance oldest-new-event first",
      );
      seen.push(...page.map((row) => row.id));
      afterId = page.at(-1)!.id;
    }
    assert.equal(new Set(seen).size, 250);

    for (const query of ["afterId=0", "afterId=1.5", "afterId=nope", "beforeId=2&afterId=1"]) {
      assert.equal((await handleRequest(d, directGet(`/api/events?${query}`, cookie))).status, 400, query);
    }
  } finally {
    d.store.close();
  }
});

test("acceptance 7 server comparison distinguishes different and unknown staged config", async () => {
  const running = configFixture();
  let staged: StagedConfigSnapshot = {
    state: "known",
    capturedAtMs: 123,
    config: configFixture({ lowerBound: 7.5, numGrids: 12 }),
  };
  const d = deps({ config: running, stagedConfig: () => staged });
  try {
    const cookie = await directCookie(d);
    let body = responseJson(await handleRequest(d, directGet("/api/config", cookie)));
    assert.equal(body["staged"].state, "different");
    assert.deepEqual(body["staged"].differentKeys, ["lowerBound", "numGrids"]);
    staged = { state: "unknown" };
    body = responseJson(await handleRequest(d, directGet("/api/config", cookie)));
    assert.equal(body["staged"].state, "unknown");
    assert.notEqual(body["staged"].state, "in-sync");
    staged = { state: "invalid", capturedAtMs: 456, reason: "numGrids must be at least 2" };
    body = responseJson(await handleRequest(d, directGet("/api/config", cookie)));
    assert.deepEqual(body["staged"], {
      state: "invalid",
      capturedAtMs: 456,
      differentKeys: [],
      reason: "numGrids must be at least 2",
    });
  } finally {
    d.store.close();
  }
});

test("acceptance 8: every snapshot endpoint is behind the session gate", async () => {
  const d = deps({ config: configFixture(), stagedConfig: () => ({ state: "unknown" }) });
  try {
    for (const endpoint of ["/api/config", "/api/events"]) {
      const response = await handleRequest(d, directGet(endpoint, ""));
      assert.equal(response.status, 401, endpoint);
    }
  } finally {
    d.store.close();
  }
});

// ---- path traversal (21.6) ----

test("static paths that escape the root are refused, not served", () => {
  const root = "/srv/sisyphus/web";
  assert.equal(safeStaticPath(root, "/../../.env"), null);
  assert.equal(safeStaticPath(root, "/../.env"), null);
  assert.equal(safeStaticPath(root, "/%2e%2e%2f%2e%2e%2f.env"), null, "encoded traversal");
  assert.equal(safeStaticPath(root, "/..%2f..%2fetc%2fpasswd"), null);
  assert.equal(safeStaticPath(root, "/app.js%00.png"), null, "NUL byte");
  assert.equal(safeStaticPath(root, "/etc/passwd"), null, "not under the root");
  assert.equal(safeStaticPath(root, "/%ff"), null, "malformed percent-encoding");
  assert.equal(safeStaticPath("/srv/sisyphus/web", "/../web-evil/app.js"), null, "sibling prefix");
});

test("only the control page's own asset types are servable", () => {
  const root = "/srv/sisyphus/web";
  assert.equal(safeStaticPath(root, "/"), join(root, "index.html"));
  assert.equal(safeStaticPath(root, "/app.js"), join(root, "app.js"));
  assert.equal(safeStaticPath(root, "/app.css"), join(root, "app.css"));
  assert.equal(safeStaticPath(root, "/gridbot.db"), null, "an allowlist, not a blocklist");
  assert.equal(safeStaticPath(root, "/.env"), null);
  assert.equal(safeStaticPath(root, "/app.ts"), null, "source is not an asset");
});

test("a traversal request over the wire returns 404, not a file", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    for (const p of ["/../.env", "/../../package.json", "/..%2f.env"]) {
      const res = await call(p);
      assert.equal(res.status, 404, `${p} must not be served`);
      const body = await res.text();
      assert.ok(!body.includes("BINANCE"), "no env content ever reaches a client");
    }
  } finally {
    await close();
    d.store.close();
  }
});

test("content types come from an allowlist", () => {
  assert.equal(contentTypeFor("/x/app.js"), "text/javascript; charset=utf-8");
  assert.equal(contentTypeFor("index.HTML"), "text/html; charset=utf-8");
  assert.equal(contentTypeFor("weird.bin"), "application/octet-stream");
});

// ---- security headers (21.6) ----

test("every response carries the security headers, errors included", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    for (const [path, expected] of [
      ["/", 200],
      ["/api/status", 401],
      ["/nope.html", 404],
    ] as const) {
      const res = await call(path);
      assert.equal(res.status, expected, path);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(res.headers.get(name), value, `${name} missing on ${path}`);
      }
      assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
    }
  } finally {
    await close();
    d.store.close();
  }
});

test("no CORS header is ever set", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    for (const path of ["/", "/api/status", "/api/login", "/nope"]) {
      const res = await call(path, { headers: { origin: "https://evil.example" } });
      assert.equal(res.headers.get("access-control-allow-origin"), null, path);
      assert.equal(res.headers.get("access-control-allow-credentials"), null, path);
    }
  } finally {
    await close();
    d.store.close();
  }
});

// ---- auth wiring ----

test("read endpoints require a session; login provides one", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    assert.equal((await call("/api/status")).status, 401);
    const cookie = await loginCookie(call);
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
    const res = await call("/api/status", { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { symbol: string; perf: { pnlAll: number } };
    assert.equal(body.symbol, "LINKUSDT");
    assert.equal(body.perf.pnlAll, 22.4);
  } finally {
    await close();
    d.store.close();
  }
});

test("the persisted control-token hash never enters events, logs, or web response bodies", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gridbot-hash-disclosure-")), "test.db");
  const originalToken = "fedcba9876543210".repeat(4);
  const before = new GridStore(path);
  synchronizeControlToken(before, originalToken);
  const oldHash = before.getMeta(CONTROL_TOKEN_HASH_META);
  assert.match(oldHash ?? "", /^[0-9a-f]{64}$/);
  const oldAuth = new WebAuth({ store: before, token: originalToken, alert: async () => true });
  assert.ok((await oldAuth.login(originalToken, "127.0.0.1")).ok);
  before.close();

  const rotationEvents: Array<{ kind: string; message: string; ts: number | undefined }> = [];
  const startupLogs: string[] = [];
  const addEventDescriptor = Object.getOwnPropertyDescriptor(GridStore.prototype, "addEvent");
  const fileLogDescriptor = Object.getOwnPropertyDescriptor(FileLogger.prototype, "line");
  assert.ok(addEventDescriptor?.value);
  assert.ok(fileLogDescriptor?.value);
  const originalAddEvent = addEventDescriptor.value as GridStore["addEvent"];
  const originalConsoleLog = console.log;
  GridStore.prototype.addEvent = function (kind: string, message: string, ts?: number): void {
    rotationEvents.push({ kind, message, ts });
    originalAddEvent.call(this, kind, message, ts);
  };
  FileLogger.prototype.line = function (kind: string, message: string): void {
    startupLogs.push(`${kind}: ${message}`);
  };
  console.log = (...args: unknown[]): void => {
    startupLogs.push(args.map(String).join(" "));
  };
  try {
    synchronizeControlTokenAtStartup(path, { webControlEnabled: true }, { WEB_CONTROL_TOKEN: ROTATED_TOKEN });
  } finally {
    Object.defineProperty(GridStore.prototype, "addEvent", addEventDescriptor);
    Object.defineProperty(FileLogger.prototype, "line", fileLogDescriptor);
    console.log = originalConsoleLog;
  }

  const store = new GridStore(path);
  const rotatedHash = store.getMeta(CONTROL_TOKEN_HASH_META);
  assert.match(rotatedHash ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(rotatedHash, oldHash, "the startup under observation performed a token rotation");
  assert.equal(store.webSessions().length, 0, "the startup under observation revoked the old session");

  const d = deps({
    store,
    auth: new WebAuth({ store, token: ROTATED_TOKEN, alert: async () => true }),
  });
  try {
    const login = await d.auth.login(ROTATED_TOKEN, "127.0.0.1");
    assert.ok(login.ok);
    if (!login.ok) return;
    const cookie = `${SESSION_COOKIE}=${login.sessionId}`;
    const status = await handleRequest(d, directGet("/api/status", cookie));
    const events = await handleRequest(d, directGet("/api/events", cookie));
    assert.equal(status.status, 200);
    assert.equal(events.status, 200);
    const surfaces = {
      "status response": status.body.toString(),
      "events response": events.body.toString(),
      "addEvent rows during rotation": JSON.stringify(rotationEvents),
      "startup log lines during rotation": startupLogs.join("\n"),
    };
    for (const hash of [oldHash!, rotatedHash!]) {
      for (const [surface, value] of Object.entries(surfaces)) {
        assert.ok(!value.includes(hash), `${surface} exposed a persisted control-token hash value`);
      }
    }
  } finally {
    store.close();
  }
});

test("a wrong token is 401 and a locked-out client is 429 with Retry-After", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    for (let i = 0; i < 5; i++) {
      const res = await call("/api/login", {
        method: "POST",
        headers: { ...csrf, "content-type": "application/json" },
        body: JSON.stringify({ token: "b".repeat(64) }),
      });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: "unauthorized" }, "no detail about why");
    }
    const locked = await call("/api/login", {
      method: "POST",
      headers: { ...csrf, "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get("retry-after")) > 0);
    assert.equal(locked.headers.get("set-cookie"), null, "a locked-out client gets no session");
  } finally {
    await close();
    d.store.close();
  }
});

// ---- CSRF (21.6) ----

test("state-changing requests without the custom header are rejected", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    // Exactly what a cross-site form POST can produce: no custom header.
    const res = await call("/api/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=" + TOKEN,
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("set-cookie"), null);

    const cookie = await loginCookie(call);
    assert.equal((await call("/api/logout", { method: "POST", headers: { cookie } })).status, 403);
  } finally {
    await close();
    d.store.close();
  }
});

test("logout invalidates the session server-side", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    assert.equal((await call("/api/status", { headers: { cookie } })).status, 200);
    const out = await call("/api/logout", { method: "POST", headers: { ...csrf, cookie } });
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal((await call("/api/status", { headers: { cookie } })).status, 401, "cookie is dead");
  } finally {
    await close();
    d.store.close();
  }
});

// ---- body limits and timeouts (21.6) ----

test("an oversized body is refused before parsing", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    const huge = JSON.stringify({ token: "x".repeat(MAX_BODY_BYTES * 2) });
    const res = await call("/api/login", {
      method: "POST",
      headers: { ...csrf, "content-type": "application/json" },
      body: huge,
    }).catch(() => null);
    // The connection is destroyed mid-upload, so either a 400 or a transport
    // error is correct — what must NOT happen is a session being issued.
    if (res !== null) {
      assert.ok(res.status >= 400, `expected an error, got ${res.status}`);
      assert.equal(res.headers.get("set-cookie"), null);
    }
    // The process is still healthy and serving.
    assert.equal((await call("/api/status")).status, 401);
  } finally {
    await close();
    d.store.close();
  }
});

test("a slow request is timed out rather than held open forever", async () => {
  const d = deps();
  // Shortened so the test does not wait 10s. The check interval matters as
  // much as the timeout: Node sweeps for expired connections on a timer, and
  // at its 30s default a 10s headersTimeout would really be up to 40s.
  const server = createControlServer(d, {
    headersMs: 300,
    requestMs: 400,
    checkIntervalMs: 100,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const outcome = await new Promise<{ closed: boolean; seen: string }>((resolvePromise) => {
      let seen = "";
      const sock = connect(port, "127.0.0.1", () => {
        // Headers that never finish: the classic slowloris opener.
        sock.write("POST /api/login HTTP/1.1\r\nHost: localhost\r\n");
      });
      // The socket MUST be read. A paused readable withholds 'close' even
      // after the server has hung up, which looks exactly like a server that
      // never dropped the connection.
      sock.on("data", (c: Buffer) => (seen += c.toString()));
      const timer = setTimeout(() => {
        sock.destroy();
        resolvePromise({ closed: false, seen });
      }, 3000);
      const done = (closed: boolean): void => {
        clearTimeout(timer);
        resolvePromise({ closed, seen });
      };
      sock.on("close", () => done(true));
      sock.on("error", () => done(true));
    });
    assert.ok(outcome.closed, "the server must drop a stalled request, not hold the socket");
    assert.match(outcome.seen, /408 Request Timeout/, "and say why before hanging up");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    d.store.close();
  }
});

// ---- error bodies (21.6) ----

test("error responses never leak internals", async () => {
  const d = deps({
    status: () => {
      throw new Error("boom at /home/user/gridbot/src/secret.ts:42");
    },
  });
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    const res = await call("/api/status", { headers: { cookie } });
    assert.equal(res.status, 500);
    const body = await res.text();
    assert.equal(body, JSON.stringify({ error: "internal error" }));
    assert.ok(!body.includes("boom"), "no exception message");
    assert.ok(!body.includes("/home/"), "no file paths");
    assert.ok(!body.includes("secret.ts"));
    // The detail is still recorded where the operator can find it.
    assert.match(d.store.recentEvents(5)[0]!.message, /request error on \/api\/status/);
  } finally {
    await close();
    d.store.close();
  }
});

test("generic error helper carries no detail", () => {
  const r = errorResponse(404, "not found");
  assert.equal(r.body, JSON.stringify({ error: "not found" }));
});

// ---- misc units ----

test("malformed JSON bodies are rejected, not coerced", () => {
  assert.equal(parseJsonBody(null), null);
  assert.equal(parseJsonBody("not json"), null);
  assert.equal(parseJsonBody("[1,2]"), null, "an array is not a request object");
  assert.equal(parseJsonBody('"string"'), null);
  assert.deepEqual(parseJsonBody('{"token":"x"}'), { token: "x" });
});

test("X-Forwarded-For is trusted only from a loopback peer", () => {
  const make = (peer: string, xff?: string): IncomingMessage =>
    ({
      socket: { remoteAddress: peer },
      headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    }) as unknown as IncomingMessage;

  assert.equal(clientIp(make("127.0.0.1", "203.0.113.7")), "203.0.113.7", "the proxy's observation");
  assert.equal(clientIp(make("::1", "203.0.113.7")), "203.0.113.7");
  assert.equal(
    clientIp(make("198.51.100.4", "203.0.113.7")),
    "198.51.100.4",
    "a direct client must not be able to spoof its own address past the lockout",
  );
  assert.equal(
    clientIp(make("127.0.0.1", "1.1.1.1, 203.0.113.7")),
    "203.0.113.7",
    "rightmost entry: the address the trusted proxy actually saw",
  );
  assert.equal(clientIp(make("127.0.0.1")), "127.0.0.1");
  assert.equal(clientIp(make("127.0.0.1", "  ")), "127.0.0.1", "an empty header is not an address");
});

test("the Docker gateway is trusted only when explicitly named", () => {
  const make = (peer: string, xff?: string): IncomingMessage =>
    ({
      socket: { remoteAddress: peer },
      headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    }) as unknown as IncomingMessage;

  // The defect this fixes: through Docker's published-port NAT the peer is the
  // bridge gateway, so without the opt-in every request files under one
  // address and the per-IP lockout becomes global.
  assert.equal(
    clientIp(make("172.18.0.1", "100.64.0.9")),
    "172.18.0.1",
    "off by default: behaviour outside a container is unchanged",
  );
  assert.equal(
    clientIp(make("172.18.0.1", "100.64.0.9"), "172.18.0.1"),
    "100.64.0.9",
    "the proxy's observation, once the gateway is trusted",
  );
  assert.equal(
    clientIp(make("172.18.0.9", "100.64.0.9"), "172.18.0.1"),
    "172.18.0.9",
    "another container on the same bridge is not the gateway and cannot spoof",
  );
  assert.equal(
    clientIp(make("::ffff:172.18.0.1", "100.64.0.9"), "172.18.0.1"),
    "100.64.0.9",
    "an IPv4-mapped peer is the same address",
  );
  assert.equal(
    clientIp(make("127.0.0.1", "100.64.0.9"), "172.18.0.1"),
    "100.64.0.9",
    "loopback stays trusted alongside the gateway",
  );
  assert.equal(
    clientIp(make("172.18.0.1", "100.64.0.9"), ""),
    "172.18.0.1",
    "an empty trusted peer trusts nothing",
  );
});

test("the default gateway is parsed from /proc/net/route, little-endian", () => {
  const route =
    "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
    "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n" +
    "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n";
  assert.equal(parseDefaultGateway(route), "172.18.0.1");

  const noDefault = "Iface\tDestination\tGateway\tFlags\n" + "eth0\t000012AC\t00000000\t0001\n";
  assert.equal(parseDefaultGateway(noDefault), null, "no default route is not a gateway");
  assert.equal(parseDefaultGateway(""), null);
  assert.equal(
    parseDefaultGateway("Iface\tDestination\tGateway\neth0\t00000000\tZZZZZZZZ\n"),
    null,
    "a malformed gateway is refused, not coerced",
  );
});

test("the status payload mirrors the dashboard, reports phase, and carries no secrets", () => {
  const p = statusPayload(model({ perf: { ...model().perf, unrepresentedBase: 0.4 } }), "halting");
  assert.equal(p["phase"], "halting");
  assert.equal(p["symbol"], "LINKUSDT");
  assert.deepEqual(p["gate"], { green: true, reasons: [] });
  assert.equal((p["perf"] as { inventoryBase: number }).inventoryBase, 1.2);
  assert.equal((p["perf"] as { unrepresentedBase: number }).unrepresentedBase, 0.4);
  assert.ok(!Object.hasOwn(p, "killArmed"), "a local TTY arming state means nothing over HTTP");
  assert.deepEqual(p["links"], { paper: null, live: null }, "no peer links unless configured");
  const linked = statusPayload(model(), "running", { paper: "https://vps:8444/", live: null });
  assert.deepEqual(linked["links"], { paper: "https://vps:8444/", live: null });
  const serialized = JSON.stringify(p);
  assert.ok(!/apiKey|apiSecret|token/i.test(serialized), "no credential-shaped field is ever serialized");
});

test("the events endpoint clamps its limit instead of trusting the query", async () => {
  const d = deps();
  for (let i = 0; i < 5; i++) d.store.addEvent("test", `event ${i}`);
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    for (const q of ["?limit=99999", "?limit=-1", "?limit=abc", ""]) {
      const res = await call(`/api/events${q}`, { headers: { cookie } });
      assert.equal(res.status, 200, q);
      const body = (await res.json()) as { events: unknown[] };
      assert.ok(body.events.length <= 200 && body.events.length > 0, `limit ${q}`);
    }
  } finally {
    await close();
    d.store.close();
  }
});

test("unknown API routes and wrong methods are refused", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    assert.equal((await call("/api/nope", { headers: { cookie } })).status, 404);
    assert.equal((await call("/api/status", { method: "POST", headers: { ...csrf, cookie } })).status, 405);
    assert.equal((await call("/api/login", { headers: { cookie } })).status, 405);
    assert.equal((await call("/", { method: "DELETE" })).status, 405);
  } finally {
    await close();
    d.store.close();
  }
});

// ---- control endpoints (step 43) ----

function controlDeps(store: GridStore, sink: { killed: string[]; rotations: unknown[] }): ControlDeps {
  return {
    store,
    readRawConfig: () => ({
      symbol: "LINKUSDT",
      useTestnet: true,
      feePctPerSide: 0.00075,
      lowerBound: 8.045,
      upperBound: 8.673,
      numGrids: 10,
      quotePerOrder: 12,
      totalQuoteCapital: 120,
    }),
    writeConfig: () => {},
    config: { symbol: "LINKUSDT", useTestnet: true },
    phase: () => "running",
    currentPrice: () => 8.3,
    rangeMarginViolation,
    kill: async (r) => {
      sink.killed.push(r);
    },
    stop: () => {},
    restart: () => {},
    requestRotation: (r) => ({ ok: true, handoff: () => sink.rotations.push(r) }),
    alert: async () => true,
    limiter: new ActionLimiter(),
    confirms: new ConfirmStore(),
  };
}

test("control endpoints do not exist on a read-only server", async () => {
  const d = deps();
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    for (const p of ["/api/control/kill", "/api/control/config", "/api/control/rotate"]) {
      const res = await call(p, { method: "POST", headers: { ...csrf, cookie }, body: "{}" });
      assert.equal(res.status, 404, `${p} must not be half-wired`);
    }
  } finally {
    await close();
    d.store.close();
  }
});

test("control endpoints require a session, the CSRF header, and POST", async () => {
  const sink = { killed: [] as string[], rotations: [] as unknown[] };
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  const d = deps({ store, control: controlDeps(store, sink) });
  const { call, close } = await serve(d);
  try {
    // No session at all.
    assert.equal(
      (await call("/api/control/kill", { method: "POST", headers: csrf, body: "{}" })).status,
      401,
    );
    const cookie = await loginCookie(call);
    // Session, but the request a cross-site form could forge: no custom header.
    assert.equal(
      (await call("/api/control/kill", { method: "POST", headers: { cookie }, body: "{}" })).status,
      403,
    );
    assert.equal((await call("/api/control/kill", { headers: { ...csrf, cookie } })).status, 405);
    assert.deepEqual(sink.killed, [], "nothing reached the engine");
  } finally {
    await close();
    d.store.close();
  }
});

test("the kill switch needs two round trips over the wire", async () => {
  const sink = { killed: [] as string[], rotations: [] as unknown[] };
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  const d = deps({ store, control: controlDeps(store, sink) });
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    const first = await call("/api/control/kill", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(first.status, 409);
    const { confirmToken, summary } = (await first.json()) as { confirmToken: string; summary: string[] };
    assert.match(summary[0]!, /halt the engine now/);
    assert.deepEqual(sink.killed, [], "a scripted single request must not fire the kill switch");

    const second = await call("/api/control/kill", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: JSON.stringify({ confirmToken }),
    });
    assert.equal(second.status, 200);
    assert.deepEqual(sink.killed, ["kill switch (web UI)"]);
  } finally {
    await close();
    d.store.close();
  }
});

test("stop flushes a complete response before invoking process teardown", async () => {
  const sink = { killed: [] as string[], rotations: [] as unknown[] };
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  const control = controlDeps(store, sink);
  let stopped = 0;
  control.stop = () => {
    stopped += 1;
  };
  const d = deps({ store, control });
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    const first = await call("/api/control/stop", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const { confirmToken } = (await first.json()) as { confirmToken: string };
    assert.equal(stopped, 0);

    const second = await call("/api/control/stop", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: JSON.stringify({ confirmToken }),
    });
    assert.equal(second.status, 200);
    assert.equal(await second.text(), JSON.stringify({ ok: true, stopping: true }));
    assert.equal(stopped, 1, "teardown runs from res.end's completion callback");
  } finally {
    await close();
    d.store.close();
  }
});

test("restart is a separate two-step action that never routes through stop", async () => {
  const sink = { killed: [] as string[], rotations: [] as unknown[] };
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  const control = controlDeps(store, sink);
  let stopped = 0;
  let restarted = 0;
  control.stop = () => {
    stopped += 1;
  };
  control.restart = () => {
    restarted += 1;
  };
  const d = deps({ store, control });
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    const post = (body: unknown): Promise<Response> =>
      call("/api/control/restart", {
        method: "POST",
        headers: { ...csrf, cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const first = await post({});
    assert.equal(first.status, 409, "restart is destructive and needs the server's confirmation");
    const { confirmToken, summary } = (await first.json()) as {
      confirmToken: string;
      summary: string[];
    };
    assert.ok(
      summary.some((line) => /LEFT on the exchange/.test(line)),
      "the operator is told the grid stays resting through the gap",
    );
    assert.equal(restarted, 0, "nothing happens on the unconfirmed request");

    const second = await post({ confirmToken });
    assert.equal(second.status, 200);
    assert.equal(await second.text(), JSON.stringify({ ok: true, restarting: true }));
    assert.equal(restarted, 1, "teardown runs from res.end's completion callback");
    assert.equal(stopped, 0, "a restart must not exit 0, which would leave the bot down");
  } finally {
    await close();
    d.store.close();
  }
});

test("a config write over the wire returns startup's own validation errors", async () => {
  const sink = { killed: [] as string[], rotations: [] as unknown[] };
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  const d = deps({ store, control: controlDeps(store, sink) });
  const { call, close } = await serve(d);
  try {
    const cookie = await loginCookie(call);
    const res = await call("/api/control/config", {
      method: "POST",
      headers: { ...csrf, cookie, "content-type": "application/json" },
      body: JSON.stringify({ payload: { useTestnet: false } }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { errors: string[] };
    assert.match(body.errors[0]!, /never settable remotely/, "the web UI cannot go live");
  } finally {
    await close();
    d.store.close();
  }
});

test("the candidates panel is session-gated, read-only, and serves the persisted scan", async () => {
  const store = new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-web-")), "test.db"));
  store.addScanRow({
    ts: 1_000,
    symbol: "LINKUSDT",
    role: "incumbent",
    eligible: true,
    unhealthy: false,
    score: 3.2,
    inputs: JSON.stringify({ range: { lowerBound: 8.07, upperBound: 8.6, stepPctAtTop: 0.9 } }),
  });
  store.addScanRow({
    ts: 1_000,
    symbol: "BICOUSDT",
    role: "candidate",
    eligible: false,
    unhealthy: null,
    score: 40.2,
    inputs: JSON.stringify({ reasons: ["testnet liveness 32% < 50%"] }),
  });
  const d = deps({ store, now: () => 1_000 + 60_000 });
  const { call, close } = await serve(d);
  try {
    assert.equal((await call("/api/candidates")).status, 401, "a session is required");

    const cookie = await loginCookie(call);
    assert.equal(
      (await call("/api/candidates", { method: "POST", headers: { ...csrf, cookie } })).status,
      405,
      "read-only: there is no write side to this route",
    );

    const res = await call("/api/candidates", { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      incumbent: string;
      stale: boolean;
      ageMs: number;
      candidates: { symbol: string }[];
      rejected: { symbol: string; reasons: string[] }[];
    };
    assert.equal(body.incumbent, "LINKUSDT");
    assert.equal(body.ageMs, 60_000);
    assert.equal(body.stale, false);
    assert.deepEqual(
      body.candidates.map((c) => c.symbol),
      ["LINKUSDT"],
    );
    // The rejected half is the more useful one: BICOUSDT outscores the
    // incumbent and is still ineligible, and the reason says why.
    assert.deepEqual(body.rejected[0]!.reasons, ["testnet liveness 32% < 50%"]);
  } finally {
    await close();
    d.store.close();
  }
});

test("acceptance 1: requesting /api/credentials makes no outbound exchange call", async () => {
  const d = deps();
  let outboundCalls = 0;
  const verifier = new CredentialRestrictionVerifier({
    store: d.store,
    useTestnet: true,
    rest: {
      signed: async () => {
        outboundCalls += 1;
        throw new Error("a browser request reached the exchange");
      },
    },
    onEvent: () => {},
    now: () => 1_000,
  });
  d.credentials = verifier;
  try {
    const response = await handleRequest(d, directGet("/api/credentials", await directCookie(d)));
    assert.equal(response.status, 200);
    assert.equal(outboundCalls, 0, "snapshot serving must not invoke signed REST");
  } finally {
    d.store.close();
  }
});

test("acceptance 7: /api/credentials is behind the session gate", async () => {
  const d = deps({ credentials: { snapshot: () => ({}) as never } });
  try {
    assert.equal((await handleRequest(d, directGet("/api/credentials", ""))).status, 401);
  } finally {
    d.store.close();
  }
});

test("regression: the report route serves only a prebuilt snapshot and performs no request-time builder work", async () => {
  // Omitted dep = 404 rather than a half-wired route that throws.
  const bare = deps();
  try {
    const cookie = await directCookie(bare);
    assert.equal((await handleRequest(bare, directGet("/api/report", cookie))).status, 404);
  } finally {
    bare.store.close();
  }

  const reportSnapshot = {
    current: {
      text: "GridBot report — TESTNET LINKUSDT",
      capturedAtMs: 1234,
    },
  };
  const d = deps({
    reportSnapshot,
  });
  try {
    assert.equal((await handleRequest(d, directGet("/api/report", ""))).status, 401, "a session is required");

    const cookie = await directCookie(d);
    const post = directGet("/api/report", cookie);
    post.method = "POST";
    assert.equal((await handleRequest(d, post)).status, 405);

    const res = await handleRequest(d, directGet("/api/report", cookie));
    assert.equal(res.status, 200);
    assert.deepEqual(responseJson(res), reportSnapshot.current);
    assert.deepEqual(
      responseJson(await handleRequest(d, directGet("/api/report", cookie))),
      reportSnapshot.current,
      "repeated requests read the same bounded background snapshot",
    );
  } finally {
    d.store.close();
  }
});

test("sizing advice is a session-gated calculator that never touches an account", async () => {
  const seen: { balanceQuote: number; riskPct: number; numGrids: number }[] = [];
  const d = deps({
    advise: (input) => {
      if (!(input.balanceQuote > 0)) throw new Error("--balance must be a positive number");
      seen.push(input);
      return { balanceQuote: input.balanceQuote, quotePerOrder: 12, warnings: [] };
    },
  });
  const { call, close } = await serve(d);
  try {
    assert.equal((await call("/api/advise?balance=120")).status, 401);
    assert.equal(seen.length, 0, "an unauthenticated request must not compute anything");

    const cookie = await loginCookie(call);
    assert.equal(
      (await call("/api/advise?balance=120", { method: "POST", headers: { ...csrf, cookie } })).status,
      405,
      "read-only: a calculator has no write side",
    );

    const ok = await call("/api/advise?balance=120&riskPct=50&numGrids=8", { headers: { cookie } });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen.at(-1), { balanceQuote: 120, riskPct: 50, numGrids: 8 });

    // Defaults let the operator supply only the balance, as the CLI does.
    await call("/api/advise?balance=200", { headers: { cookie } });
    assert.deepEqual(seen.at(-1), { balanceQuote: 200, riskPct: 100, numGrids: 10 });

    // adviseSizing writes its messages for the operator; pass them through
    // rather than inventing a vaguer one.
    const bad = await call("/api/advise?balance=0", { headers: { cookie } });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /--balance must be a positive number/);
  } finally {
    await close();
    d.store.close();
  }
});

test("the static page is served, and it is the only thing served unauthenticated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gridbot-webroot-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title>");
  writeFileSync(join(dir, "secret.env"), "BINANCE_API_KEY=leak");
  const d = deps({ staticDir: dir });
  const { call, close } = await serve(d);
  try {
    const index = await call("/");
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(await index.text(), /<!doctype html>/);
    const leak = await call("/secret.env");
    assert.equal(leak.status, 404, "a non-asset extension in the root is still not servable");
  } finally {
    await close();
    d.store.close();
  }
});

test("23.7: /api/performance serves only the prebuilt snapshot, behind the gate", async () => {
  const bare = deps();
  try {
    const cookie = await directCookie(bare);
    assert.equal((await handleRequest(bare, directGet("/api/performance", cookie))).status, 404);
  } finally {
    bare.store.close();
  }

  let builds = 0;
  const performanceSnapshot: { current: unknown } = { current: null };
  const d = deps({ performanceSnapshot });
  try {
    assert.equal((await handleRequest(d, directGet("/api/performance", ""))).status, 401);
    const cookie = await directCookie(d);
    assert.equal(
      (await handleRequest(d, directGet("/api/performance", cookie))).status,
      503,
      "before the first heartbeat there is nothing to serve, and nothing is computed to fill the gap",
    );
    const post = directGet("/api/performance", cookie);
    post.method = "POST";
    assert.equal((await handleRequest(d, post)).status, 405);

    // The heartbeat sets the value; requests only read it.
    Object.defineProperty(performanceSnapshot, "current", {
      get: () => ({ capturedAtMs: 7, headline: { totalPnlQuote: 1 } }),
      set: () => {
        builds += 1;
      },
      configurable: true,
    });
    const res = await handleRequest(d, directGet("/api/performance", cookie));
    assert.equal(res.status, 200);
    assert.deepEqual(responseJson(res), { capturedAtMs: 7, headline: { totalPnlQuote: 1 } });
    await handleRequest(d, directGet("/api/performance", cookie));
    assert.equal(builds, 0, "a request never assigns or rebuilds the snapshot");
  } finally {
    d.store.close();
  }
});

// ---- 24.1: orders and cycles -------------------------------------------------

test("24.1: /api/orders and /api/cycles are behind the session gate", async () => {
  const d = deps({ config: configFixture({ symbol: "BTCUSDT" }) });
  try {
    for (const path of ["/api/orders", "/api/cycles"]) {
      assert.equal((await handleRequest(d, directGet(path, ""))).status, 401, `${path} needs a session`);
    }
  } finally {
    d.store.close();
  }
});

test("24.1: /api/orders serves only the running symbol's open orders, allow-listed", async () => {
  const d = deps({ config: configFixture({ symbol: "BTCUSDT" }) });
  try {
    d.store.recordPendingNew({
      clientOrderId: "g1_B_L2_x",
      symbol: "BTCUSDT",
      side: "BUY",
      generation: 1,
      level: 2,
      price: "75000.00",
      origQty: "0.00016",
      now: 1_000,
    });
    d.store.recordPendingNew({
      clientOrderId: "g1_B_L2_other",
      symbol: "ETHUSDT",
      side: "BUY",
      generation: 1,
      level: 2,
      price: "3000.00",
      origQty: "0.01",
      now: 1_000,
    });
    const cookie = await directCookie(d);
    const body = responseJson(await handleRequest(d, directGet("/api/orders", cookie)));
    assert.equal(body["symbol"], "BTCUSDT");
    assert.equal(body["currentGeneration"], 1, "defaults to generation 1 when meta is unset");
    d.store.setMeta("generation", "3");
    const later = responseJson(await handleRequest(d, directGet("/api/orders", cookie)));
    assert.equal(later["currentGeneration"], 3, "the engine's current generation is reported");
    assert.equal(body["orders"].length, 1, "another symbol's orders are not listed");
    assert.deepEqual(Object.keys(body["orders"][0]).sort(), [
      "clientOrderId",
      "createdAt",
      "executedQty",
      "generation",
      "level",
      "origQty",
      "price",
      "side",
      "status",
    ]);
    assert.equal(body["orders"][0]["price"], "75000.00");
  } finally {
    d.store.close();
  }
});

test("24.1: /api/cycles is scoped like the performance snapshot, newest first, capped and allow-listed", async () => {
  const d = deps({ config: configFixture({ symbol: "BTCUSDT", useTestnet: true, shadowMode: false }) });
  const cycle = (over: Record<string, unknown>) =>
    d.store.recordCycle({
      symbol: "BTCUSDT",
      environment: "testnet",
      generation: 1,
      level: 1,
      qty: "0.001",
      buyClientOrderId: `b${String(over["closedAt"])}${String(over["symbol"] ?? "")}${String(over["environment"] ?? "")}`,
      sellClientOrderId: `s${String(over["closedAt"])}${String(over["symbol"] ?? "")}${String(over["environment"] ?? "")}`,
      buyQuote: 50,
      sellQuote: 51,
      feeQuote: 0.1,
      pnlQuote: 0.9,
      unvalued: 0,
      closedAt: 0,
      ...over,
    } as Parameters<GridStore["recordCycle"]>[0]);
  try {
    cycle({ closedAt: 10 });
    cycle({ closedAt: 20, unvalued: 1 });
    cycle({ closedAt: 30, symbol: "ETHUSDT" });
    cycle({ closedAt: 40, environment: "live" });
    const cookie = await directCookie(d);
    const body = responseJson(await handleRequest(d, directGet("/api/cycles", cookie)));
    const closed = body["cycles"].map((c: { closedAt: number }) => c.closedAt);
    assert.deepEqual(closed, [20, 10], "only this symbol and environment, newest first");
    assert.equal(body["cycles"][0]["unvalued"], true, "an unvalued cycle is flagged, not passed as ordinary");
    assert.equal(body["cycles"][1]["unvalued"], false);
    assert.deepEqual(Object.keys(body["cycles"][0]).sort(), [
      "buyQuote",
      "closedAt",
      "feeQuote",
      "generation",
      "id",
      "level",
      "pnlQuote",
      "qty",
      "sellQuote",
      "unvalued",
    ]);
    assert.equal(body["cap"], MAX_CYCLES_PER_RESPONSE);
    const one = responseJson(await handleRequest(d, directGet("/api/cycles?limit=1", cookie)));
    assert.deepEqual(
      one["cycles"].map((c: { closedAt: number }) => c.closedAt),
      [20],
      "limit keeps the newest",
    );
    const huge = await handleRequest(d, directGet("/api/cycles?limit=99999", cookie));
    assert.equal(huge.status, 200);
  } finally {
    d.store.close();
  }
});

test("24.1: orders and cycles answer 404 when the server has no running config", async () => {
  const d = deps();
  try {
    const cookie = await directCookie(d);
    assert.equal((await handleRequest(d, directGet("/api/orders", cookie))).status, 404);
    assert.equal((await handleRequest(d, directGet("/api/cycles", cookie))).status, 404);
  } finally {
    d.store.close();
  }
});

// ---- 24.2: backtest read endpoint and control body contract -----------------

test("24.2: /api/backtest serves the job state by allow-list and never starts one", async () => {
  const snapshot: { current: import("./backtestPreview.js").BacktestState } = { current: { state: "idle" } };
  const d = deps({ backtestSnapshot: snapshot });
  try {
    const cookie = await directCookie(d);
    assert.deepEqual(responseJson(await handleRequest(d, directGet("/api/backtest", cookie))), {
      state: "idle",
    });
    snapshot.current = {
      state: "done",
      startedAtMs: 1,
      finishedAtMs: 2,
      days: 7,
      overrides: { numGrids: 8, ...({ smuggled: 1 } as Record<string, number>) },
      summary: {
        days: 7,
        cycles: 3,
        netQuote: 0.5,
        feeQuote: 0.01,
        worstDrawdownQuote: -1,
        outOfRangePct: 0,
        gateRedPct: 5,
        halted: false,
        haltReason: null,
        ...({ secret: "x" } as unknown as Record<string, never>),
      },
    };
    const body = responseJson(await handleRequest(d, directGet("/api/backtest", cookie)));
    assert.deepEqual(body["overrides"], { numGrids: 8 }, "only grid fields leave");
    assert.equal(body["summary"]["secret"], undefined, "summary is allow-listed");
    assert.equal(body["summary"]["cycles"], 3);
    assert.equal((await handleRequest(d, directGet("/api/backtest", ""))).status, 401);
  } finally {
    d.store.close();
  }
  const none = deps();
  try {
    const cookie = await directCookie(none);
    assert.equal((await handleRequest(none, directGet("/api/backtest", cookie))).status, 404);
  } finally {
    none.store.close();
  }
});

test("a control body that arrives as a JSON string, not an object, is rejected (why Run screening never worked)", async () => {
  const d = deps({ control: {} as unknown as WebServerDeps["control"] });
  const server = await serve(d);
  try {
    const cookie = await loginCookie(server.call);
    const post = (body: string) =>
      server.call("/api/control/screen", {
        method: "POST",
        headers: { ...csrf, cookie, "content-type": "application/json" },
        body,
      });
    // What the page used to send: api() re-encoded an already-encoded "{}".
    assert.equal((await post(JSON.stringify(JSON.stringify({})))).status, 400);
  } finally {
    await server.close();
    d.store.close();
  }
});

test("Amendment 2026-09-27c: /api/market serves the in-memory candle ring, allow-listed, behind the gate", async () => {
  const bare = deps({ config: configFixture() });
  try {
    const cookie = await directCookie(bare);
    assert.equal((await handleRequest(bare, directGet("/api/market", cookie))).status, 404, "not wired: 404");
  } finally {
    bare.store.close();
  }

  const candles = Array.from({ length: MARKET_CANDLES + 40 }, (_, i) => ({
    openTime: i * 60_000,
    open: 1,
    high: 2,
    low: 0.5,
    close: 8 + i / 1000,
    secret: "never leaves",
  }));
  let reads = 0;
  const d = deps({ config: configFixture(), market: () => ((reads += 1), { candles }) });
  try {
    assert.equal((await handleRequest(d, directGet("/api/market", ""))).status, 401);
    assert.equal(reads, 0, "an unauthenticated request never reads the ring");
    const cookie = await directCookie(d);
    const post = directGet("/api/market", cookie);
    post.method = "POST";
    assert.equal((await handleRequest(d, post)).status, 405);
    const res = await handleRequest(d, directGet("/api/market", cookie));
    assert.equal(res.status, 200);
    const body = responseJson(res);
    assert.deepEqual(Object.keys(body).sort(), ["candles", "symbol"]);
    assert.equal(body["symbol"], configFixture().symbol);
    assert.equal(body["candles"].length, MARKET_CANDLES, "six hours at most");
    assert.deepEqual(body["candles"][MARKET_CANDLES - 1], [
      (MARKET_CANDLES + 39) * 60_000,
      8 + (MARKET_CANDLES + 39) / 1000,
    ]);
    assert.ok(!String(res.body).includes("never leaves"), "only openTime and close leave");
  } finally {
    d.store.close();
  }
});
