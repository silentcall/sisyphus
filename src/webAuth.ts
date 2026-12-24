// Web control authentication (BUILD_SPEC.md 21.3, step 41).
//
// This guards a control plane for capital that 21.1 puts on the public
// internet. The threat model is not "a careless user" — it is an unattended
// endpoint that can move money, so every check here is deliberately
// pessimistic:
//
//   - the shared token is compared in constant time, on digests, so neither
//     its bytes nor its length leak through timing;
//   - the session id lives in the cookie only; the DB stores its SHA-256, so
//     a leaked database (or a backup, or a pasted query result) yields no
//     usable session;
//   - failed logins are rate-limited and then locked out per IP, because
//     brute force against a single shared token is the biggest new risk;
//   - every successful login fires a Telegram alert with the source IP. A
//     stolen token is only ever caught because the operator finds out someone
//     used it. That alert is the tripwire, not a nicety.
//
// The token is never logged, never written to the DB, and never included in
// an error message or an HTTP response.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { GridStore } from "./state.js";

export const SESSION_COOKIE = "sisyphus_session";

/** Only the digest is persisted. Version the key so a future hash/domain
 *  change cannot be mistaken for an ordinary token rotation. */
export const CONTROL_TOKEN_HASH_META = "webControlTokenHashV1";
const CONTROL_TOKEN_HASH_DOMAIN = "sisyphus:web-control-token:v1\0";

/** 21.3: short TTL, sliding on activity. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** 21.3: 5 attempts, then a 15-minute lockout, per IP. */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;
/** Failures older than this stop counting toward the lockout. */
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/** Distinct addresses one session records before it stops writing and alerting
 *  per new address. Roaming between a handful is normal (happy-eyeballs,
 *  LAN/Tailscale, a phone changing networks); unbounded roaming is not. */
export const MAX_SESSION_IPS = 8;

/** `openssl rand -hex 32` is 64 characters. Anything shorter than this is a
 *  passphrase someone typed, and this endpoint is reachable from the
 *  internet — refuse it at startup rather than discover it in an incident. */
export const MIN_TOKEN_LENGTH = 32;

/** Repetition can satisfy a character count without providing comparable
 *  search space. Eight distinct characters rejects simple repeated phrases,
 *  while leaving ample headroom for the documented 64-character hex token. */
export const MIN_TOKEN_DISTINCT_CHARS = 8;

/** 21.3: CSRF defence, alongside SameSite=Strict. A cross-origin form POST
 *  cannot set a custom header without a preflight this server never allows. */
export const CSRF_HEADER = "x-requested-with";
export const CSRF_HEADER_VALUE = "sisyphus-web";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function controlTokenHash(token: string): string {
  return createHash("sha256").update(CONTROL_TOKEN_HASH_DOMAIN, "utf8").update(token, "utf8").digest("hex");
}

export interface ControlTokenSyncResult {
  initialized: boolean;
  rotated: boolean;
  revoked: number;
}

/**
 * Bind bearer sessions to the currently configured shared token.
 *
 * The caller runs after the process-wide database lock is acquired, so two
 * engine startups cannot enter this transition concurrently. The SQLite
 * transaction is still essential: revocation and digest replacement either
 * both commit or both roll back after a crash/write failure.
 *
 * This deliberately emits nothing. In particular, the persisted digest must
 * never enter an event, log record, diagnostic, status model or HTTP body.
 */
export function synchronizeControlToken(store: GridStore, token: string | null): ControlTokenSyncResult {
  return store.transaction(() => {
    const previous = store.getMeta(CONTROL_TOKEN_HASH_META);

    if (token === null) {
      const revoked = store.revokeAllWebSessions();
      store.deleteMeta(CONTROL_TOKEN_HASH_META);
      return { initialized: false, rotated: previous !== undefined, revoked };
    }

    const active = controlTokenHash(token);
    if (previous === undefined) {
      store.setMeta(CONTROL_TOKEN_HASH_META, active);
      return { initialized: true, rotated: false, revoked: 0 };
    }
    if (previous === active) return { initialized: false, rotated: false, revoked: 0 };

    const revoked = store.revokeAllWebSessions();
    store.setMeta(CONTROL_TOKEN_HASH_META, active);
    return { initialized: false, rotated: true, revoked };
  });
}

/**
 * Constant-time equality. Both sides are hashed first so the comparison is
 * over equal-length digests: timingSafeEqual throws on a length mismatch, and
 * branching on length would itself leak how long the secret is.
 */
export function secretsMatch(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

/** Startup validation for WEB_CONTROL_TOKEN. Errors quote the requirement,
 *  never the value. */
export function validateControlToken(token: string | undefined): string {
  if (token === undefined || token === "") {
    throw new Error(
      "WEB_CONTROL_TOKEN is not set — the web control UI cannot start without it. " +
        "Generate one with: openssl rand -hex 32",
    );
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `WEB_CONTROL_TOKEN is too short (${token.length} chars, minimum ${MIN_TOKEN_LENGTH}) — ` +
        "this endpoint is reachable from the internet. Generate one with: openssl rand -hex 32",
    );
  }
  if (new Set(token).size < MIN_TOKEN_DISTINCT_CHARS) {
    throw new Error(
      `WEB_CONTROL_TOKEN must contain at least ${MIN_TOKEN_DISTINCT_CHARS} distinct characters — ` +
        "repeated text does not provide enough entropy. Generate one with: openssl rand -hex 32",
    );
  }
  return token;
}

/** Cookie header parser. Values are returned raw; callers treat them as
 *  untrusted input (a session id that is not in the store simply fails). */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === "" || Object.hasOwn(out, name)) continue; // first wins: no override by a later duplicate
    out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Set-Cookie value. `Secure` is on by default even though TLS terminates at
 * the reverse proxy (21.2) — the browser must refuse to send this over plain
 * HTTP regardless of what the proxy is doing. It is only disabled for local
 * testing over http.
 */
export function sessionCookie(
  sessionId: string,
  opts: { maxAgeSec?: number; secure?: boolean } = {},
): string {
  const parts = [
    `${SESSION_COOKIE}=${sessionId}`,
    "HttpOnly", // never readable from JS: an XSS bug must not yield the session
    "SameSite=Strict", // no cross-site request carries this cookie at all
    "Path=/",
    `Max-Age=${opts.maxAgeSec ?? Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (opts.secure !== false) parts.push("Secure");
  return parts.join("; ");
}

export function clearedSessionCookie(opts: { secure?: boolean } = {}): string {
  const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
  if (opts.secure !== false) parts.push("Secure");
  return parts.join("; ");
}

/** 21.3: a state-changing request must carry the custom header. */
export function hasCsrfHeader(headers: Record<string, string | string[] | undefined>): boolean {
  const raw = headers[CSRF_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === CSRF_HEADER_VALUE;
}

// ---------------------------------------------------------------------------
// Login rate limiting / lockout (in-memory, per IP)
// ---------------------------------------------------------------------------

interface AttemptRecord {
  failures: number[];
  lockedUntil: number;
}

export interface LockoutState {
  locked: boolean;
  /** Milliseconds until the lockout expires; 0 when not locked. */
  retryAfterMs: number;
  failuresInWindow: number;
}

/**
 * Per-IP failure counter. In-memory on purpose: a restart clearing it is
 * acceptable (the proxy-level limiter in 21.3a is the independent second
 * defence), and persisting it would let an attacker fill the DB with junk
 * rows from spoofed source addresses.
 */
export class LoginLimiter {
  readonly #byIp = new Map<string, AttemptRecord>();
  readonly #maxAttempts: number;
  readonly #lockoutMs: number;
  readonly #windowMs: number;
  /** Bound on distinct tracked IPs, so a spoofed-source flood cannot grow
   *  this map without limit. Oldest entries are evicted first. */
  readonly #maxTrackedIps: number;

  constructor(
    opts: { maxAttempts?: number; lockoutMs?: number; windowMs?: number; maxTrackedIps?: number } = {},
  ) {
    this.#maxAttempts = opts.maxAttempts ?? MAX_FAILED_ATTEMPTS;
    this.#lockoutMs = opts.lockoutMs ?? LOCKOUT_MS;
    this.#windowMs = opts.windowMs ?? ATTEMPT_WINDOW_MS;
    this.#maxTrackedIps = opts.maxTrackedIps ?? 10_000;
  }

  check(ip: string, nowMs: number): LockoutState {
    const rec = this.#byIp.get(ip);
    if (rec === undefined) return { locked: false, retryAfterMs: 0, failuresInWindow: 0 };
    if (rec.lockedUntil > nowMs) {
      return { locked: true, retryAfterMs: rec.lockedUntil - nowMs, failuresInWindow: rec.failures.length };
    }
    const inWindow = rec.failures.filter((t) => t > nowMs - this.#windowMs);
    return { locked: false, retryAfterMs: 0, failuresInWindow: inWindow.length };
  }

  /** Records a failure and returns the resulting state (locked when the
   *  failure that just happened crossed the threshold). */
  recordFailure(ip: string, nowMs: number): LockoutState {
    this.#evictIfNeeded(nowMs);
    const rec = this.#byIp.get(ip) ?? { failures: [], lockedUntil: 0 };
    rec.failures = [...rec.failures.filter((t) => t > nowMs - this.#windowMs), nowMs];
    if (rec.failures.length >= this.#maxAttempts) {
      rec.lockedUntil = nowMs + this.#lockoutMs;
      rec.failures = []; // the lockout replaces the count; it restarts clean after
    }
    this.#byIp.set(ip, rec);
    return this.check(ip, nowMs);
  }

  /** A successful login clears that IP's history. */
  reset(ip: string): void {
    this.#byIp.delete(ip);
  }

  get trackedIps(): number {
    return this.#byIp.size;
  }

  #evictIfNeeded(nowMs: number): void {
    if (this.#byIp.size < this.#maxTrackedIps) return;
    for (const [ip, rec] of this.#byIp) {
      const stale = rec.lockedUntil <= nowMs && rec.failures.every((t) => t <= nowMs - this.#windowMs);
      if (stale) this.#byIp.delete(ip);
    }
    // Still full of live records: drop the oldest insertion to stay bounded.
    if (this.#byIp.size >= this.#maxTrackedIps) {
      const oldest = this.#byIp.keys().next();
      if (!oldest.done) this.#byIp.delete(oldest.value);
    }
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface WebAuthDeps {
  store: GridStore;
  /** The validated WEB_CONTROL_TOKEN. Never logged, never persisted. */
  token: string;
  /** Telegram delivery; 21.3's login tripwire. Failure to deliver must not
   *  fail the login — but it is recorded either way in the events table. */
  alert: (text: string) => Promise<boolean>;
  now?: () => number;
  ttlMs?: number;
  limiter?: LoginLimiter;
}

export type TokenRefusal =
  { ok: false; reason: "locked"; retryAfterMs: number } | { ok: false; reason: "bad-token" };
export type VerifyResult = { ok: true } | TokenRefusal;
export type LoginResult = { ok: true; sessionId: string; expiresAtMs: number } | TokenRefusal;

export interface Session {
  hashedId: string;
  ip: string;
  createdAtMs: number;
  lastSeenAtMs: number;
}

export class WebAuth {
  readonly #store: GridStore;
  readonly #token: string;
  readonly #alert: (text: string) => Promise<boolean>;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #limiter: LoginLimiter;

  constructor(deps: WebAuthDeps) {
    this.#store = deps.store;
    this.#token = deps.token;
    this.#alert = deps.alert;
    this.#now = deps.now ?? Date.now;
    this.#ttlMs = deps.ttlMs ?? SESSION_TTL_MS;
    this.#limiter = deps.limiter ?? new LoginLimiter();
  }

  get limiter(): LoginLimiter {
    return this.#limiter;
  }

  /**
   * Fire-and-forget alert. A rejection here must never escape: an unhandled
   * rejection from a Telegram outage would take down the process that is
   * holding live orders. The failure is recorded instead, so a missing
   * tripwire alert is still visible in the event log.
   */
  #alertQuietly(text: string): void {
    void this.#alert(text).catch((e: unknown) => {
      this.#store.addEvent("web-auth", `alert delivery failed: ${(e as Error).message}`, this.#now());
    });
  }

  /**
   * Exchange the shared token for a session. The lockout is checked BEFORE
   * the token comparison, so a locked-out IP learns nothing about whether its
   * guess was right.
   */
  async login(presentedToken: string, ip: string): Promise<LoginResult> {
    const now = this.#now();
    const checked = this.verify(presentedToken, ip, "login");
    if (!checked.ok) return checked;
    const sessionId = randomBytes(32).toString("hex");
    this.#store.addWebSession(sha256Hex(sessionId), ip, now);
    this.#store.pruneWebSessions(now - this.#ttlMs);
    this.#store.addEvent("web-auth", `login from ${ip}`, now);
    // 21.3's tripwire. Deliberately not awaited into the failure path: a
    // Telegram outage must not lock the operator out of their own bot.
    this.#alertQuietly(`web UI: login from ${ip} at ${new Date(now).toISOString()}`);
    return { ok: true, sessionId, expiresAtMs: now + this.#ttlMs };
  }

  /** Checks the token, with the same lockout for a sign-in and for a sensitive action:
   *  a stolen session must not get unlimited guesses at the token. */
  verify(presentedToken: string, ip: string, what: string): VerifyResult {
    const now = this.#now();
    const state = this.#limiter.check(ip, now);
    if (state.locked) {
      // `lockedUntil` in the limiter already records that this lockout was
      // announced at onset. Staying silent here makes the lockout a write
      // barrier too: an unauthenticated client cannot grow the trading DB by
      // continuing to send guesses during the cooldown.
      return { ok: false, reason: "locked", retryAfterMs: state.retryAfterMs };
    }

    if (!secretsMatch(presentedToken, this.#token)) {
      const after = this.#limiter.recordFailure(ip, now);
      this.#store.addEvent(
        "web-auth",
        `failed ${what} from ${ip}` + (after.locked ? " — IP now locked out" : ""),
        now,
      );
      // A newly triggered lockout is worth waking the operator for: it means
      // someone is guessing at the token.
      if (after.locked) {
        this.#alertQuietly(
          `web UI: ${MAX_FAILED_ATTEMPTS} failed logins from ${ip} — that IP is locked out for ` +
            `${Math.round(LOCKOUT_MS / 60000)} minutes. If this is not you, rotate WEB_CONTROL_TOKEN now.`,
        );
      }
      return { ok: false, reason: "bad-token" };
    }

    this.#limiter.reset(ip);
    return { ok: true };
  }

  /**
   * Validate a request's cookie. Returns null for missing, unknown, or
   * expired sessions — the caller cannot tell those apart, and neither can a
   * client. Activity slides the TTL (21.3).
   */
  authenticate(cookieHeader: string | undefined, requestIp: string): Session | null {
    const raw = parseCookies(cookieHeader)[SESSION_COOKIE];
    if (raw === undefined || raw === "") return null;
    const hashedId = sha256Hex(raw);
    const row = this.#store.getWebSession(hashedId);
    if (row === undefined) return null;
    const now = this.#now();
    if (row.lastSeenAt <= now - this.#ttlMs) {
      this.#store.deleteWebSession(hashedId);
      return null;
    }
    if (!this.#store.hasWebSessionIp(hashedId, requestIp)) {
      // A session may legitimately alternate between multiple addresses
      // (IPv4/IPv6 happy-eyeballs, LAN/Tailscale). Alert once for each newly
      // observed address instead of once for every transition between them.
      //
      // Bounded, because "newly observed" is attacker- and churn-controlled:
      // rotating IPv6 privacy addresses, mobile CGNAT, or a client that can
      // influence the address we derive would otherwise write a row, an event
      // and a Telegram alert on EVERY request, without limit. Past the cap the
      // session keeps working (the operator must not be locked out of their
      // own bot) but stops costing a write and an alert per request.
      const known = this.#store.countWebSessionIps(hashedId);
      if (known < MAX_SESSION_IPS) {
        this.#store.addWebSessionIp(hashedId, requestIp, now);
        this.#store.updateWebSessionIp(hashedId, requestIp);
        this.#store.addEvent("web-auth", `session IP changed from ${row.ip} to ${requestIp}`, now);
        this.#alertQuietly(
          `web UI: session IP changed from ${row.ip} to ${requestIp} at ${new Date(now).toISOString()} — ` +
            "if this was not you, rotate WEB_CONTROL_TOKEN and revoke web sessions now.",
        );
        if (known + 1 === MAX_SESSION_IPS) {
          this.#store.addEvent(
            "web-auth",
            `session has now been seen from ${MAX_SESSION_IPS} addresses; further changes will not be reported individually`,
            now,
          );
          this.#alertQuietly(
            `web UI: this session has been seen from ${MAX_SESSION_IPS} different addresses — ` +
              "further address changes will NOT be alerted. If this was not you, rotate " +
              "WEB_CONTROL_TOKEN and revoke web sessions now.",
          );
        }
      }
    }
    this.#store.touchWebSession(hashedId, now);
    return { hashedId, ip: requestIp, createdAtMs: row.createdAt, lastSeenAtMs: now };
  }

  logout(cookieHeader: string | undefined): void {
    const raw = parseCookies(cookieHeader)[SESSION_COOKIE];
    if (raw === undefined || raw === "") return;
    const hashedId = sha256Hex(raw);
    if (this.#store.getWebSession(hashedId) !== undefined) {
      this.#store.deleteWebSession(hashedId);
      this.#store.addEvent("web-auth", "logout", this.#now());
    }
  }

  /** Drop every session — used when the token is rotated or the operator
   *  wants everyone out. */
  revokeAll(): number {
    const n = this.#store.pruneWebSessions(this.#now() + 1);
    if (n > 0) this.#store.addEvent("web-auth", `revoked ${n} session(s)`, this.#now());
    return n;
  }
}
