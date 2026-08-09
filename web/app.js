// Sisyphus control page (BUILD_SPEC.md 21.7, step 44).
//
// Vanilla JS, no framework, no build step — the page is served as written, so
// what you read here is what runs.
//
// TWO RULES, both from 21.3a, both load-bearing:
//
//   1. Every dynamic value is inserted with textContent. `innerHTML` does not
//      appear in this file. Inputs are operator-only today, but a halt reason
//      or an event message is still text this page did not author, and there
//      is no version of that worth an XSS path into a page that can move
//      money. `el()` below is the only DOM constructor, and it only ever sets
//      textContent.
//   2. Destructive actions go through the server's two-step confirm. The text
//      shown in the dialog is the server's own summary of what it will do —
//      never a restatement written here, which could drift from the truth.

const CSRF = { "X-Requested-With": "sisyphus-web", "Content-Type": "application/json" };
const POLL_MS = 5000;

const $ = (id) => document.getElementById(id);

/** The only DOM constructor in this file, and it cannot set markup. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function show(node, on) {
  node.hidden = !on;
}

function notice(node, message) {
  if (message === null) {
    node.textContent = "";
    show(node, false);
    return;
  }
  node.textContent = message;
  show(node, true);
}

// ---- transport --------------------------------------------------------------

/** Every response shape this page understands: {status, body}. */
async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers: options.method === "POST" ? CSRF : { "X-Requested-With": "sisyphus-web" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin",
  });
  // A body is not guaranteed: a 204, a dropped connection, or an oversized
  // request the server destroyed mid-flight all arrive without parseable JSON.
  let body;
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

// ---- formatting -------------------------------------------------------------

const money = (n) => (typeof n === "number" ? (n >= 0 ? "+" : "") + n.toFixed(2) : "—");
const plain = (n) => (typeof n === "number" ? n.toFixed(2) : "—");

function clock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---- rendering --------------------------------------------------------------

/**
 * The grid, drawn as the ladder it is: levels stacked in price order, resting
 * orders marked in the margin they sit in, and the live price laid across
 * wherever the market currently is. Out of range, the marker clamps to the
 * edge and turns alarm — the ladder should look wrong when the situation is.
 */
function renderLadder(status) {
  const rungs = $("rungs");
  const marker = $("marker");
  clear(rungs);

  const levels = Array.isArray(status.levels) ? status.levels : [];
  show($("ladder-empty"), levels.length === 0);
  $("ladder-bounds").textContent =
    levels.length === 0 ? "" : `${plain(status.lowerBound)} – ${plain(status.upperBound)}`;

  if (levels.length === 0) {
    show(marker, false);
    return;
  }

  // levelRows() hands them over top-first; the ladder stacks bottom-up in CSS,
  // so reversing here puts the lowest price at the bottom where it belongs.
  const ordered = levels.slice().reverse();

  // Bars are scaled against the largest resting size, so the ladder shows the
  // shape of the book rather than absolute quantities that mean nothing
  // without the symbol's own scale.
  const sizes = ordered.map((l) => Number(l.qty)).filter((n) => Number.isFinite(n) && n > 0);
  const largest = sizes.length > 0 ? Math.max(...sizes) : 0;

  for (const level of ordered) {
    const side = level.side === "BUY" ? "buy" : level.side === "SELL" ? "sell" : null;
    const pending = level.status === "PENDING_NEW";
    const rung = el(
      "div",
      ["rung", side ? `rung-${side}` : "", pending ? "rung-pending" : ""].filter(Boolean).join(" "),
    );
    rung.setAttribute("role", "listitem");
    rung.setAttribute(
      "aria-label",
      side === null
        ? `Empty grid level at ${level.price}`
        : `${level.side} ${level.qty ?? "unknown quantity"} at ${level.price}${pending ? ", pending" : ""}`,
    );
    rung.appendChild(el("span", "rung-price", level.price));

    const buyside = el("span", "rung-buyside");
    const sellside = el("span", "rung-sellside");
    if (side === null) {
      // An empty level still marks the scale, so the gaps stay readable.
      buyside.appendChild(el("span", "rung-tick"));
    } else {
      const qty = Number(level.qty);
      const share = largest > 0 && Number.isFinite(qty) && qty > 0 ? qty / largest : 0;
      const bar = el("span", "rung-bar");
      // A CSSOM write, not an inline style attribute parsed from markup, so
      // style-src 'self' allows it with no exception granted.
      bar.style.width = `${Math.max(8, share * 100)}%`;
      (side === "buy" ? buyside : sellside).appendChild(bar);
    }
    rung.appendChild(buyside);
    rung.appendChild(sellside);
    rung.appendChild(el("span", "rung-size", side === null ? "" : pending ? "…" : (level.qty ?? "")));
    rungs.appendChild(rung);
  }

  const mid = (status.bid + status.ask) / 2;
  const lower = status.lowerBound;
  const upper = status.upperBound;
  if (!(mid > 0) || !(upper > lower)) {
    show(marker, false);
    return;
  }
  const fraction = (mid - lower) / (upper - lower);
  const outside = fraction < 0 || fraction > 1;
  const clamped = Math.min(Math.max(fraction, 0), 1);
  // The marker track spans from the centre of the lowest rung to the centre
  // of the highest. A percentage therefore stays correct across resize,
  // orientation and font-size changes without measuring the DOM.
  marker.style.bottom = `${clamped * 100}%`;
  marker.className = outside ? "marker marker-out" : "marker";
  $("marker-price").textContent = outside ? `${plain(mid)} out of range` : plain(mid);
  show(marker, true);
}

function figure(label, value, tone, rank = "secondary") {
  const wrap = el("div", `figure figure-${rank}`);
  wrap.appendChild(el("dt", "figure-label", label));
  wrap.appendChild(el("dd", ["figure-value", tone ?? ""].filter(Boolean).join(" "), value));
  return wrap;
}

function renderFigures(status) {
  const list = $("figures");
  clear(list);
  const perf = status.perf ?? {};
  const tone = (n) => (typeof n !== "number" || n === 0 ? "" : n > 0 ? "figure-up" : "figure-down");
  list.appendChild(figure("Net today", money(perf.pnlToday), tone(perf.pnlToday), "earned"));
  list.appendChild(figure("Unrealized", money(perf.unrealized), tone(perf.unrealized), "risk"));
  list.appendChild(
    figure("Loss budget", `${plain(perf.unrealizedLimit)}`, "" /* a limit is not a result */, "risk"),
  );
  list.appendChild(figure("Inventory", `${perf.inventoryBase ?? "—"}`, "", "holding"));
  list.appendChild(figure("Banked", plain(perf.banked), "", "holding"));
  list.appendChild(figure("Net all time", money(perf.pnlAll), tone(perf.pnlAll)));
  list.appendChild(figure("Cycles today", perf.cyclesToday ?? "—"));
  list.appendChild(figure("Cycles all time", perf.cyclesAll ?? "—"));
}

function renderFills(status) {
  const list = $("fills");
  clear(list);
  const fills = Array.isArray(status.fills) ? status.fills : [];
  show($("fills-empty"), fills.length === 0);
  for (const fill of fills) {
    const row = el("li", `row row-${fill.side === "BUY" ? "buy" : "sell"}`);
    row.appendChild(el("span", "row-time", clock(fill.ts)));
    row.appendChild(el("span", "row-side", fill.side));
    row.appendChild(el("span", "row-body", `${fill.qty} @ ${fill.avgPrice} = ${fill.quote}`));
    if (fill.partial) row.appendChild(el("span", "row-flag", "partial"));
    list.appendChild(row);
  }
}

function renderEvents(events) {
  const list = $("events");
  clear(list);
  const rows = Array.isArray(events) ? events : [];
  show($("events-empty"), rows.length === 0);
  for (const event of rows) {
    const row = el("li", "row");
    row.appendChild(el("span", "row-time", clock(event.ts)));
    row.appendChild(el("span", "row-side", event.kind));
    row.appendChild(el("span", "row-body", event.message));
    list.appendChild(row);
  }
}

/**
 * One line answering the only question that matters at a glance: is the bot
 * fine? Ordered by severity, because the worst true thing is the one the
 * operator needs first.
 */
function renderVerdict(status) {
  const verdict = $("verdict");
  const detail = $("verdict-detail");
  let text = "Trading";
  let tone = "verdict-ok";
  let because = "";

  // A lifecycle transition outranks the trading verdict: while the engine is
  // halting, rotating or stopping, "Trading" is simply not what is happening,
  // and the server will refuse most actions until it settles.
  if (status.phase === "stopping") {
    text = "Stopping";
    tone = "verdict-warn";
    because = "The engine is shutting down. Resting orders are left on the exchange.";
  } else if (status.phase === "halting") {
    text = "Halting";
    tone = "verdict-alarm";
    because = "Cancelling every resting order. This retries and can take minutes.";
  } else if (status.phase === "rotating") {
    text = "Rotating";
    tone = "verdict-warn";
    because = "Flatten, reconcile and restart on the new range are in progress.";
  } else if (status.halted) {
    text = "Halted";
    tone = "verdict-alarm";
    because = status.haltReason ?? "";
  } else if (status.userStreamGap) {
    text = "Blind to fills";
    tone = "verdict-alarm";
    because = "The user stream dropped. Reconciliation has not confirmed what was missed.";
  } else if (status.buysPaused) {
    text = "Buys paused";
    tone = "verdict-warn";
    because = status.buysPaused;
  } else if (status.gate && status.gate.green === false) {
    text = "Gate red";
    tone = "verdict-warn";
    because = (status.gate.reasons ?? []).join(" · ");
  }

  if ($("verdict-text").textContent !== text) $("verdict-text").textContent = text;
  verdict.className = `verdict ${tone}`;
  if (detail.textContent !== because) detail.textContent = because;
}

/**
 * Gate the controls the server would refuse anyway.
 *
 * Once a transition owns the session, SessionTransitions rejects a second one,
 * so offering live-looking Stop and Restart buttons during a halt or rotation
 * invites a click that silently does nothing. The kill switch is deliberately
 * NEVER gated: a halt is a safety action the server never refuses, and the one
 * moment it must work is the moment something else is already going wrong.
 */
function gateControls(status) {
  const settled = status.phase === undefined || status.phase === "running";
  for (const id of ["restart", "stop", "config-submit"]) {
    const el = $(id);
    if (el) el.disabled = !settled;
  }
  const note = $("phase-note");
  if (note) {
    note.textContent = settled
      ? ""
      : `${status.phase} — stop, restart and config changes are unavailable until this finishes. The kill switch still works.`;
    show(note, !settled);
  }
}

/** The number the page is opened to see, plus the spread it came from. */
function renderPrice(status) {
  const mid = (status.bid + status.ask) / 2;
  $("price").textContent = mid > 0 ? plain(mid) : "—";
  $("spread").textContent =
    status.bid > 0 && status.ask > 0 ? `bid ${plain(status.bid)} · ask ${plain(status.ask)}` : "";
}

/**
 * Beat once per successful poll. A page that never changes looks identical to
 * one whose connection died, and this bot halts on stale data — so "the data
 * is still arriving" is status, not decoration.
 */
let lastBeatAt = 0;
function beat() {
  lastBeatAt = Date.now();
  if ($("feed-status").textContent !== "Live data connected.") {
    $("feed-status").textContent = "Live data connected.";
  }
  const pulse = $("pulse");
  pulse.classList.remove("pulse-beat", "pulse-stale");
  void pulse.offsetWidth; // restart the animation rather than let it no-op
  pulse.classList.add("pulse-beat");
}

function checkStale() {
  const pulse = $("pulse");
  const stale = lastBeatAt > 0 && Date.now() - lastBeatAt > POLL_MS * 3;
  pulse.classList.toggle("pulse-stale", stale);
  if (stale && $("feed-status").textContent !== "Live data stale.") {
    $("feed-status").textContent = "Live data stale.";
  }
}

/**
 * The latest PERSISTED scan. Read-only: this panel never scans and never
 * trades. Its age is always shown, because a stale snapshot presented as
 * current is worse than no snapshot at all.
 */
function renderCandidates(payload) {
  const list = $("candidates");
  clear(list);
  const rows = Array.isArray(payload.candidates) ? payload.candidates : [];
  const rejected = Array.isArray(payload.rejected) ? payload.rejected : [];
  show($("candidates-empty"), payload.scanTs === null);

  const age = $("candidates-age");
  if (payload.scanTs === null) {
    age.textContent = "";
  } else {
    const mins = Math.round((payload.ageMs ?? 0) / 60000);
    const when = mins < 60 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`;
    age.textContent = payload.stale ? `${when} — stale` : when;
    age.className = payload.stale ? "section-meta section-meta-warn" : "section-meta";
  }

  for (const c of rows) {
    const row = el("li", `row${c.symbol === payload.incumbent ? " row-incumbent" : ""}`);
    row.appendChild(el("span", "row-time", c.score.toFixed(1)));
    row.appendChild(el("span", "row-side", c.symbol === payload.incumbent ? "NOW" : ""));
    const range =
      c.lowerBound === null || c.upperBound === null
        ? "no derived range"
        : `${c.lowerBound} – ${c.upperBound}` +
          (c.stepPctAtTop === null ? "" : ` · step ${c.stepPctAtTop.toFixed(2)}%`);
    row.appendChild(el("span", "row-body", `${c.symbol}  ${range}`));
    list.appendChild(row);
  }

  // The rejected half is often the more useful one: it says WHY, in the
  // scanner's own words, rather than leaving a symbol silently absent.
  for (const c of rejected.slice(0, 5)) {
    const row = el("li", "row row-rejected");
    row.appendChild(el("span", "row-time", c.score.toFixed(1)));
    row.appendChild(el("span", "row-side", "no"));
    row.appendChild(el("span", "row-body", `${c.symbol}  ${c.reasons.join(" · ") || "not eligible"}`));
    list.appendChild(row);
  }
}

function renderStatus(status) {
  const mode = $("mode");
  mode.textContent = status.mode ?? "";
  mode.className = status.mode === "LIVE" ? "mode mode-live" : "mode";
  $("panel").classList.toggle("panel-live", status.mode === "LIVE");
  $("symbol").textContent = status.symbol ?? "";
  renderPrice(status);
  renderVerdict(status);
  gateControls(status);
  renderLadder(status);
  renderFigures(status);
  renderFills(status);
  fillConfigDefaults(status);
}

/** Seed the config inputs from the running config, but never fight the
 *  operator: a field they have touched keeps what they typed. */
const touched = new Set();
function fillConfigDefaults(status) {
  const form = $("config-form");
  const seed = { lowerBound: status.lowerBound, upperBound: status.upperBound };
  for (const [name, value] of Object.entries(seed)) {
    const input = form.elements[name];
    if (input && !touched.has(name) && document.activeElement !== input) {
      input.value = value === undefined || value === null ? "" : String(value);
    }
  }
}

// ---- the two-step confirm ---------------------------------------------------

let pending = null;
let confirmReturnFocus = null;

function openConfirm(action, payload, token, summary) {
  if ($("confirm").hidden) confirmReturnFocus = document.activeElement;
  pending = { action, payload, token };
  const body = $("confirm-body");
  clear(body);
  for (const line of summary) body.appendChild(el("li", null, line));
  notice($("confirm-error"), null);
  show($("confirm"), true);
  $("confirm-go").focus();
}

function closeConfirm() {
  pending = null;
  show($("confirm"), false);
  const target = confirmReturnFocus;
  confirmReturnFocus = null;
  if (target && target.isConnected) target.focus();
}

/**
 * Send a control action. The first call is expected to come back 409 with a
 * confirmation token: that is the design, not an error. Nothing happens until
 * the operator confirms the summary the server sent back.
 */
async function control(action, payload = {}, token) {
  const { status, body } = await api(`/api/control/${action}`, {
    method: "POST",
    body: { payload, confirmToken: token },
  });

  if (status === 409 && body.confirmToken) {
    $("confirm-go").disabled = false;
    openConfirm(action, payload, body.confirmToken, body.summary ?? ["Confirm this action."]);
    return null;
  }
  if (status === 401) {
    toGate("Your session ended. Sign in again.");
    return null;
  }
  if (status !== 200) {
    const detail = Array.isArray(body.errors) ? body.errors.join(" · ") : (body.error ?? "Request failed");
    return { ok: false, message: detail };
  }
  return { ok: true, body };
}

async function runPending() {
  if (!pending) return;
  const { action, payload, token } = pending;
  $("confirm-go").disabled = true;
  const result = await control(action, payload, token);
  $("confirm-go").disabled = false;
  if (result === null) return; // a fresh token was issued; the dialog is showing it
  if (!result.ok) {
    notice($("confirm-error"), result.message);
    return;
  }
  closeConfirm();
  const done = {
    config: "Config staged. Restart the engine for it to take effect.",
    restart: "Restarting. This page reconnects on its own once the engine is back.",
  };
  notice($("panel-error"), done[action] ?? "Done. Watch the log below.");
  $("panel-error").className = "notice notice-ok";
  if (action !== "stop" && action !== "restart") await refresh();
}

// ---- config form ------------------------------------------------------------

const NUMERIC_FIELDS = [
  "lowerBound",
  "upperBound",
  "numGrids",
  "quotePerOrder",
  "totalQuoteCapital",
  "maxDailyLossQuote",
  "maxUnrealizedLossQuote",
];

/**
 * Rules mirrored from config.ts's own `num()` calls, deliberately no stricter.
 * The server stays authoritative and its errors are what the operator sees on
 * anything subtle; this exists so an obvious slip is caught at the field that
 * caused it, instead of coming back as one line at the bottom of the page.
 * A client rule stricter than the server's would refuse a config the bot would
 * happily run, so these only reject what config.ts definitely rejects.
 */
const FIELD_RULES = {
  lowerBound: { positive: true },
  upperBound: { positive: true },
  numGrids: { positive: true, integer: true, min: 2, max: 200 },
  quotePerOrder: { positive: true },
  totalQuoteCapital: { positive: true },
  maxDailyLossQuote: { positive: true },
  maxUnrealizedLossQuote: { positive: true },
};

function fieldError(name, value) {
  const rule = FIELD_RULES[name];
  if (!Number.isFinite(value)) return "must be a number";
  if (rule?.positive && value <= 0) return "must be greater than zero";
  if (rule?.integer && !Number.isInteger(value)) return "must be a whole number";
  if (rule?.min !== undefined && value < rule.min) return `must be at least ${rule.min}`;
  if (rule?.max !== undefined && value > rule.max) return `must be at most ${rule.max}`;
  return null;
}

/** Only fields the operator actually filled in are sent. Everything else is
 *  left alone — a blank box means "don't touch this", not "set it to zero". */
function configPayload() {
  const form = $("config-form");
  const payload = {};
  for (const name of NUMERIC_FIELDS) {
    const raw = (form.elements[name]?.value ?? "").trim();
    if (raw === "") continue;
    const value = Number(raw);
    const problem = fieldError(name, value);
    if (problem !== null) return { error: `${name} ${problem}.`, field: name };
    payload[name] = value;
  }
  // Checked only when the operator supplied both: staging one half of a range
  // against the running value is legitimate, and the server judges that pair.
  if (payload.lowerBound !== undefined && payload.upperBound !== undefined) {
    if (payload.lowerBound >= payload.upperBound) {
      return { error: "lowerBound must be below upperBound.", field: "lowerBound" };
    }
  }
  return { payload };
}

// ---- polling ----------------------------------------------------------------

let timer = null;

/**
 * Polling is single-flight, and late responses are discarded.
 *
 * The interval is 5s but a request has no such bound. Without the guard a slow
 * poll and a fresh one overlap, and whichever RESOLVES last wins — so a stalled
 * response can land after a newer one and repaint the panel with a stale price,
 * a stale verdict, and a grid that no longer exists. On a page whose job is to
 * tell you whether the bot is fine, showing old state as current is worse than
 * showing nothing.
 */
let polling = false;
let pollSeq = 0;

async function refresh() {
  if (polling) return; // a poll is already in flight; the next tick will do
  polling = true;
  const seq = ++pollSeq;
  try {
    const status = await api("/api/status");
    if (seq !== pollSeq) return; // superseded while awaiting
    if (status.status === 401) {
      toGate("Your session ended. Sign in again.");
      return;
    }
    if (status.status !== 200) {
      notice($("panel-error"), "Cannot reach the bot. Retrying.");
      $("panel-error").className = "notice notice-alarm";
      return;
    }
    renderStatus(status.body);
    beat();
    const events = await api("/api/events?limit=20");
    if (seq !== pollSeq) return;
    if (events.status === 200) renderEvents(events.body.events ?? []);
    const candidates = await api("/api/candidates");
    if (seq !== pollSeq) return;
    if (candidates.status === 200) renderCandidates(candidates.body);
  } finally {
    polling = false;
  }
}

let staleTimer = null;

function toPanel() {
  show($("gate"), false);
  show($("panel"), true);
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    void refresh();
  }, POLL_MS);
  if (staleTimer) clearInterval(staleTimer);
  staleTimer = setInterval(checkStale, 1000);
  void refresh();
}

function toGate(message) {
  if (timer) clearInterval(timer);
  timer = null;
  if (staleTimer) clearInterval(staleTimer);
  staleTimer = null;
  lastBeatAt = 0;
  closeConfirm();
  show($("panel"), false);
  show($("gate"), true);
  notice($("login-error"), message ?? null);
  $("token").value = "";
}

// ---- wiring -----------------------------------------------------------------

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = $("login-submit");
  button.disabled = true;
  notice($("login-error"), null);
  const { status, body } = await api("/api/login", {
    method: "POST",
    body: { token: $("token").value },
  });
  button.disabled = false;
  if (status === 200) {
    $("token").value = "";
    toPanel();
    return;
  }
  notice(
    $("login-error"),
    status === 429
      ? "Too many attempts from this address. Wait, then try again."
      : (body.error ?? "That token was not accepted."),
  );
});

/** Sizing: a calculator. It shows numbers and never applies them. */
$("sizing-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const out = $("sizing-out");
  show(out, true);
  out.textContent = "Working…";
  const q = new URLSearchParams({
    balance: $("sizing-balance").value.trim(),
    riskPct: $("sizing-risk").value.trim(),
    numGrids: $("sizing-grids").value.trim(),
  });
  const res = await api(`/api/advise?${q.toString()}`);
  if (res.status !== 200) {
    out.textContent = res.body.error ?? "Could not work that out.";
    return;
  }
  const a = res.body.advice ?? {};
  const lines = [
    `balance ${a.balanceQuote} x ${a.riskPct}% = totalQuoteCapital ${a.totalQuoteCapital}`,
    `${a.totalQuoteCapital} / ${a.numGrids} grids = quotePerOrder ${a.quotePerOrder}`,
    `floor ${a.perOrderFloor} per order — this capital funds up to ${a.maxGrids} grids`,
  ];
  if (a.gate) lines.push(`gate ${a.gate}: ceiling ${a.gateCeilingQuote}`);
  for (const w of a.warnings ?? []) lines.push(`! ${w}`);
  out.textContent = lines.join("\n");
});

// The report is fetched only when opened. It is the heaviest read on the page
// and most visits never need it.
let reportShown = false;
$("report-toggle").addEventListener("click", async () => {
  reportShown = !reportShown;
  const toggle = $("report-toggle");
  toggle.textContent = reportShown ? "Hide" : "Show";
  toggle.setAttribute("aria-expanded", String(reportShown));
  show($("report"), reportShown);
  if (!reportShown) return;
  $("report").textContent = "Loading…";
  const res = await api("/api/report");
  $("report").textContent = res.status === 200 ? (res.body.text ?? "") : "Could not load the report.";
});

$("sign-out").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST", body: {} });
  toGate(null);
});

$("config-form").addEventListener("input", (e) => {
  if (e.target && e.target.name) touched.add(e.target.name);
});

$("config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  notice($("panel-error"), null);
  const { payload, error } = configPayload();
  if (error) {
    notice($("panel-error"), error);
    $("panel-error").className = "notice notice-alarm";
    return;
  }
  const result = await control("config", payload);
  if (result && !result.ok) {
    notice($("panel-error"), result.message);
    $("panel-error").className = "notice notice-alarm";
  }
});

$("stop").addEventListener("click", () => {
  void control("stop");
});

$("restart").addEventListener("click", () => {
  void control("restart");
});

$("kill").addEventListener("click", () => {
  void control("kill");
});

let confirmInFlight = false;
$("confirm-go").addEventListener("click", async () => {
  if (confirmInFlight) return;
  confirmInFlight = true;
  $("confirm-cancel").disabled = true;
  try {
    await runPending();
  } finally {
    confirmInFlight = false;
    $("confirm-go").disabled = false;
    $("confirm-cancel").disabled = false;
  }
});

$("confirm-cancel").addEventListener("click", closeConfirm);

document.addEventListener("keydown", (e) => {
  if ($("confirm").hidden) return;
  if (e.key === "Escape") {
    e.preventDefault();
    if (!confirmInFlight) closeConfirm();
    return;
  }
  if (e.key !== "Tab") return;

  const focusable = [...$("confirm").querySelectorAll("button:not(:disabled)")];
  if (focusable.length === 0) {
    e.preventDefault();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!$("confirm").contains(document.activeElement)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

// A session cookie may already be valid from a previous visit; ask before
// showing the sign-in form, so a returning operator lands straight on status.
void (async () => {
  const probe = await api("/api/status");
  if (probe.status === 200) toPanel();
})();
