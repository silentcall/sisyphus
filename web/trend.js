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
/** A price needs more digits when one coin costs less than a dollar. */
const priceOf = (n) =>
  n >= 1000 ? whole(n) : n >= 10 ? money(n) : n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
const amountOf = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 8 });
const signed = (r) => `${r >= 0 ? "+" : "-"}${percent(r)}`;
const percent = (r) => `${Math.abs(r * 100).toFixed(1)}%`;
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const date = (ms) => new Date(ms).toLocaleDateString([], { day: "numeric", month: "short" });
const when = (ms) => `${date(ms)}, ${time(ms)}`;
const dayName = (iso) =>
  new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });

let latest = null;
let timer = null;
/** The coin in the picker, which is also the one on the chart. */
let chosen = "BTC";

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

function drawChart(asset, points, stopAt) {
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
    const t = tag(v, priceOf(v), "chart-tag-left");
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
  const ends = [tag(last.close, asset, "chart-tag-strong"), tag(last.average, "average", "")];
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

  chart = { asset, points, x, cursor, index: points.length - 1 };
  $("chart-from").textContent = dayName(points[0].day);
  $("chart-to").textContent = "Today";
  readDay(points.length - 1, false);
  $("chart-rows").replaceChildren(
    ...points.toReversed().map((p) => {
      const row = el("tr");
      const head = el("th", "", dayName(p.day));
      head.scope = "row";
      const gap = p.close / p.average - 1;
      row.append(head, el("td", "", priceOf(p.close)), el("td", "", priceOf(p.average)));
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
    `${today ? "Today so far" : dayName(p.day)}: ${chart.asset} ${priceOf(p.close)}, average ${priceOf(p.average)}`;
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

const NAMES = { start: "Start trading", "sell-all": "Sell and stop", pause: "Pause", resume: "Resume" };

function renderOutcomes(s) {
  const lines = [];
  const name = (x) => (x.asset === "" ? "Sell everything" : `${x.asset}: ${NAMES[x.command]}`);
  for (const j of s.jobs) {
    const yet = j.command === "sell-all" ? "NOTHING IS STOPPED OR SOLD YET." : "Nothing is changed yet.";
    const text = j.waiting
      ? `waiting for a running check to finish. ${yet} This can take some minutes; you may close the page.`
      : "working on it.";
    lines.push([`${name(j)}: ${text}`, false, j.waiting ? j.id : null]);
  }
  for (const o of s.outcomes) {
    if (o.problem === null && s.now - o.at >= 120_000) continue;
    lines.push([`${name(o)}: ${o.problem ?? "done."}`, o.problem !== null, null]);
  }
  const key = JSON.stringify(lines);
  if ($("outcomes").dataset.key === key) return; // the same words are not read out again
  $("outcomes").dataset.key = key;
  $("outcomes").replaceChildren(
    ...lines.map(([text, bad, job]) => {
      const line = el("div", `notice outcome${bad ? " notice-alarm" : ""}`);
      line.append(el("p", "", text));
      if (job !== null) {
        const stop = el("button", "button button-quiet", "Cancel");
        stop.type = "button";
        stop.addEventListener("click", async () => {
          if (await act({ action: "cancel", args: [String(job)] }, $("offline"))) await refresh();
        });
        line.append(stop);
      }
      return line;
    }),
  );
}

/** One block per coin, kept between refreshes so that a button never loses the focus. */
const blocks = new Map();

function traderBlock(asset) {
  const box = el("section", "trader");
  const title = el("h3", "trader-title");
  const detail = el("p", "hint");
  const rows = el("dl", "facts");
  const actions = el("div", "actions");
  const button = (text, run, className = "button") => {
    const b = el("button", className, text);
    b.type = "button";
    b.addEventListener("click", run);
    actions.append(b);
    return b;
  };
  const send = (action) => async () => {
    if (await act({ action, coin: asset }, detail)) await refresh();
  };
  const block = {
    box,
    title,
    detail,
    rows,
    pause: button("Pause new buys", send("pause")),
    resume: button("Resume buying", () => askResume(asset)),
    change: button("Change the amount", () => choose(asset, true)),
    sell: button("", () => askSell(asset), "button button-alarm"),
  };
  box.append(title, detail, rows, actions);
  return block;
}

const holds = (t) => t.unreadable || t.holding || t.pending;

function renderTrader(t, s) {
  if (!blocks.has(t.asset)) blocks.set(t.asset, traderBlock(t.asset));
  const b = blocks.get(t.asset);
  const job = s.jobs.find((j) => j.asset === t.asset || j.asset === "");
  b.title.textContent = t.headline.title.includes(t.asset)
    ? t.headline.title
    : `${t.asset}: ${t.headline.title}`;
  notice(b.detail, t.headline.detail, t.headline.tone === "alarm");
  b.detail.className = t.headline.tone === "alarm" ? "notice notice-alarm" : "hint";

  const rows = [];
  if (!t.unreadable) {
    if (t.holding) rows.push(["Holds", `${amountOf(t.coin)} ${t.asset}`]);
    rows.push(["USDT in its share", money(t.cash)]);
    if (t.value !== null) {
      const gain = t.value - t.money;
      const sign = gain >= 0 ? "+" : "-";
      if (t.holding) rows.push(["Worth now", `${money(t.value)} USDT`]);
      rows.push([
        `Result on ${money(t.money)}`,
        `${sign}${money(Math.abs(gain))} (${sign}${percent(gain / t.money)})`,
        Math.abs(gain) < 0.005 ? "" : gain > 0 ? "figure-up" : "figure-down",
      ]);
    }
    if (t.holding) rows.push(["Stop-loss", t.stopSet ? priceOf(t.stopAt) : "NOT SET"]);
    if (t.pending) rows.push(["Last order", "Result not known yet"]);
    if (t.waitUntil !== null) rows.push(["Buys again after", when(t.waitUntil)]);
    if (t.paused) rows.push(["New buys", "Paused"]);
  }
  facts(b.rows, rows);
  const active = !t.unreadable && t.stopped === null;
  b.box.classList.toggle("trader-over", !active && !holds(t));
  show(b.pause, active && !t.paused);
  show(b.resume, active && t.paused);
  show(b.change, active && !holds(t));
  show(b.sell, !t.unreadable && (active || holds(t)));
  b.sell.textContent = holds(t) ? `Sell all ${t.asset} and stop` : `Stop trading ${t.asset}`;
  for (const x of [b.pause, b.resume, b.change]) x.disabled = Boolean(job);
  b.sell.disabled = job?.command === "sell-all";
  return b.box;
}

function renderMarket(s) {
  const { market, traders, coins } = s;
  const parts = [];
  if (market.price !== null) parts.push(`${market.asset} is at ${priceOf(market.price)}.`);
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
  $("key-price").textContent = `${market.asset} price`;
  const names = [
    ...new Set(["BTC", chosen, ...traders.map((t) => t.asset), ...coins.list.map((c) => c.coin)]),
  ];
  if ($("chart-coin").dataset.names !== names.join()) {
    $("chart-coin").dataset.names = names.join();
    $("chart-coin").replaceChildren(...names.map((n) => el("option", "", n)));
  }
  $("chart-coin").value = chosen;
  const reading = document.activeElement === $("chart") || $("chart").matches(":hover");
  if (chart?.asset !== market.asset || !reading) {
    const mine = traders.find((t) => t.asset === market.asset);
    drawChart(market.asset, market.points, mine?.stopAt ?? null);
  }
}

const MILLION = 1_000_000;
const volumeOf = (n) =>
  n >= 1000 * MILLION ? `${(n / MILLION / 1000).toFixed(1)}bn` : `${whole(n / MILLION)}m`;
const colour = (r) => (r >= 0 ? "figure-up" : "figure-down");

function renderCoins(s) {
  const { list, ai, aiReady, aiProblem, busy, problem, day, score, picks, scoreDays } = s.coins;
  $("coins-line").textContent =
    list.length === 0
      ? problem !== null
        ? `The list could not be made: ${problem}. It tries again in a few minutes. You can still choose BTC.`
        : "Today's list is not ready yet. You can already choose BTC."
      : `The most traded coins on Binance, after the close of ${dayName(day)}.` +
        (problem === null ? "" : ` A newer list could not be made: ${problem}.`);
  const key = JSON.stringify([list, ai, chosen]);
  if ($("coins-rows").dataset.key !== key) {
    $("coins-rows").dataset.key = key;
    const focused = document.activeElement?.name === "coin";
    $("coins-rows").replaceChildren(
      ...list.map((c) => {
        const row = el("tr", c.coin === chosen ? "chosen" : "");
        const head = el("th");
        head.scope = "row";
        const label = el("label", "coin-pick");
        const radio = el("input");
        Object.assign(radio, { type: "radio", name: "coin", value: c.coin, checked: c.coin === chosen });
        radio.addEventListener("change", () => choose(c.coin));
        label.append(radio, el("span", "", c.coin));
        if (ai?.picks.some((p) => p.coin === c.coin)) label.append(el("span", "coin-tag", "AI pick"));
        head.append(label);
        const running = c.signal === "START" || c.signal === "KEEP RUNNING";
        row.append(head, el("td", "", running ? "buy" : "wait"), el("td", "", volumeOf(c.volume)));
        row.append(el("td", "", percent(c.move)), el("td", colour(c.year), signed(c.year)));
        row.append(el("td", colour(c.rule), signed(c.rule)));
        return row;
      }),
    );
    if (focused) document.querySelector("input[name=coin]:checked")?.focus();
  }

  const lines = [];
  if (ai) {
    lines.push(ai.summary);
    if (ai.picks.length === 0) lines.push("It picks nothing today.");
    for (const p of ai.picks) lines.push(`${p.coin}: ${p.why} The risk: ${p.risk}`);
  } else if (!aiReady) {
    lines.push(
      "Not set up. Add OPENAI_API_KEY on the server, as the README explains. The list works without it.",
    );
  } else if (aiProblem !== null) {
    lines.push(`No answer from the AI today: ${aiProblem}. The list works without it.`);
  } else {
    lines.push(busy ? "It is reading today's list…" : "Not ready yet.");
  }
  $("ai-text").replaceChildren(...lines.map((text) => el("p", "", text)));
  $("ai-score").textContent = score
    ? `${scoreDays} days after its picks, the price had moved ${signed(score.coin)} on average; BTC ${signed(score.btc)} (${score.picks} picks).`
    : picks > 0
      ? `Its picks are compared with BTC after ${scoreDays} days. None is that old yet.`
      : "";
  renderStart(s);
}

function renderStart(s) {
  const mine = s.traders.find((t) => t.asset === chosen);
  const trading = Boolean(mine) && !mine.unreadable && mine.stopped === null;
  const used = s.traders.filter((t) => t.asset !== chosen && (holds(t) || t.stopped === null)).length;
  $("start-label").textContent = `Amount to trade in ${chosen}, in USDT`;
  $("start-go").textContent = trading ? `Change ${chosen} to this amount` : `Start trading ${chosen}`;
  const blocked =
    mine && holds(mine)
      ? `It already trades ${chosen}. Sell that first to change the amount.`
      : used >= s.maxCoins
        ? `It already trades ${s.maxCoins} coins, which is the most. Stop one first.`
        : null;
  $("start-hint").textContent =
    blocked ?? "Begin with 20 to 50 USDT for each coin. Add more only after one full buy and sell.";
  $("start-go").disabled = blocked !== null || s.jobs.some((j) => j.asset === chosen || j.asset === "");
}

/** Chooses a coin for the picker and the chart; `write` goes on to the amount. */
function choose(coin, write = false) {
  chosen = coin;
  if (latest) render(latest);
  if (write) $("start-amount").focus();
  void refresh();
}
$("chart-coin").addEventListener("change", () => choose($("chart-coin").value));

function render(s) {
  const { headline: h, check, grid, results } = s;
  $("headline").textContent = h.title;
  $("headline").className = `headline headline-${h.tone}`;
  $("headline-detail").textContent = h.detail;
  renderOutcomes(s);
  renderMarket(s);

  const boxes = s.traders.map((t) => renderTrader(t, s));
  if (boxes.length !== $("traders").children.length || boxes.some((b, i) => $("traders").children[i] !== b)) {
    $("traders").replaceChildren(...boxes);
  }
  show($("no-traders"), s.traders.length === 0);
  show($("check"), s.traders.length > 0);
  $("check").disabled = check.running;
  $("check").textContent = check.running ? "Checking…" : "Check now";
  show($("sell-everything"), s.traders.filter(holds).length > 1);
  $("check-line").textContent = [
    check.last
      ? `Last check ${when(check.last.at)}${check.last.problem === null ? ", all well." : ", failed."}`
      : "",
    `Next check ${check.next <= s.now ? "now" : time(check.next)}.`,
  ].join(" ");
  show($("watchdog"), !s.watchdog);
  renderCoins(s);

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
  const { status, body } = await api(`/api/status?coin=${chosen}`);
  if (status === 401) return toGate();
  if (status === 200) {
    const finished =
      latest && (body.jobs.length < latest.jobs.length || (latest.check.running && !body.check.running));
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
  const soon =
    latest &&
    (latest.jobs.length > 0 || latest.check.running || latest.coins.busy || latest.market.at === null);
  timer = setTimeout(refresh, soon ? 2_000 : 10_000);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && latest) void refresh();
});

// ---- history ---------------------------------------------------------------

const KINDS = {
  trader: "Trader",
  daily: "Daily message",
  record: "You recorded",
  ai: "AI analysis",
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
  const coin = chosen;
  ask({
    title: `Trade ${amount} USDT of real money in ${coin}?`,
    lines: [
      "It checks your key, your balance and both order types first.",
      `It buys ${coin} at the next hourly check if ${coin} is above its average, with a stop-loss 25% below the price.`,
      "It stops for good if it loses half of this amount.",
      ...(latest.traders.some((t) => t.asset === coin) ? ["Its own result starts again from zero."] : []),
    ],
    go: `Start trading ${coin}`,
    body: { action: "start", coin, args: [amount] },
    then: () => $("start-form").reset(),
  });
});

const NOT_TOUCHED = "It does not touch your Binance grid or coins you bought yourself.";
const checkRunning = () =>
  latest.check.running ? ["A check is running. The sale may wait until it has finished."] : [];

function askSell(asset) {
  const t = latest.traders.find((x) => x.asset === asset);
  if (!holds(t)) {
    ask({
      title: `Stop trading ${asset}?`,
      lines: [`It holds no ${asset}, so nothing is sold. It buys none until you start it again.`],
      go: `Stop trading ${asset}`,
      alarm: true,
      body: { action: "sell-all", coin: asset },
    });
    return;
  }
  const worth = t.value === null ? "" : `, about ${money(t.value - t.cash)} USDT,`;
  ask({
    title: `Sell all ${asset}?`,
    lines: [
      `Sells ${amountOf(t.coin)} ${asset}${worth} at the market price.`,
      `Then it stops and buys no ${asset} until you start it again.`,
      NOT_TOUCHED,
      ...checkRunning(),
    ],
    go: `Sell all ${asset}`,
    alarm: true,
    body: { action: "sell-all", coin: asset },
  });
}

$("sell-everything").addEventListener("click", () =>
  ask({
    title: "Sell everything?",
    lines: [
      `Sells all it holds at the market price: ${latest.traders
        .filter(holds)
        .map((t) => t.asset)
        .join(", ")}.`,
      "Then every coin stops, and nothing is bought until you start one again.",
      NOT_TOUCHED,
      ...checkRunning(),
    ],
    go: "Sell everything",
    alarm: true,
    body: { action: "sell-all" },
  }),
);

function askResume(asset) {
  ask({
    title: `Resume buying ${asset}?`,
    lines: [`It may buy ${asset} again at the next hourly check.`],
    go: "Resume buying",
    body: { action: "resume", coin: asset },
  });
}

$("check").addEventListener("click", async () => {
  if (await act({ action: "check" }, $("offline"))) await refresh();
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
