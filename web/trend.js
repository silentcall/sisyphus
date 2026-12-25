// The page of the trading bots. The server decides what is true and what is allowed;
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
/** The coin on the "New bot" page. */
let chosen = "BTC";
/** "trend" or "dip": the strategy on that page. */
let strategy = "trend";
const kind = (dip) => (dip ? "dip buyer" : "trend bot");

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

// ---- pages -----------------------------------------------------------------

const PAGES = { home: "home", new: "new", hand: "hand", history: "past" };

function openPage() {
  const name = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : "home";
  for (const [page, id] of Object.entries(PAGES)) show($(id), page === name);
  for (const link of document.querySelectorAll(".nav-item")) {
    if (link.hash === `#${name}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", openPage);
openPage();

// ---- charts ----------------------------------------------------------------

const W = 900;
const H = 300;
const PAD = 14;

/**
 * Lines over time in `host`, with a cursor for pointer and arrow keys that says that moment in words,
 * and a table when `columns` are given. draw() takes:
 *   points   [{ at, ... }], oldest first
 *   lines    [{ pick, className, tag, strong }], drawn in this order
 *   levels   [{ value, className, tag }], straight lines across; `include` only widens the scale
 *   say      words for one point; `last` is true for the newest
 *   cells    the table cells of one point, the first one is the row's name
 */
function lineChart(host, { label, columns, small }) {
  const box = el("div", `chart market-chart${small ? " chart-small" : ""}`);
  box.setAttribute("role", "img");
  box.setAttribute("aria-label", `${label} Use the arrow keys to read one moment at a time.`);
  box.tabIndex = 0;
  const from = el("span");
  const dates = el("p", "chart-dates");
  dates.append(from, el("span", "", "Now"));
  // The words of a reading take the place of the dates, so that nothing moves.
  const words = el("p", "chart-dates chart-words");
  host.append(box, dates, words);
  const tell = (text) => {
    if (words.textContent !== text) words.textContent = text;
    show(words, text !== "");
    show(dates, text === "");
  };
  const body = el("tbody");
  if (columns) {
    const details = el("details", "all-settings");
    const scroll = el("div", "table-scroll table-short");
    const table = el("table", "days-table");
    const head = el("tr");
    for (const name of columns) {
      const th = el("th", "", name);
      th.scope = "col";
      head.append(th);
    }
    const thead = el("thead");
    thead.append(head);
    table.append(thead, body);
    scroll.append(table);
    details.append(el("summary", "", "Show as a table"), scroll);
    host.append(details);
  }

  let now = null;
  const read = (index, visible = true) => {
    if (!now) return;
    const last = now.points.length - 1;
    now.index = Math.min(last, Math.max(0, index));
    const at = now.x(now.points[now.index]);
    now.cursor.setAttribute("x1", at);
    now.cursor.setAttribute("x2", at);
    now.cursor.setAttribute("visibility", visible ? "visible" : "hidden");
    tell(visible ? now.say(now.points[now.index], now.index === last) : "");
  };
  box.addEventListener("pointermove", (e) => {
    if (!now) return;
    const { left, width } = box.firstChild.getBoundingClientRect();
    const at = ((e.clientX - left) / width) * W;
    const off = (p) => Math.abs(now.x(p) - at);
    read(now.points.reduce((best, p, i) => (off(p) < off(now.points[best]) ? i : best), 0));
  });
  box.addEventListener("pointerleave", () => read(Infinity, false));
  // Read out only what the reader asks for, not every new price.
  box.addEventListener("focus", () => {
    words.setAttribute("aria-live", "polite");
    read(Infinity);
  });
  box.addEventListener("blur", () => {
    words.removeAttribute("aria-live");
    read(Infinity, false);
  });
  box.addEventListener("keydown", (e) => {
    const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!move || !now) return;
    e.preventDefault();
    read(now.index + move);
  });

  return {
    /** `key` names what is shown: the same thing is not redrawn under a reader's pointer. */
    draw({ key, points, lines, levels = [], include = [], say, cells }) {
      const reading = document.activeElement === box || box.matches(":hover");
      if (now?.key === key && reading) return;
      box.replaceChildren();
      now = null;
      if (points.length < 2) {
        tell("Nothing to draw yet.");
        body.replaceChildren();
        return;
      }
      const values = [...lines.flatMap((l) => points.map(l.pick)), ...levels.map((l) => l.value), ...include];
      const low = Math.min(...values);
      const high = Math.max(...values);
      const [start, end] = [points[0].at, points.at(-1).at];
      const x = (p) => ((p.at - start) / (end - start || 1)) * W;
      const y = (v) => PAD + ((high - v) / (high - low || 1)) * (H - 2 * PAD);

      const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" }, "chart-svg");
      const tag = (value, text, className) => {
        const node = el("span", `chart-tag ${className}`, text);
        const top = (y(value) / H) * 100;
        node.style.top = `${top}%`;
        box.append(node);
        return { node, top };
      };
      const across = (value, className) =>
        root.append(svg("line", { x1: 0, x2: W, y1: y(value), y2: y(value) }, className));
      const most = small ? 3 : 4;
      const step = [1, 2, 2.5, 5, 10, 20]
        .map((m) => m * 10 ** Math.floor(Math.log10((high - low) / 3 || 1)))
        .find((s) => (high - low) / s <= most);
      let room = 0;
      for (let n = Math.ceil(low / step); n * step <= high; n++) {
        across(n * step, "chart-grid");
        const text = (n * step || 0).toLocaleString("en-US", { maximumSignificantDigits: 6 });
        tag(n * step, text, "chart-scale");
        room = Math.max(room, text.length);
      }
      host.style.setProperty("--scale", `${room}ch`);
      for (const l of levels) across(l.value, l.className);
      for (const l of lines) {
        const path = points.map((p) => `${x(p).toFixed(1)},${y(l.pick(p)).toFixed(1)}`).join(" ");
        root.append(svg("polyline", { points: path }, l.className));
      }
      const cursor = svg("line", { x1: W, x2: W, y1: 0, y2: H, visibility: "hidden" }, "chart-cursor");
      root.append(cursor);
      box.prepend(root);

      // The names sit at the right end, pushed apart when two lines meet there.
      const ends = [
        ...lines.map((l) => tag(l.pick(points.at(-1)), l.tag, l.strong ? "chart-name strong" : "chart-name")),
        ...levels.filter((l) => l.tag).map((l) => tag(l.value, l.tag, "chart-name")),
      ].sort((a, b) => a.top - b.top);
      const apart = small ? 15 : 9;
      let at = apart / 2;
      for (const e of ends) {
        e.top = Math.max(e.top, at);
        at = e.top + apart;
      }
      at = 100 - apart / 2;
      for (const e of ends.toReversed()) {
        e.top = Math.min(e.top, at);
        at = e.top - apart;
        e.node.style.top = `${e.top}%`;
      }

      now = { key, points, x, cursor, say, index: points.length - 1 };
      from.textContent = date(start);
      read(Infinity, false);
      if (columns) {
        body.replaceChildren(
          ...points.toReversed().map((p) => {
            const row = el("tr");
            const [name, ...rest] = cells(p);
            const head = el("th", "", name);
            head.scope = "row";
            row.append(head, ...rest.map((text) => el("td", "", text)));
            return row;
          }),
        );
      }
    },
  };
}

/** The price of one coin against its average. */
function priceChart(chart, asset, points, stopAt) {
  chart.draw({
    key: asset,
    points: points.map((p) => ({ ...p, at: Date.parse(p.day) })),
    lines: [
      { pick: (p) => p.average, className: "chart-benchmark", tag: "average" },
      { pick: (p) => p.close, className: "chart-price", tag: asset, strong: true },
    ],
    levels: stopAt === null ? [] : [{ value: stopAt, className: "chart-stop", tag: "stop-loss" }],
    say: (p, last) =>
      `${last ? "Today so far" : dayName(p.day)}: ${asset} ${priceOf(p.close)}, average ${priceOf(p.average)}`,
  });
}

const plus = (n) => `${n < 0 ? "-" : "+"}${money(Math.abs(n))}`;
const earnedChart = lineChart($("earned-chart"), {
  label: "Line chart of what your bots earned, in USDT, against the same money in BTC.",
  columns: ["Time", "Your bots", "The same money in BTC"],
});
const yearChart = lineChart($("year-chart"), {
  label: "Line chart of 100 USDT over 12 months, with this bot and with just holding the coin.",
  columns: ["Day", "This bot", "Just holding"],
  small: true,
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

const NAMES = {
  start: "Start the bot",
  "start-dip": "Start the dip buyer",
  "sell-all": "Sell and stop",
  pause: "Pause",
  resume: "Resume",
};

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

// ---- home ------------------------------------------------------------------

const ruleOf = (c) => (strategy === "dip" ? c.dip : c.rule);
const buys = (c) => c.signal === "START" || c.signal === "KEEP RUNNING";
const holds = (t) => t.unreadable || t.holding || t.pending;
const moved = (n) => `${n < 0 ? "lost" : "earned"} ${money(Math.abs(n))} USDT`;
const even = (n) => Math.abs(n) < 0.005;

/** The page opens with the money, in a sentence. */
function moneySentence({ total, traders, coins }) {
  if (total === null && traders.length === 0) {
    const today = coins.list.filter((c) => buys(c)).map((c) => c.coin);
    return [
      "No bot is running yet",
      "Choose a coin and an amount, and your first bot starts at the next hourly check." +
        (today.length > 0 ? ` Coins it would buy today: ${today.join(", ")}.` : ""),
    ];
  }
  if (total === null) return ["Nothing is counted yet", "The first check begins the count."];
  if (total.error !== null) return ["Your result cannot be shown", total.error];
  if (total.earned === null)
    return [
      "Your result is not known right now",
      "A price or a record is missing. The next check tries again.",
    ];
  const title = even(total.earned)
    ? "Your bots are where they started"
    : `Your bots have ${moved(total.earned)}`;
  const inside =
    total.inBots > 0 ? `${money(total.inBots)} USDT is in them now.` : "No money is in a bot now.";
  const btc = even(total.held) ? "be where it started" : `have ${moved(total.held)}`;
  return [title, `${inside} The same money in BTC would ${btc}.`];
}

function renderTotal(s) {
  const { total: t, limit, check } = s;
  const [title, detail] = moneySentence(s);
  if ($("headline").textContent !== title) $("headline").textContent = title;
  $("headline-detail").textContent = detail;

  const counted = t !== null && t.error === null;
  show($("earned"), counted);
  const empty = t === null && s.traders.length === 0;
  show($("first-bot"), empty);
  show($("home-top"), !empty);
  show($("bots-section"), !empty);
  if (counted) {
    $("earned-title").textContent = `Earned since ${date(t.since)}, in USDT`;
    earnedChart.draw({
      key: "earned",
      points: t.points,
      lines: [
        { pick: (p) => p.held, className: "chart-benchmark", tag: "in BTC" },
        { pick: (p) => p.earned, className: "chart-equity", tag: "your bots", strong: true },
      ],
      levels: [{ value: 0, className: "chart-level" }],
      include: [-1, 1],
      say: (p, last) => `${last ? "Now" : when(p.at)}: your bots ${plus(p.earned)}, in BTC ${plus(p.held)}`,
      cells: (p) => [when(p.at), plus(p.earned), plus(p.held)],
    });
  }

  show($("limit-meter"), limit !== null && limit.at !== null);
  show($("limit-note"), limit !== null);
  if (limit === null) {
    $("limit-line").textContent = s.traders.some((t) => !t.over)
      ? "No bot is running. What a stopped one still holds is sold at the next check."
      : "No bot is running, so none of your money is at risk here.";
  } else {
    const known = limit.at !== null;
    const used = known ? Math.min(1, Math.max(0, limit.down / limit.at)) : 0;
    const share = `${Math.round(s.maxLoss * 100)}% of the money your running bots were given`;
    $("limit-line").textContent = known
      ? `All bots sell and stop if together they are down ${money(limit.at)} USDT.`
      : "It is not known how much of the shared loss limit is used, because a price or a record is missing.";
    $("limit-meter").setAttribute("aria-valuenow", Math.round(used * 100));
    $("limit-used").style.width = `${used * 100}%`;
    $("limit-meter").classList.toggle("meter-high", used >= 0.75);
    $("limit-note").textContent = !known
      ? `The limit is ${share}.`
      : even(Math.max(0, limit.down))
        ? `None of it is used. It is ${share}.`
        : `${Math.round(used * 100)}% of it is used. It is ${share}.`;
  }
  const clock = (ms) => (date(ms) === date(s.now) ? time(ms) : when(ms));
  $("check-line").textContent = [
    check.last
      ? `Last check ${clock(check.last.at)}${check.last.problem === null ? ", all well." : ", failed."}`
      : "",
    `Next check ${check.next <= s.now ? "now" : clock(check.next)}.`,
  ].join(" ");
}

/** One card per bot, kept between refreshes so that a button never loses the focus. */
const cards = new Map();

function botCard(asset) {
  const box = el("article", "card bot");
  const head = el("div", "bot-head");
  const result = el("p", "bot-result");
  const name = el("h4", "bot-name");
  head.append(name, result);
  const state = el("p");
  const title = el("strong");
  const detail = el("span");
  state.append(title, " ", detail);
  const picture = el("div");
  const rows = el("dl", "facts");
  const actions = el("div", "actions");
  const button = (text, run, className = "button") => {
    const b = el("button", className, text);
    b.type = "button";
    b.addEventListener("click", run);
    actions.append(b);
    return b;
  };
  const card = {
    box,
    name,
    result,
    state,
    title,
    detail,
    picture,
    chart: lineChart(picture, {
      label: `Line chart of the ${asset} price, its 50-day average and any stop-loss over 90 days.`,
      small: true,
    }),
    rows,
    pause: button("Pause new buys", async () => {
      if (await act({ action: "pause", coin: asset }, detail)) await refresh();
    }),
    resume: button("Resume buying", () => askResume(asset)),
    change: button("Change the amount", () => {
      location.hash = "#new";
      choose(asset, true);
    }),
    sell: button("", () => askSell(asset), "button button-sell"),
  };
  box.append(head, state, picture, rows, actions);
  return card;
}

const resultOf = (t) => {
  const gain = t.value - t.money;
  return [
    `${plus(gain)} (${signed(gain / t.money)})`,
    even(gain) ? "" : gain > 0 ? "figure-up" : "figure-down",
  ];
};

function renderBot(t, s) {
  if (!cards.has(t.asset)) cards.set(t.asset, botCard(t.asset));
  const b = cards.get(t.asset);
  const job = s.jobs.find((j) => j.asset === t.asset || j.asset === "");
  const alarm = t.headline.tone === "alarm";
  b.name.textContent = t.unreadable ? `${t.asset} bot` : `${t.asset} ${kind(t.dip)}`;
  b.title.textContent = `${t.headline.title}.`;
  notice(b.detail, t.headline.detail);
  b.state.className = alarm ? "notice notice-alarm" : "bot-state";
  const known = !t.unreadable && t.value !== null;
  const [text, className] = known ? resultOf(t) : ["", ""];
  b.result.textContent = text;
  b.result.className = `bot-result ${className}`;
  show(b.picture, !t.unreadable);
  if (!t.unreadable) priceChart(b.chart, t.asset, t.points, t.stopAt);

  const rows = [];
  if (!t.unreadable) {
    rows.push(["You gave it", `${money(t.money)} USDT`]);
    if (t.value !== null) rows.push(["Worth now", `${money(t.value)} USDT`]);
    if (t.dip && t.holding) rows.push(["Buys made", `${t.dip.buys} of ${t.dip.most}`]);
    if (t.holding) rows.push(["Holds", `${amountOf(t.coin)} ${t.asset}`]);
    const today = t.points.at(-1);
    if (today) rows.push([`${t.asset} price`, priceOf(today.close)]);
    if (today) rows.push(["50-day average", priceOf(today.average)]);
    if (t.holding) rows.push(["Stop-loss", t.stopSet ? priceOf(t.stopAt) : "NOT SET"]);
    if (t.pending) rows.push(["Last order", "Result not known yet"]);
    if (t.waitUntil !== null) rows.push(["Buys again after", when(t.waitUntil)]);
    if (t.paused) rows.push(["New buys", "Paused"]);
  }
  facts(b.rows, rows);
  b.rows.classList.toggle("facts-wide", rows.length > 4);
  const trades = !t.unreadable && t.stopped === null;
  show(b.pause, trades && !t.paused);
  show(b.resume, trades && t.paused);
  show(b.change, trades && !holds(t));
  show(b.sell, !t.unreadable);
  b.sell.textContent = holds(t) ? "Sell and stop" : "Stop this bot";
  for (const x of [b.pause, b.resume, b.change]) x.disabled = Boolean(job);
  b.sell.disabled = job?.command === "sell-all";
  return b.box;
}

function renderBots(s) {
  const running = s.traders.filter((t) => !t.over);
  const finished = s.traders.filter((t) => t.over);
  const boxes = running.map((t) => renderBot(t, s));
  if (boxes.length !== $("bots").children.length || boxes.some((b, i) => $("bots").children[i] !== b)) {
    $("bots").replaceChildren(...boxes);
  }
  show($("no-bots"), running.length === 0);
  show($("finished"), finished.length > 0);
  $("finished-title").textContent = `Finished bots (${finished.length})`;
  $("finished-rows").replaceChildren(
    ...finished.map((t) => {
      const row = el("li", "history-row finished-row");
      const [text, className] = resultOf(t);
      row.append(el("strong", "", `${t.asset} ${kind(t.dip)}`), el("span", className, text));
      row.append(
        el(
          "p",
          "history-text",
          `Started ${date(t.startedAt)} with ${money(t.money)} USDT. ${t.headline.detail}`,
        ),
      );
      return row;
    }),
  );
  show($("safety-actions"), running.length > 0);
  $("sell-everything").disabled = s.jobs.some((j) => j.asset === "");
  $("sell-everything").textContent = running.some(holds) ? "Sell everything" : "Stop every bot";
  $("check").disabled = s.check.running;
  $("check").textContent = s.check.running ? "Checking…" : "Check now";
  show($("watchdog"), !s.watchdog);
}

// ---- new bot ---------------------------------------------------------------

function renderMarket(s) {
  const { market, coins } = s;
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
  $("market-line").textContent = market.asset === chosen ? parts.join(" ") : "";
  const dip = strategy === "dip";
  $("chosen-title").textContent = `${dip ? "Dip buyer" : "Trend bot"} on ${chosen}`;
  $("strategy-line").textContent = dip
    ? `Splits your money into ${s.dip.buys} equal buys. The first comes after two days in a row close above the 50-day average, each next one when the price is ${Math.round(s.dip.gap * 100)}% below the last buy. Sells everything when a day closes below the average, or 25% under the first buy. In our tests it fell less than the trend bot, but also earned less.`
    : "Buys once, after two days in a row close above the 50-day average. Sells when a day closes below it, or 25% under the price it paid.";
  const facts12 = coins.list.find((c) => c.coin === chosen);
  // Right after another coin is chosen, the curve on hand is still the last one's.
  const ready = facts12 !== undefined && market.asset === chosen && coins.curve.length > 1;
  show($("year"), ready);
  if (!ready) return;
  const became = (r, fall) => `${money(100 * (1 + r))}, deepest fall ${percent(fall)}`;
  facts($("year-facts"), [
    [
      "With this bot, after costs",
      dip ? became(facts12.dip, facts12.dipFall) : became(facts12.rule, facts12.ruleFall),
    ],
    [`Just holding ${chosen}`, became(facts12.year, facts12.fall)],
  ]);
  yearChart.draw({
    key: `${chosen} ${strategy}`,
    points: coins.curve.map((p) => (dip ? { ...p, rule: p.dip } : p)),
    lines: [
      { pick: (p) => 100 * p.hold, className: "chart-benchmark", tag: "holding" },
      { pick: (p) => 100 * p.rule, className: "chart-equity", tag: "this bot", strong: true },
    ],
    levels: [{ value: 100, className: "chart-level" }],
    say: (p, last) =>
      `${last ? "Last close" : date(p.at)}: this bot ${money(100 * p.rule)}, just holding ${money(100 * p.hold)}`,
    cells: (p) => [date(p.at), money(100 * p.rule), money(100 * p.hold)],
  });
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
  const key = JSON.stringify([list, ai, chosen, strategy]);
  $("rule-head").textContent = strategy === "dip" ? "Dip buyer, 12 months" : "Trend bot, 12 months";
  if ($("coins-rows").dataset.key !== key) {
    $("coins-rows").dataset.key = key;
    const focused = document.activeElement?.name === "coin";
    $("coins-rows").replaceChildren(
      ...list.map((c) => {
        const row = el("tr", c.coin === chosen ? "chosen" : "");
        // The whole row chooses the coin; a click on the label does so by itself.
        row.addEventListener("click", (e) => e.target.closest("label") ?? row.querySelector("input").click());
        const head = el("th");
        head.scope = "row";
        const label = el("label", "coin-pick");
        const radio = el("input");
        Object.assign(radio, { type: "radio", name: "coin", value: c.coin, checked: c.coin === chosen });
        radio.addEventListener("change", () => choose(c.coin));
        label.append(radio, el("span", "", c.coin));
        if (ai?.picks.some((p) => p.coin === c.coin)) label.append(el("span", "coin-tag", "AI pick"));
        head.append(label);
        row.append(head, el("td", "", buys(c) ? "buy" : "wait"));
        row.append(el("td", colour(ruleOf(c)), signed(ruleOf(c))), el("td", colour(c.year), signed(c.year)));
        row.append(el("td", "", volumeOf(c.volume)), el("td", "", percent(c.move)));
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
  const used = s.traders.filter((t) => t.asset !== chosen && !t.over).length;
  $("start-label").textContent = trading ? "New amount in USDT" : "Amount in USDT";
  $("start-go").textContent = trading
    ? "Change the amount"
    : `Start the ${chosen} ${kind(strategy === "dip")}`;
  const blocked =
    mine && holds(mine)
      ? `Your ${chosen} bot holds ${chosen}. Sell that first to change its amount.`
      : used >= s.maxCoins
        ? `${s.maxCoins} bots are running, which is the most. Stop one first.`
        : null;
  $("start-hint").textContent =
    blocked ??
    (strategy === "dip"
      ? "Begin with 50 USDT, the least a dip buyer needs. Add more only after one full buy and sell."
      : "Begin with 20 to 50 USDT for each bot. Add more only after one full buy and sell.");
  $("start-go").disabled = blocked !== null || s.jobs.some((j) => j.asset === chosen || j.asset === "");
}

for (const radio of document.querySelectorAll("input[name=strategy]")) {
  radio.addEventListener("change", () => {
    strategy = radio.value;
    if (latest) render(latest);
  });
}

/** Chooses a coin for a new bot; `write` goes on to the amount. */
function choose(coin, write = false) {
  chosen = coin;
  const mine = write && latest?.traders.find((t) => t.asset === coin);
  if (mine) {
    strategy = mine.dip ? "dip" : "trend";
    document.querySelector(`input[name=strategy][value=${strategy}]`).checked = true;
  }
  if (latest) render(latest);
  if (write) $("start-amount").focus();
  void refresh();
}

function render(s) {
  const { headline: h, grid, results } = s;
  const urgent = h.tone === "alarm" || h.tone === "warn";
  show($("alert"), urgent);
  $("alert").className = `alert alert-${h.tone}`;
  if ($("alert-title").textContent !== h.title) $("alert-title").textContent = h.title;
  if ($("alert-detail").textContent !== h.detail) $("alert-detail").textContent = h.detail;
  renderOutcomes(s);
  renderTotal(s);
  renderBots(s);
  renderCoins(s);
  renderMarket(s);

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
  const dip = strategy === "dip";
  ask({
    title: `Start the ${coin} ${kind(dip)} with ${amount} USDT of real money?`,
    lines: [
      "It checks your key, your balance and both order types first.",
      dip
        ? `It spends a fifth on ${coin} at the next hourly check if ${coin} is above its average, and up to four more equal parts if the price falls. Its stop-loss is 25% below the first buy.`
        : `It buys ${coin} at the next hourly check if ${coin} is above its average, with a stop-loss 25% below the price.`,
      `It sells and stops if it loses half of this amount, or if all running bots together are down ${Math.round(latest.maxLoss * 100)}%.`,
      ...(latest.traders.some((t) => t.asset === coin)
        ? ["The card then counts from zero. What this bot earned or lost before stays in your total."]
        : []),
    ],
    go: `Start the ${coin} ${kind(dip)}`,
    body: { action: dip ? "start-dip" : "start", coin, args: [amount] },
    then: () => {
      $("start-form").reset();
      location.hash = "#home";
    },
  });
});

const NOT_TOUCHED = "It does not touch your Binance grid or coins you bought yourself.";
const checkRunning = () =>
  latest.check.running ? ["A check is running. The sale may wait until it has finished."] : [];

function askSell(asset) {
  const t = latest.traders.find((x) => x.asset === asset);
  if (!holds(t)) {
    ask({
      title: `Stop the ${asset} bot?`,
      lines: [`It holds no ${asset}, so nothing is sold. It buys none until you start it again.`],
      go: `Stop the ${asset} bot`,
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

$("sell-everything").addEventListener("click", () => {
  const held = latest.traders.filter((t) => !t.over && holds(t)).map((t) => t.asset);
  ask({
    title: held.length > 0 ? "Sell everything?" : "Stop every bot?",
    lines: [
      held.length > 0
        ? `Sells all your bots hold at the market price: ${held.join(", ")}.`
        : "Your bots hold no coins, so nothing is sold.",
      "Then every bot stops, and nothing is bought until you start one again.",
      NOT_TOUCHED,
      ...checkRunning(),
    ],
    go: held.length > 0 ? "Sell everything" : "Stop every bot",
    alarm: true,
    body: { action: "sell-all" },
  });
});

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
