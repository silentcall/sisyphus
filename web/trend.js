// The trend trader's page. The server decides what is true and what is allowed;
// this file shows it and sends button presses. Text reaches the page only through
// textContent, never as markup.

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svg(tag, attrs, className) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (className) node.setAttribute("class", className);
  return node;
}

const show = (node, on) => (node.hidden = !on);

function notice(node, text, bad = false) {
  node.textContent = text ?? "";
  node.classList.toggle("notice-alarm", bad);
  show(node, Boolean(text));
}

const whole = (n) => Math.round(n).toLocaleString("en-US");
const money = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percent = (r) => `${Math.abs(r * 100).toFixed(1)}%`;
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const date = (ms) => new Date(ms).toLocaleDateString([], { day: "numeric", month: "short" });
const when = (ms) => `${date(ms)}, ${time(ms)}`;
const dayName = (iso) =>
  new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });

let latest = null;
let timer = null;
let changing = false;

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "sisyphus-web" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
  } catch {
    return { status: 0, body: { error: "The server cannot be reached. Nothing was confirmed." } };
  }
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, body: parsed };
}

// ---- sign in ---------------------------------------------------------------

function toGate() {
  clearTimeout(timer);
  latest = null;
  if ($("ask").open) $("ask").close();
  show($("page"), false);
  show($("gate"), true);
}

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { status, body } = await api("/api/login", { token: $("login-password").value });
  if (status !== 200) {
    const text =
      status === 429
        ? "Too many wrong passwords. Wait 15 minutes, then try again."
        : status === 401
          ? "Wrong password."
          : (body.error ?? "Sign-in failed.");
    notice($("login-error"), text, true);
    return;
  }
  $("login-password").value = "";
  notice($("login-error"), null);
  await refresh();
  await loadHistory();
});

$("sign-out").addEventListener("click", async () => {
  await api("/api/logout", {});
  toGate();
});

// ---- chart -----------------------------------------------------------------

const W = 900;
const H = 300;
const PAD = 14;
let chart = null;

function drawChart(points, stopAt) {
  const box = $("chart");
  box.replaceChildren();
  show($("key-stop"), stopAt !== null);
  if (points.length < 2) {
    chart = null;
    return;
  }
  const values = points.flatMap((p) => [p.close, p.average]);
  if (stopAt !== null) values.push(stopAt);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const x = (i) => (i / (points.length - 1)) * W;
  const y = (v) => PAD + ((high - v) / (high - low || 1)) * (H - 2 * PAD);
  const line = (pick) => points.map((p, i) => `${x(i).toFixed(1)},${y(pick(p)).toFixed(1)}`).join(" ");

  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" }, "chart-svg");
  const tag = (value, text, className) => {
    const node = el("span", `chart-tag ${className}`, text);
    box.append(node);
    return { node, top: (y(value) / H) * 100 };
  };
  const step = [1, 2, 2.5, 5, 10]
    .map((m) => m * 10 ** Math.floor(Math.log10((high - low) / 3 || 1)))
    .find((s) => (high - low) / s <= 4);
  for (let v = Math.ceil(low / step) * step; v <= high; v += step) {
    root.append(svg("line", { x1: 0, x2: W, y1: y(v), y2: y(v) }, "chart-grid"));
    const t = tag(v, whole(v), "chart-tag-left");
    t.node.style.top = `${t.top}%`;
  }
  root.append(svg("polyline", { points: line((p) => p.average) }, "chart-benchmark"));
  if (stopAt !== null) {
    root.append(svg("line", { x1: 0, x2: W, y1: y(stopAt), y2: y(stopAt) }, "chart-stop"));
  }
  root.append(svg("polyline", { points: line((p) => p.close) }, "chart-price"));
  const cursor = svg("line", { x1: W, x2: W, y1: 0, y2: H }, "chart-cursor");
  cursor.setAttribute("visibility", "hidden");
  root.append(cursor);
  box.prepend(root);

  // The names sit at the right end, pushed apart when two lines meet there.
  const last = points.at(-1);
  const ends = [tag(last.close, "BTC", "chart-tag-strong"), tag(last.average, "average", "")];
  if (stopAt !== null) ends.push(tag(stopAt, "stop-loss", ""));
  ends.sort((a, b) => a.top - b.top);
  let at = 4;
  for (const end of ends) {
    end.top = Math.max(end.top, at);
    at = end.top + 9;
  }
  at = 97;
  for (const end of ends.toReversed()) {
    end.top = Math.min(end.top, at);
    at = end.top - 9;
    end.node.style.top = `${end.top}%`;
  }

  chart = { points, x, cursor, index: points.length - 1 };
  $("chart-from").textContent = dayName(points[0].day);
  $("chart-to").textContent = "Today";
  readDay(points.length - 1, false);
  $("chart-rows").replaceChildren(
    ...points.toReversed().map((p) => {
      const row = el("tr");
      const head = el("th", "", dayName(p.day));
      head.scope = "row";
      const gap = p.close / p.average - 1;
      row.append(head, el("td", "", whole(p.close)), el("td", "", whole(p.average)));
      row.append(el("td", "", `${percent(gap)} ${gap >= 0 ? "above" : "below"}`));
      return row;
    }),
  );
}

function readDay(index, visible = true) {
  if (!chart) return;
  chart.index = Math.min(chart.points.length - 1, Math.max(0, index));
  const p = chart.points[chart.index];
  const at = chart.x(chart.index);
  chart.cursor.setAttribute("x1", at);
  chart.cursor.setAttribute("x2", at);
  chart.cursor.setAttribute("visibility", visible ? "visible" : "hidden");
  const today = chart.index === chart.points.length - 1;
  $("chart-day").textContent =
    `${today ? "Today so far" : dayName(p.day)}: BTC ${whole(p.close)}, average ${whole(p.average)}`;
}

$("chart").addEventListener("pointermove", (e) => {
  if (!chart) return;
  const box = $("chart").getBoundingClientRect();
  readDay(Math.round(((e.clientX - box.left) / box.width) * (chart.points.length - 1)));
});
$("chart").addEventListener("pointerleave", () => readDay(Infinity, false));
$("chart").addEventListener("blur", () => readDay(Infinity, false));
$("chart").addEventListener("keydown", (e) => {
  const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!move || !chart) return;
  e.preventDefault();
  readDay(chart.index + move);
});

// ---- rendering -------------------------------------------------------------

const facts = (node, rows) =>
  node.replaceChildren(
    ...rows.map(([label, value, className]) => {
      const row = el("div");
      row.append(el("dt", "", label), el("dd", className ?? "", value));
      return row;
    }),
  );

const NAMES = { start: "Start trading", "sell-all": "Sell everything", pause: "Pause", resume: "Resume" };

function render(s) {
  const { headline: h, market, trader, check, job, outcome, grid, results } = s;
  $("headline").textContent = h.title;
  $("headline").className = `headline headline-${h.tone}`;
  $("headline-detail").textContent = h.detail;

  if (job) {
    const text = job.waiting
      ? "Waiting for a running check to finish. NOTHING IS STOPPED OR SOLD YET. This can take some minutes; you may close the page."
      : `${NAMES[job.command]}: working on it.`;
    notice($("outcome"), text);
  } else if (outcome && (outcome.problem !== null || s.now - outcome.at < 120_000)) {
    notice(
      $("outcome"),
      `${NAMES[outcome.command]}: ${outcome.problem ?? "done."}`,
      outcome.problem !== null,
    );
  } else {
    notice($("outcome"), null);
  }

  const parts = [];
  if (market.price !== null) parts.push(`BTC is at ${whole(market.price)}.`);
  if (market.signal) {
    const gap = market.signal.close / market.signal.average - 1;
    parts.push(`The last day closed ${percent(gap)} ${gap >= 0 ? "above" : "below"} the average.`);
  }
  if (market.error !== null) {
    parts.push(
      market.at === null
        ? `No prices from Binance: ${market.error}.`
        : `Prices are from ${time(market.at)}: ${market.error}.`,
    );
  }
  $("market-line").textContent = parts.join(" ");
  if (chart === null || document.activeElement !== $("chart")) {
    if (!$("chart").matches(":hover")) drawChart(market.points, trader?.stopAt ?? null);
  }

  // Trader
  const rows = [];
  if (trader) {
    rows.push(["Holds", trader.holding ? `${trader.coin.toFixed(8)} BTC` : "No BTC"]);
    rows.push(["USDT in its share", money(trader.cash)]);
    if (trader.value !== null) {
      const gain = trader.value - trader.money;
      const sign = gain >= 0 ? "+" : "-";
      rows.push(["Worth now", `${money(trader.value)} USDT`]);
      rows.push([
        `Result on ${money(trader.money)}`,
        `${sign}${money(Math.abs(gain))} (${sign}${percent(gain / trader.money)})`,
        Math.abs(gain) < 0.005 ? "" : gain > 0 ? "figure-up" : "figure-down",
      ]);
    }
    if (trader.holding) rows.push(["Stop-loss", trader.stopSet ? money(trader.stopAt) : "NOT SET"]);
    if (trader.pending) rows.push(["Last order", "Result not known yet"]);
    if (trader.waitUntil !== null) rows.push(["Buys again after", when(trader.waitUntil)]);
    if (trader.paused) rows.push(["New buys", "Paused"]);
  }
  facts($("trader-facts"), rows);

  const inMarket = Boolean(trader && (trader.holding || trader.pending));
  const idle = !s.unreadable && !inMarket;
  const needsStart = idle && (!trader || trader.stopped !== null);
  if (!idle || !trader) changing = false;
  show($("start-form"), (needsStart || changing) && !job);
  show($("check"), Boolean(trader));
  show($("pause"), Boolean(trader) && trader.stopped === null && !trader.paused);
  show($("resume"), Boolean(trader) && trader.stopped === null && trader.paused);
  show($("change"), idle && !needsStart);
  $("change").setAttribute("aria-expanded", String(changing));
  show($("cancel"), Boolean(job?.waiting));
  show($("sell-all"), inMarket);
  $("check").disabled = check.running || Boolean(job);
  $("check").textContent = check.running ? "Checking…" : "Check now";
  for (const id of ["pause", "resume", "change", "sell-all"]) $(id).disabled = Boolean(job);
  $("check-line").textContent = [
    check.last
      ? `Last check ${when(check.last.at)}${check.last.problem === null ? ", all well." : ", failed."}`
      : "",
    `Next check ${check.next <= s.now ? "now" : time(check.next)}.`,
  ].join(" ");
  show($("watchdog"), !s.watchdog);

  // Grid
  $("grid-advice").textContent =
    grid.advice === null ? "" : grid.advice[0].toUpperCase() + grid.advice.slice(1);
  notice($("grid-error"), grid.error, true);
  const open = grid.open;
  facts(
    $("grid-facts"),
    open
      ? [
          ["Recorded on", date(open.openedAt)],
          ["Lower price", whole(open.lower)],
          ["Upper price", whole(open.upper)],
          ["Stop-loss", whole(open.stop)],
        ]
      : [],
  );
  const canOpen = !open && grid.settings !== null;
  if (canOpen && $("grid-form").hidden) {
    $("grid-lower").value = whole(grid.settings.lower);
    $("grid-upper").value = whole(grid.settings.upper);
    $("grid-stop").value = whole(grid.settings.stop);
  }
  show($("grid-form"), canOpen);
  show($("grid-actions"), Boolean(open));

  // Results
  $("results-lines").replaceChildren(
    ...(
      results?.lines ?? [results ? "Enter your starting total to begin." : "The record could not be read."]
    ).map((text) => el("p", "", text)),
  );
  if (results && results.lines.length === 0) {
    $("results-lines").replaceChildren(el("p", "", "Enter your total in USDT to begin counting."));
  }
  show($("results-due"), Boolean(results?.due));
  show($("results-form"), results !== null);
  show($("results-kind-field"), Boolean(results?.started));
  renderResultsForm();
}

function resultsKind() {
  return latest?.results?.started ? $("results-kind").value : "start";
}

function renderResultsForm() {
  const kind = resultsKind();
  const moved = kind === "add" || kind === "take";
  show($("results-flow-field"), moved);
  $("results-flow").required = moved;
  $("results-flow-label").textContent = kind === "add" ? "How much you added" : "How much you took out";
  $("results-total-label").textContent = moved ? "Total in USDT after that" : "Total in USDT";
}
$("results-kind").addEventListener("change", renderResultsForm);

// ---- polling ---------------------------------------------------------------

async function refresh() {
  clearTimeout(timer);
  const { status, body } = await api("/api/status");
  if (status === 401) return toGate();
  if (status === 200) {
    const finished = latest && ((latest.job && !body.job) || (latest.check.running && !body.check.running));
    latest = body;
    show($("gate"), false);
    show($("page"), true);
    notice($("offline"), null);
    render(body);
    if (finished) await loadHistory();
  } else if (latest) {
    notice(
      $("offline"),
      `The server does not answer. What you see is from ${time(latest.now)}. The stop-loss order stays on Binance.`,
      true,
    );
  } else {
    show($("gate"), true);
    notice($("login-error"), body.error ?? "The server does not answer.", true);
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, latest?.job || latest?.check.running ? 2_000 : 10_000);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && latest) void refresh();
});

// ---- history ---------------------------------------------------------------

const KINDS = {
  trader: "Trader",
  daily: "Daily message",
  record: "You recorded",
  "web-auth": "Sign-in",
  page: "Page",
};

async function loadHistory(before) {
  const { status, body } = await api(`/api/history${before ? `?before=${before}` : ""}`);
  if (status !== 200) return;
  const rows = body.events.map((e) => {
    const row = el("li", "history-row");
    row.append(el("span", "row-time", `${when(e.ts)}, ${KINDS[e.kind] ?? e.kind}`));
    row.append(el("p", "history-text", e.message));
    return row;
  });
  if (before) $("history").append(...rows);
  else $("history").replaceChildren(...rows);
  if (!before && rows.length === 0) $("history").append(el("li", "empty", "Nothing has happened yet."));
  show($("older"), body.events.length === 30);
  $("older").dataset.before = body.events.at(-1)?.id ?? "";
}
$("older").addEventListener("click", () => loadHistory($("older").dataset.before));

// ---- actions ---------------------------------------------------------------

/** Sends one action and shows a refusal in `where`. True when it was accepted. */
async function act(body, where) {
  const { status, body: answer } = await api("/api/do", body);
  if (status === 401) {
    toGate();
    return false;
  }
  const ok = status === 200 || status === 202;
  if (!ok) notice(where, answer.error ?? "That did not work.", true);
  return ok;
}

let asked = null;

/** Sensitive actions: say exactly what will happen, then ask for the password. */
function ask({ title, lines, go, alarm, body, then }) {
  asked = { body, then };
  $("ask-title").textContent = title;
  $("ask-body").replaceChildren(...lines.map((text) => el("li", "", text)));
  $("ask-go").textContent = go;
  $("ask-go").className = `button ${alarm ? "button-alarm" : "button-primary"}`;
  $("ask-password").value = "";
  notice($("ask-error"), null);
  $("ask").showModal();
  $("ask-password").focus();
}
$("ask-cancel").addEventListener("click", () => $("ask").close());
$("ask").addEventListener("close", () => ($("ask-password").value = ""));
$("ask-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { body, then } = asked;
  $("ask-go").disabled = true;
  const ok = await act({ ...body, password: $("ask-password").value }, $("ask-error"));
  $("ask-go").disabled = false;
  if (!ok) {
    $("ask-password").select();
    return;
  }
  $("ask").close();
  then?.();
  await refresh();
  await loadHistory();
});

/** "1,200.50" without its commas. Anything else stays as typed, so that the server refuses "20,50". */
const plainAmount = (text) => (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text) ? text.replaceAll(",", "") : text);
const clean = (id) => plainAmount($(id).value.trim());

$("start-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const amount = clean("start-amount");
  ask({
    title: `Trade ${amount} USDT of real money?`,
    lines: [
      "It checks your key, your balance and both order types first.",
      "It buys BTC at the next hourly check if BTC is above its average, with a stop-loss 25% below the price.",
      "It stops for good if it loses half of this amount.",
      ...(latest.trader ? ["Its own result starts again from zero."] : []),
    ],
    go: "Start trading",
    body: { action: "start", args: [amount] },
    then: () => (changing = false),
  });
});

$("sell-all").addEventListener("click", () => {
  const { trader, market, check } = latest;
  const worth = market.price === null ? "" : `, about ${money(trader.coin * market.price)} USDT,`;
  ask({
    title: "Sell everything?",
    lines: [
      `Sells ${trader.coin.toFixed(8)} BTC${worth} at the market price.`,
      "Then it stops and buys nothing until you start it again.",
      "It does not touch your Binance grid or BTC you bought yourself.",
      ...(check.running ? ["A check is running. The sale waits until it has finished."] : []),
    ],
    go: "Sell everything",
    alarm: true,
    body: { action: "sell-all" },
  });
});

$("resume").addEventListener("click", () =>
  ask({
    title: "Resume buying?",
    lines: ["It may buy BTC again at the next hourly check."],
    go: "Resume buying",
    body: { action: "resume" },
  }),
);

for (const id of ["check", "pause", "cancel"]) {
  $(id).addEventListener("click", async () => {
    $(id).disabled = true;
    const ok = await act({ action: id }, $("outcome"));
    $(id).disabled = false;
    if (ok) await refresh();
  });
}

$("change").addEventListener("click", () => {
  changing = !changing;
  render(latest);
  if (changing) $("start-amount").focus();
});

async function record(args, note, saved) {
  if (!(await act({ action: "record", args }, note))) return false;
  notice(note, saved);
  await refresh();
  await loadHistory();
  return true;
}

$("grid-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void record(
    ["open", "grid", clean("grid-lower"), clean("grid-upper"), clean("grid-stop")],
    $("grid-note"),
    "Recorded.",
  );
});
$("grid-close").addEventListener("click", () =>
  record(["close", "grid"], $("grid-note"), "Recorded as closed."),
);
$("grid-stopped").addEventListener("click", () =>
  record(["stop", "grid"], $("grid-note"), "Recorded. Wait 7 days before the next grid."),
);

$("results-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const kind = resultsKind();
  const total = clean("results-total");
  const done = () => {
    $("results-form").reset();
    notice($("results-note"), "Saved.");
  };
  if (kind === "start") {
    ask({
      title: `Start counting from ${total} USDT?`,
      lines: latest.results.started
        ? ["This forgets all earlier results, also a loss limit you already reached."]
        : ["Later totals are compared with this amount."],
      go: "Start counting",
      alarm: latest.results.started,
      body: { action: "record", args: ["start", total] },
      then: done,
    });
    return;
  }
  const args = kind === "value" ? [kind, total] : [kind, clean("results-flow"), total];
  if (await record(args, $("results-note"), "Saved.")) $("results-form").reset();
  renderResultsForm();
});

// ---- theme and start -------------------------------------------------------

$("theme").value = window.sisyphusTheme.get();
$("theme").addEventListener("change", () => window.sisyphusTheme.set($("theme").value));

void refresh().then(() => latest && loadHistory());
