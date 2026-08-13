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
  SECURITY_HEADERS,
  type WebServerDeps,
} from "./webServer.js";
import {
  CONTROL_TOKEN_HASH_META,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE,
  synchronizeControlToken,
  WebAuth,
} from "./webAuth.js";
import { GridStore } from "./state.js";
import { ActionLimiter, ConfirmStore, type ControlDeps } from "./webControl.js";
import type { DashboardModel } from "./ui.js";
import type { IncomingMessage } from "node:http";
import { rangeMarginViolation, synchronizeControlTokenAtStartup } from "./index.js";
import { FileLogger } from "./logger.js";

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
  const p = statusPayload(model(), "halting");
  assert.equal(p["phase"], "halting");
  assert.equal(p["symbol"], "LINKUSDT");
  assert.deepEqual(p["gate"], { green: true, reasons: [] });
  assert.ok(!Object.hasOwn(p, "killArmed"), "a local TTY arming state means nothing over HTTP");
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

test("the report route is session-gated, GET-only, and absent when unwired", async () => {
  // Omitted dep = 404 rather than a half-wired route that throws.
  const bare = deps();
  const b = await serve(bare);
  try {
    const cookie = await loginCookie(b.call);
    assert.equal((await b.call("/api/report", { headers: { cookie } })).status, 404);
  } finally {
    await b.close();
    bare.store.close();
  }

  let calls = 0;
  const d = deps({
    report: () => {
      calls += 1;
      return "GridBot report — TESTNET LINKUSDT";
    },
  });
  const { call, close } = await serve(d);
  try {
    assert.equal((await call("/api/report")).status, 401, "a session is required");
    assert.equal(calls, 0, "an unauthenticated request must not run the query");

    const cookie = await loginCookie(call);
    assert.equal((await call("/api/report", { method: "POST", headers: { ...csrf, cookie } })).status, 405);

    const res = await call("/api/report", { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.match(((await res.json()) as { text: string }).text, /GridBot report/);
  } finally {
    await close();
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
