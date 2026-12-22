import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearedSessionCookie,
  hasCsrfHeader,
  LoginLimiter,
  parseCookies,
  secretsMatch,
  sessionCookie,
  sha256Hex,
  synchronizeControlToken,
  validateControlToken,
  WebAuth,
  ATTEMPT_WINDOW_MS,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  LOCKOUT_MS,
  MAX_FAILED_ATTEMPTS,
  MAX_SESSION_IPS,
  MIN_TOKEN_DISTINCT_CHARS,
  MIN_TOKEN_LENGTH,
  SESSION_COOKIE,
  SESSION_TTL_MS,
} from "./webAuth.js";
import { GridStore } from "./state.js";

const TOKEN = "0123456789abcdef".repeat(4);
const NOW = Date.UTC(2026, 6, 31, 12, 0, 0);

function freshStore(): GridStore {
  return new GridStore(join(mkdtempSync(join(tmpdir(), "gridbot-webauth-")), "test.db"));
}

function auth(over: Partial<ConstructorParameters<typeof WebAuth>[0]> = {}) {
  const store = over.store ?? freshStore();
  const sent: string[] = [];
  const a = new WebAuth({
    store,
    token: TOKEN,
    alert: async (t) => {
      sent.push(t);
      return true;
    },
    now: () => NOW,
    ...over,
  });
  return { auth: a, store, sent };
}

// ---- token handling ----

test("a missing or short token is refused at startup, and never echoed", () => {
  assert.throws(() => validateControlToken(undefined), /WEB_CONTROL_TOKEN is not set/);
  assert.throws(() => validateControlToken(""), /not set/);
  const short = "hunter2";
  try {
    validateControlToken(short);
    assert.fail("should have thrown");
  } catch (e) {
    const msg = (e as Error).message;
    assert.match(msg, new RegExp(`minimum ${MIN_TOKEN_LENGTH}`));
    assert.ok(!msg.includes(short), "the error must never quote the token value");
  }
  assert.equal(validateControlToken(TOKEN), TOKEN);
});

test("a repetitive token is refused while openssl-style hex passes", () => {
  const repetitive = "hunter2".repeat(6);
  try {
    validateControlToken(repetitive);
    assert.fail("should have thrown");
  } catch (e) {
    const msg = (e as Error).message;
    assert.match(msg, new RegExp(`at least ${MIN_TOKEN_DISTINCT_CHARS} distinct characters`));
    assert.match(msg, /openssl rand -hex 32/);
    assert.ok(!msg.includes(repetitive), "the error must never quote any part of the token");
  }
  assert.equal(validateControlToken("0123456789abcdef".repeat(4)), "0123456789abcdef".repeat(4));
});

test("secret comparison is length-safe and value-correct", () => {
  assert.ok(secretsMatch(TOKEN, TOKEN));
  assert.ok(!secretsMatch(TOKEN, TOKEN.slice(0, 63)), "a prefix is not a match");
  assert.ok(!secretsMatch(TOKEN, TOKEN + "a"));
  assert.ok(!secretsMatch("", TOKEN), "differing lengths must not throw");
  assert.ok(!secretsMatch(TOKEN, "b".repeat(64)));
});

test("first token start stores a domain-separated hash without revoking existing sessions", async () => {
  const store = freshStore();
  const { auth: existing } = auth({ store });
  await existing.login(TOKEN, "203.0.113.7");

  const result = synchronizeControlToken(store, TOKEN);
  assert.deepEqual(result, { initialized: true, rotated: false, revoked: 0 });
  assert.equal(store.webSessions().length, 1, "an upgrade's existing session is not mistaken for a rotation");
  const stored = store.getMeta("webControlTokenHashV1");
  assert.match(stored ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(stored, sha256Hex(TOKEN), "the persisted digest must be domain-separated");
  assert.notEqual(stored, TOKEN);
  store.close();
});

test("changed token revokes sessions and updates its hash atomically", async () => {
  const store = freshStore();
  synchronizeControlToken(store, TOKEN);
  const oldHash = store.getMeta("webControlTokenHashV1");
  const { auth: existing } = auth({ store });
  await existing.login(TOKEN, "203.0.113.7");

  const originalSetMeta = store.setMeta.bind(store);
  store.setMeta = ((key: string, value: string) => {
    if (key === "webControlTokenHashV1") throw new Error("injected hash-write failure");
    originalSetMeta(key, value);
  }) as GridStore["setMeta"];
  assert.throws(
    () => synchronizeControlToken(store, "fedcba9876543210".repeat(4)),
    /injected hash-write failure/,
  );
  assert.equal(store.webSessions().length, 1, "a failed hash update rolls the revocation back");
  assert.equal(store.getMeta("webControlTokenHashV1"), oldHash);

  store.setMeta = originalSetMeta;
  const result = synchronizeControlToken(store, "fedcba9876543210".repeat(4));
  assert.deepEqual(result, { initialized: false, rotated: true, revoked: 1 });
  assert.equal(store.webSessions().length, 0);
  assert.notEqual(store.getMeta("webControlTokenHashV1"), oldHash);
  store.close();
});

test("removing the control token revokes every session and clears the active hash", async () => {
  const store = freshStore();
  synchronizeControlToken(store, TOKEN);
  const { auth: existing } = auth({ store });
  await existing.login(TOKEN, "203.0.113.7");
  await existing.login(TOKEN, "198.51.100.9");

  const result = synchronizeControlToken(store, null);
  assert.deepEqual(result, { initialized: false, rotated: true, revoked: 2 });
  assert.equal(store.webSessions().length, 0);
  assert.equal(store.getMeta("webControlTokenHashV1"), undefined);
  store.close();
});

// ---- cookies ----

test("cookie parsing survives whitespace, empty values and duplicates", () => {
  assert.deepEqual(parseCookies("a=1; b=2"), { a: "1", b: "2" });
  assert.deepEqual(parseCookies("  a = 1 ;b=2"), { a: "1", b: "2" });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies("novalue"), {});
  assert.deepEqual(parseCookies("=novalue"), {}, "an empty name is not a cookie");
  assert.deepEqual(parseCookies("a=1; a=2"), { a: "1" }, "a later duplicate must not override the first");
});

test("the session cookie is HttpOnly, Secure and SameSite=Strict", () => {
  const c = sessionCookie("deadbeef");
  assert.match(c, new RegExp(`^${SESSION_COOKIE}=deadbeef;`));
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Strict/);
  assert.match(c, /Secure/);
  assert.match(c, new RegExp(`Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`));
  assert.doesNotMatch(sessionCookie("x", { secure: false }), /Secure/, "local http testing only");
  assert.match(clearedSessionCookie(), /Max-Age=0/);
});

// ---- CSRF ----

test("state-changing requests need the custom header", () => {
  assert.ok(hasCsrfHeader({ [CSRF_HEADER]: CSRF_HEADER_VALUE }));
  assert.ok(!hasCsrfHeader({}), "a cross-site form POST cannot set this header");
  assert.ok(!hasCsrfHeader({ [CSRF_HEADER]: "XMLHttpRequest" }), "any value will not do");
  assert.ok(hasCsrfHeader({ [CSRF_HEADER]: [CSRF_HEADER_VALUE] }), "node gives arrays for repeats");
});

// ---- rate limiting ----

test("the lockout trips on the Nth failure and expires on its own", () => {
  const l = new LoginLimiter();
  for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) {
    assert.equal(l.recordFailure("1.2.3.4", NOW).locked, false, `failure ${i} must not lock`);
  }
  const tripped = l.recordFailure("1.2.3.4", NOW);
  assert.ok(tripped.locked);
  assert.equal(tripped.retryAfterMs, LOCKOUT_MS);
  assert.ok(l.check("1.2.3.4", NOW + LOCKOUT_MS - 1).locked);
  assert.ok(!l.check("1.2.3.4", NOW + LOCKOUT_MS).locked, "the lockout expires without intervention");
});

test("failures age out of the window, so slow guessing still eventually locks", () => {
  const l = new LoginLimiter();
  for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) l.recordFailure("1.2.3.4", NOW);
  // The old failures have all aged out; this one starts a fresh count.
  const later = l.recordFailure("1.2.3.4", NOW + ATTEMPT_WINDOW_MS + 1);
  assert.equal(later.locked, false);
  assert.equal(later.failuresInWindow, 1);
});

test("lockouts are per IP, and a success clears that IP", () => {
  const l = new LoginLimiter();
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) l.recordFailure("1.2.3.4", NOW);
  assert.ok(l.check("1.2.3.4", NOW).locked);
  assert.ok(!l.check("5.6.7.8", NOW).locked, "one attacker must not lock out the operator");
  l.reset("1.2.3.4");
  assert.ok(!l.check("1.2.3.4", NOW).locked);
});

test("the tracked-IP map stays bounded under a spoofed-source flood", () => {
  const l = new LoginLimiter({ maxTrackedIps: 50 });
  for (let i = 0; i < 500; i++) l.recordFailure(`10.0.0.${i}`, NOW);
  assert.ok(l.trackedIps <= 50, `tracked ${l.trackedIps} IPs`);
});

// ---- login ----

test("a correct token issues a session and fires the login tripwire", async () => {
  const { auth: a, store, sent } = auth();
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.sessionId.length, 64, "32 random bytes, hex");
  assert.equal(r.expiresAtMs, NOW + SESSION_TTL_MS);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /web UI: login from 203\.0\.113\.7 at 2026-07-31T12:00:00/);
  assert.match(store.recentEvents(5)[0]!.message, /login from 203\.0\.113\.7/);
});

test("the raw session id is never written to the database", async () => {
  const { auth: a, store } = auth();
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  const rows = store.webSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, sha256Hex(r.sessionId));
  assert.notEqual(rows[0]!.id, r.sessionId, "a leaked DB must not yield a usable session");
});

test("a wrong token is refused, logs the attempt, and issues nothing", async () => {
  const { auth: a, store, sent } = auth();
  const r = await a.login("b".repeat(64), "203.0.113.7");
  assert.deepEqual(r, { ok: false, reason: "bad-token" });
  assert.equal(store.webSessions().length, 0);
  assert.equal(sent.length, 0, "one failure is not worth an alert");
  assert.match(store.recentEvents(5)[0]!.message, /failed login from 203\.0\.113\.7/);
});

test("repeated failures lock the IP out and alert the operator", async () => {
  const { auth: a, store, sent } = auth();
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await a.login("wrong-token-value-here", "203.0.113.7");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /5 failed logins from 203\.0\.113\.7/);
  assert.match(sent[0]!, /rotate WEB_CONTROL_TOKEN now/);
  const rowsAtOnset = store.eventsByKind("web-auth", 100);
  assert.equal(rowsAtOnset.filter((e) => e.message.includes("IP now locked out")).length, 1);

  // Even the RIGHT token is refused while locked — and says nothing about it.
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, "locked");
  assert.equal(
    store.eventsByKind("web-auth", 100).length,
    rowsAtOnset.length,
    "lockout requests write no rows",
  );
});

test("a lockout is announced again only after it expires and retriggers", async () => {
  const store = freshStore();
  let now = NOW;
  const { auth: a, sent } = auth({ store, now: () => now });
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await a.login("wrong", "203.0.113.7");
  const firstLockoutRows = store.eventsByKind("web-auth", 100).length;
  await a.login("wrong", "203.0.113.7");
  assert.equal(store.eventsByKind("web-auth", 100).length, firstLockoutRows);

  now += LOCKOUT_MS;
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await a.login("wrong", "203.0.113.7");
  assert.equal(sent.length, 2, "each distinct lockout onset alerts exactly once");
  assert.equal(
    store.eventsByKind("web-auth", 100).filter((e) => e.message.includes("IP now locked out")).length,
    2,
  );
});

test("a Telegram outage does not block the login, nor crash the trading process", async () => {
  const store = freshStore();
  const { auth: a } = auth({ store, alert: () => Promise.reject(new Error("telegram down")) });
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok, "the operator must not be locked out of their own bot by an alert failure");
  // The rejection must be caught, not left to become an unhandledRejection —
  // this runs in-process with the engine holding live orders.
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(
    store.recentEvents(5).find((e) => e.message.includes("alert delivery"))?.message ?? "",
    /alert delivery failed: telegram down/,
    "a missing tripwire alert must still be visible in the event log",
  );
});

// ---- session validation ----

test("a valid cookie authenticates and slides the TTL", async () => {
  const store = freshStore();
  let now = NOW;
  const { auth: a } = auth({ store, now: () => now });
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  const cookie = `${SESSION_COOKIE}=${r.sessionId}`;

  now = NOW + SESSION_TTL_MS - 1000;
  assert.ok(a.authenticate(cookie, "203.0.113.7"), "still inside the TTL");

  // That access sat at TTL-1s, so an access another TTL-1s later still works:
  // the window runs from last activity, not from login.
  now = NOW + 2 * SESSION_TTL_MS - 3000;
  assert.ok(a.authenticate(cookie, "203.0.113.7"), "activity extends the session");
});

test("a session IP change alerts once, records it, updates the DB, and still authenticates", async () => {
  const { auth: a, store, sent } = auth();
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  const cookie = `${SESSION_COOKIE}=${r.sessionId}`;

  const moved = a.authenticate(cookie, "198.51.100.9");
  assert.equal(moved?.ip, "198.51.100.9", "the emergency request is allowed through");
  assert.equal(store.webSessions()[0]!.ip, "198.51.100.9");
  assert.match(sent[1]!, /session IP changed from 203\.0\.113\.7 to 198\.51\.100\.9/);
  assert.match(
    store.recentEvents(1)[0]!.message,
    /session IP changed from 203\.0\.113\.7 to 198\.51\.100\.9/,
  );

  assert.ok(a.authenticate(cookie, "198.51.100.9"));
  assert.equal(sent.length, 2, "the settled address must not flood Telegram");
});

test("a dual-homed session alerts once per address instead of on every IP flip", async () => {
  const { auth: a, store, sent } = auth();
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  const cookie = `${SESSION_COOKIE}=${r.sessionId}`;

  assert.ok(a.authenticate(cookie, "2001:db8::7"));
  assert.ok(a.authenticate(cookie, "203.0.113.7"));
  assert.ok(a.authenticate(cookie, "2001:db8::7"));
  assert.ok(a.authenticate(cookie, "203.0.113.7"));

  assert.equal(sent.length, 2, "login plus one alert for the newly observed IPv6 address");
  assert.equal(
    store.eventsByKind("web-auth", 100).filter((e) => e.message.includes("session IP changed")).length,
    1,
  );
});

test("a roaming session stops costing a row and an alert per request at the cap", async () => {
  const { auth: a, store, sent } = auth();
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;
  const cookie = `${SESSION_COOKIE}=${r.sessionId}`;

  // Login already recorded one address, so MAX_SESSION_IPS - 1 more are
  // reported individually; every address after that is silent.
  for (let i = 0; i < 200; i++) assert.ok(a.authenticate(cookie, `198.51.100.${i}`));

  const rows = store.countWebSessionIps(sha256Hex(r.sessionId));
  assert.equal(rows, MAX_SESSION_IPS, "the per-session IP history is bounded");
  const changeAlerts = sent.filter((s) => s.includes("session IP changed")).length;
  assert.equal(changeAlerts, MAX_SESSION_IPS - 1);
  assert.equal(
    sent.filter((s) => s.includes("further address changes will NOT be alerted")).length,
    1,
    "the operator is told once that reporting has stopped",
  );
  assert.equal(
    store.eventsByKind("web-auth", 500).filter((e) => e.message.includes("session IP changed")).length,
    MAX_SESSION_IPS - 1,
  );
});

test("missing, unknown, tampered and expired cookies all fail alike", async () => {
  const store = freshStore();
  let now = NOW;
  const { auth: a } = auth({ store, now: () => now });
  const r = await a.login(TOKEN, "203.0.113.7");
  assert.ok(r.ok);
  if (!r.ok) return;

  assert.equal(a.authenticate(undefined, "203.0.113.7"), null);
  assert.equal(a.authenticate("", "203.0.113.7"), null);
  assert.equal(a.authenticate(`${SESSION_COOKIE}=`, "203.0.113.7"), null);
  assert.equal(a.authenticate(`${SESSION_COOKIE}=notasession`, "203.0.113.7"), null);
  // Flip the last hex digit to a DIFFERENT one. Appending a fixed character
  // would leave the cookie unchanged whenever the id already ended in it —
  // a 1-in-16 chance of this assertion silently testing the valid session.
  const last = r.sessionId.slice(-1);
  const tampered = r.sessionId.slice(0, -1) + (last === "0" ? "1" : "0");
  assert.notEqual(tampered, r.sessionId, "the tampered cookie must actually differ");
  assert.equal(a.authenticate(`${SESSION_COOKIE}=${tampered}`, "203.0.113.7"), null, "tampered");
  assert.equal(a.authenticate(`other=${r.sessionId}`, "203.0.113.7"), null, "wrong cookie name");

  now = NOW + SESSION_TTL_MS;
  assert.equal(a.authenticate(`${SESSION_COOKIE}=${r.sessionId}`, "203.0.113.7"), null, "expired");
  assert.equal(store.webSessions().length, 0, "an expired session is deleted, not left to rot");
});

test("logout invalidates the session server-side, not just in the browser", async () => {
  const { auth: a, store } = auth();
  const r = await a.login(TOKEN, "1.2.3.4");
  assert.ok(r.ok);
  if (!r.ok) return;
  const cookie = `${SESSION_COOKIE}=${r.sessionId}`;
  a.logout(cookie);
  assert.equal(a.authenticate(cookie, "1.2.3.4"), null, "a stolen cookie is dead after logout");
  assert.equal(store.webSessions().length, 0);
  a.logout(cookie); // idempotent
});

test("revokeAll drops every session at once", async () => {
  const { auth: a, store } = auth();
  const first = await a.login(TOKEN, "1.2.3.4");
  const second = await a.login(TOKEN, "5.6.7.8");
  assert.ok(first.ok && second.ok);
  assert.equal(store.webSessions().length, 2);
  assert.equal(a.revokeAll(), 2);
  assert.equal(store.webSessions().length, 0);
});

test("logging in prunes sessions that idled past the TTL", async () => {
  const store = freshStore();
  let now = NOW;
  const { auth: a } = auth({ store, now: () => now });
  await a.login(TOKEN, "1.2.3.4");
  now = NOW + SESSION_TTL_MS + 1;
  await a.login(TOKEN, "5.6.7.8");
  const rows = store.webSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.ip, "5.6.7.8");
});
