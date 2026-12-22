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
const {
  LOG_PAGE_CAP,
  backtestPresentation,
  amountText,
  moneyText,
  configValueState,
  credentialAlarms,
  credentialFix,
  credentialRowPresentation,
  describeEvent,
  drawdownSpan,
  duration,
  equityPresentation,
  gridPreview,
  hasUnsavedEdits,
  healthItems,
  isolatedPoints,
  marketChartGeometry,
  marketConditions,
  setupRows,
  settingCaption,
  suggestedRange,
  mergeEvents,
  olderButtonState,
  orderView,
  performancePresentation,
  priceText,
  priceChartGeometry,
  resolveRoute,
  seriesPath,
  stagedBanner,
  stagedBaselineValue,
} = globalThis.SisyphusUiLogic;

const $ = (id) => document.getElementById(id);

/** The HTML constructor in this file, and it cannot set markup. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** The SVG constructor (23.4). Attributes come from numbers this page
 *  computed and from fixed strings; nothing here parses markup either. */
const SVG_NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, className) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs ?? {})) node.setAttribute(key, String(value));
  if (className) node.setAttribute("class", className);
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

// The hash is untrusted. Only this closed switch decides which already-known
// nodes are shown; raw hash text is never a selector, id, class or content.
const ROUTES = Object.freeze({
  overview: { panelId: "overview-panel", navId: "nav-overview" },
  config: { panelId: "config-panel", navId: "nav-config" },
  logs: { panelId: "logs-panel", navId: "nav-logs" },
});
let activeRoute = resolveRoute(location.hash);
let routeVersion = 0;

function applyRoute() {
  const next = resolveRoute(location.hash);
  activeRoute = next;
  routeVersion += 1;
  for (const name of ["overview", "config", "logs"]) {
    const route = ROUTES[name];
    const selected = name === next;
    show($(route.panelId), selected);
    if (selected) $(route.navId).setAttribute("aria-current", "page");
    else $(route.navId).removeAttribute("aria-current");
  }
  if (!$("panel").hidden) requestRefresh();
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
        : `${level.side} ${level.qty === null || level.qty === undefined ? "unknown quantity" : amountText(level.qty, level.price, status.symbol)} at ${level.price}${pending ? ", pending" : ""}`,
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
    // 2026-09-29: the coin amount with its money value, "0.00014 BTC ($11.90)".
    const size =
      level.qty === null || level.qty === undefined ? "" : amountText(level.qty, level.price, status.symbol);
    rung.appendChild(el("span", "rung-size", side === null ? "" : pending ? "…" : size));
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
  // Review 2026-10-16: the chip says the price and nothing else. "out of range"
  // made it three times its gutter, so it covered the rung it sits on — and the
  // state is already said twice over: this chip turns alarm-red (.marker-out),
  // and the Market card's "Price in range" row reads "above/below the range
  // by N%" in words. The full sentence stays as the marker's tooltip.
  const price = $("marker-price");
  price.textContent = plain(mid);
  price.title = outside ? `${plain(mid)} — outside the grid range` : plain(mid);
  show(marker, true);
}

function figure(label, value, tone, rank = "secondary") {
  const wrap = el("div", `figure figure-${rank}`);
  wrap.appendChild(el("dt", "figure-label", label));
  wrap.appendChild(el("dd", ["figure-value", tone ?? ""].filter(Boolean).join(" "), value));
  return wrap;
}

let lastPerformance = null;

function renderFigures(status) {
  const list = $("figures");
  clear(list);
  const perf = status.perf ?? {};
  const tone = (n) => (typeof n !== "number" || n === 0 ? "" : n > 0 ? "figure-up" : "figure-down");
  const snap = lastPerformance;
  if (snap && snap.headline) {
    // 23.1: ONE honest headline — realized plus unrealized. "Grid profit"
    // (realized only) is a component beneath it, never the headline.
    const p = performancePresentation(snap);
    list.appendChild(figure("Total PnL", p.totalPnl, p.totalTone ? `figure-${p.totalTone}` : "", "earned"));
    list.appendChild(figure("Realized net", p.realized, tone(snap.headline.realizedNetQuote)));
    list.appendChild(figure("Unrealized", p.unrealized, tone(snap.headline.unrealizedQuote), "risk"));
    list.appendChild(
      figure("Return on allocation", p.returnOnAllocation, tone(snap.headline.returnOnAllocationPct)),
    );
    list.appendChild(figure("Fees paid", p.fees, "", "holding"));
    list.appendChild(figure("Running", p.running, ""));
    list.appendChild(figure("Resting orders", p.resting, ""));
    list.appendChild(figure("Cycles", p.cycles, ""));
    list.appendChild(figure("Capture, 7d", p.capture7d, "", "risk"));
    list.appendChild(
      figure("Loss budget used", p.drawdownBudget, p.drawdownTone ? "figure-warn" : "", "risk"),
    );
    show($("figures-note"), false);
  } else {
    list.appendChild(figure("Net today", money(perf.pnlToday), tone(perf.pnlToday), "earned"));
    list.appendChild(figure("Unrealized", money(perf.unrealized), tone(perf.unrealized), "risk"));
    notice($("figures-note"), "Decision data is not ready yet — showing the live status figures only.");
  }
  list.appendChild(
    figure("Loss budget", `${plain(perf.unrealizedLimit)}`, "" /* a limit is not a result */, "risk"),
  );
  list.appendChild(figure("Inventory", `${perf.inventoryBase ?? "—"}`, "", "holding"));
  if ((perf.unrepresentedBase ?? 0) > 0) {
    list.appendChild(
      figure(
        "Unprotected",
        `${perf.unrepresentedBase}`,
        "bad",
        "held base without a resting or pending SELL",
      ),
    );
  }
  list.appendChild(figure("Banked", plain(perf.banked), "", "holding"));
  if (!(snap && snap.headline)) {
    list.appendChild(figure("Net all time", money(perf.pnlAll), tone(perf.pnlAll)));
    list.appendChild(figure("Cycles today", perf.cyclesToday ?? "—"));
    list.appendChild(figure("Cycles all time", perf.cyclesAll ?? "—"));
  }
}

// ---- Section 23: decision data --------------------------------------------

const CHART_W = 320;
const CHART_H = 120;

function kv(list, label, value, className) {
  const wrap = el("div", "kv");
  wrap.appendChild(el("dt", "kv-label", label));
  wrap.appendChild(el("dd", ["kv-value", className ?? ""].filter(Boolean).join(" "), value));
  list.appendChild(wrap);
}

function renderEquity(snap) {
  const equity = snap.equity ?? {};
  const host = $("equity-chart");
  clear(host);
  const figures = $("equity-figures");
  clear(figures);
  const view = equityPresentation(equity);
  const points = Array.isArray(equity.points) ? equity.points : [];
  const values = points.map((p) => (typeof p.equityQuote === "number" ? p.equityQuote : null));
  const bh = equity.buyAndHold?.ok ? equity.buyAndHold.points.map((p) => p.equityQuote) : [];
  const all = [...values.filter((v) => v !== null), ...bh];
  $("equity-meta").textContent =
    points.length > 0 ? `${points[0].day} to ${points[points.length - 1].day}` : "";
  if (all.length > 0) {
    const range = { min: Math.min(0, ...all), max: Math.max(0, ...all) };
    const canvas = svg(
      "svg",
      { viewBox: `0 0 ${CHART_W} ${CHART_H}`, preserveAspectRatio: "none" },
      "chart-svg",
    );
    // The max-drawdown span, peak day to trough day, behind the lines (23.4).
    const span = drawdownSpan(points, equity.maxDrawdown, CHART_W);
    if (span) {
      canvas.appendChild(
        svg("rect", { x: span.x, y: 0, width: span.width, height: CHART_H }, "chart-drawdown"),
      );
    }
    const zero = seriesPath([0, 0], CHART_W, CHART_H, 6, range);
    canvas.appendChild(svg("path", { d: zero.d }, "chart-zero"));
    if (bh.length > 0) {
      canvas.appendChild(svg("path", { d: seriesPath(bh, CHART_W, CHART_H, 6, range).d }, "chart-benchmark"));
    }
    const bot = seriesPath(values, CHART_W, CHART_H, 6, range);
    canvas.appendChild(svg("path", { d: bot.d }, "chart-equity"));
    for (const point of isolatedPoints(bot.d)) {
      canvas.appendChild(svg("circle", { cx: point.x, cy: point.y, r: 3 }, "chart-equity-point"));
    }
    // A NULL day is a visible break, never a joined line (23.4).
    for (const gap of bot.gaps) {
      const x = 6 + (gap / Math.max(1, values.length - 1)) * (CHART_W - 12);
      canvas.appendChild(
        svg("line", { x1: x.toFixed(1), x2: x.toFixed(1), y1: 0, y2: CHART_H }, "chart-gap"),
      );
    }
    host.appendChild(canvas);
  }
  const gapNote = equity.missingDays?.length
    ? ` ${equity.missingDays.length} day(s) have no mark and break the line.`
    : "";
  $("equity-summary").textContent = view.ok
    ? `Equity over ${points.length} day(s): window return ${view.windowReturn}; ` +
      `max drawdown ${view.maxDrawdown}. Buy & hold ${view.buyAndHold}.${gapNote}`
    : `Equity unavailable: ${view.reason ?? "unknown"}.${gapNote}`;
  kv(figures, "Window return", view.windowReturn);
  kv(figures, "Max drawdown (equity)", view.maxDrawdown);
  kv(figures, "Buy & hold, same days", view.buyAndHold);
  kv(figures, "Head to head", view.headToHead);
  kv(figures, "Sharpe", view.sharpe);
  kv(figures, "Sortino", view.sortino);
  // 22.5 / 23.6: the disclaimer lives in the SAME card as the ratios, always.
  $("equity-disclaimer").textContent = view.disclaimer;
}

function renderPriceChart(snap) {
  const chart = snap.chart ?? {};
  const host = $("price-chart");
  clear(host);
  const geo = priceChartGeometry(chart, CHART_W, CHART_H);
  const closes = Array.isArray(chart.closes) ? chart.closes : [];
  $("price-meta").textContent =
    closes.length > 0 ? `${closes[0].day} to ${closes[closes.length - 1].day}` : "";
  if (geo === null) {
    $("price-summary").textContent = "No daily closes recorded yet.";
    return;
  }
  const canvas = svg(
    "svg",
    { viewBox: `0 0 ${CHART_W} ${CHART_H}`, preserveAspectRatio: "none" },
    "chart-svg",
  );
  if (geo.lowerY !== null && geo.upperY !== null) {
    const top = Math.min(Number(geo.upperY), Number(geo.lowerY));
    const height = Math.abs(Number(geo.lowerY) - Number(geo.upperY));
    canvas.appendChild(
      svg("rect", { x: 0, y: top.toFixed(1), width: CHART_W, height: height.toFixed(1) }, "chart-range"),
    );
  }
  for (const y of geo.levelYs)
    canvas.appendChild(svg("line", { x1: 0, x2: CHART_W, y1: y, y2: y }, "chart-level"));
  canvas.appendChild(svg("path", { d: geo.path }, "chart-price"));
  for (const point of isolatedPoints(geo.path)) {
    canvas.appendChild(svg("circle", { cx: point.x, cy: point.y, r: 3 }, "chart-price-point"));
  }
  for (const f of geo.fills) {
    canvas.appendChild(
      svg("circle", { cx: f.x, cy: f.y, r: 2.5 }, f.side === "SELL" ? "chart-fill-sell" : "chart-fill-buy"),
    );
  }
  host.appendChild(canvas);
  const levels = Array.isArray(chart.levels) ? chart.levels.length : 0;
  $("price-summary").textContent =
    `${closes.length} daily close(s) between ${geo.lo} and ${geo.hi}; ${levels} grid level(s) ` +
    `from ${chart.lowerBound} to ${chart.upperBound}; ${geo.outOfRangeDays} close(s) outside the range; ` +
    `${geo.fills.length} fill(s) marked.`;
}

// ---- Amendment 2026-09-27c: the Market card -----------------------------------
// The chart is drawn from the bot's own ring of closed 1m candles (no exchange
// call from here), the grid levels and resting sides from the status, and the
// readings from the safety check's own numbers. It shows; it decides nothing.

const MARKET_W = 640;
const MARKET_H = 220;
const MARKET_REFRESH_MS = 20_000;
let lastMarket = null;
let marketFetchedAt = 0;

function renderMarket(status) {
  const host = $("market-chart");
  clear(host);
  const mid = (Number(status?.bid) + Number(status?.ask)) / 2;
  const geo = lastMarket
    ? marketChartGeometry(
        lastMarket.candles,
        status?.levels,
        status?.lowerBound,
        status?.upperBound,
        mid,
        MARKET_W,
        MARKET_H,
        14,
      )
    : null;
  if (geo === null) {
    $("market-meta").textContent = "";
    $("market-summary").textContent = "Waiting for the first price history.";
  } else {
    const canvas = svg(
      "svg",
      { viewBox: `0 0 ${MARKET_W} ${MARKET_H}`, preserveAspectRatio: "none" },
      "chart-svg",
    );
    if (geo.lowerY !== null && geo.upperY !== null) {
      const top = Math.min(Number(geo.upperY), Number(geo.lowerY));
      const height = Math.abs(Number(geo.lowerY) - Number(geo.upperY));
      canvas.appendChild(
        svg("rect", { x: 0, y: top.toFixed(1), width: MARKET_W, height: height.toFixed(1) }, "chart-range"),
      );
    }
    for (const level of geo.levels) {
      const side =
        level.side === "BUY" ? "chart-level-buy" : level.side === "SELL" ? "chart-level-sell" : "chart-level";
      canvas.appendChild(svg("line", { x1: 0, x2: MARKET_W, y1: level.y, y2: level.y }, side));
    }
    canvas.appendChild(svg("path", { d: geo.path }, "chart-price"));
    if (geo.priceY !== null) {
      canvas.appendChild(svg("line", { x1: 0, x2: MARKET_W, y1: geo.priceY, y2: geo.priceY }, "chart-now"));
    }
    host.appendChild(canvas);
    for (const level of geo.levels) {
      const tag = el(
        "span",
        `chart-tag chart-tag-${level.side === "BUY" ? "buy" : level.side === "SELL" ? "sell" : "none"}`,
        priceText(level.price),
      );
      tag.style.top = `${((Number(level.y) / MARKET_H) * 100).toFixed(2)}%`;
      host.appendChild(tag);
    }
    const hours =
      geo.fromMs !== null && geo.toMs !== null ? Math.round((geo.toMs - geo.fromMs) / 3_600_000) : 0;
    $("market-meta").textContent = `last ${hours} h, one-minute closes`;
    const buys = geo.levels.filter((l) => l.side === "BUY").length;
    const sells = geo.levels.filter((l) => l.side === "SELL").length;
    $("market-summary").textContent =
      `Price between ${priceText(geo.lo)} and ${priceText(geo.hi)} on this chart; ` +
      `${buys} buy and ${sells} sell order(s) resting on the grid lines.`;
  }

  const list = $("conditions");
  clear(list);
  for (const item of marketConditions(status)) {
    const row = el("div", `condition condition-${item.tone}`);
    row.appendChild(el("dt", null, item.label));
    const dd = el("dd");
    dd.appendChild(el("span", "condition-value", item.value));
    if (item.limit) dd.appendChild(el("span", "condition-limit", item.limit));
    row.appendChild(dd);
    list.appendChild(row);
  }
}

async function refreshMarket(status) {
  if (Date.now() - marketFetchedAt >= MARKET_REFRESH_MS) {
    marketFetchedAt = Date.now();
    const res = await api("/api/market");
    if (res.status === 200 && Array.isArray(res.body?.candles)) lastMarket = res.body;
  }
  renderMarket(status);
}

function renderDays(snap) {
  const body = $("days-body");
  clear(body);
  const days = Array.isArray(snap.days) ? snap.days : [];
  show($("days-table"), days.length > 0);
  show($("days-empty"), days.length === 0);
  const pct = (n) => (typeof n === "number" ? `${n.toFixed(0)}%` : "—");
  for (const d of [...days].reverse()) {
    const tr = el("tr", d.partial ? "day-partial" : null);
    // A partial past day: the process was not running at its close, so its
    // mark and close are not that day's. Said in the row, not hidden.
    tr.appendChild(el("th", null, d.partial ? `${d.day} (partial)` : d.day)).setAttribute("scope", "row");
    tr.appendChild(el("td", null, d.cycles));
    tr.appendChild(
      el("td", typeof d.netQuote === "number" && d.netQuote < 0 ? "num-down" : null, money(d.netQuote)),
    );
    tr.appendChild(el("td", null, typeof d.captureRatio === "number" ? d.captureRatio.toFixed(2) : "—"));
    tr.appendChild(el("td", null, d.zigzagReversals));
    tr.appendChild(el("td", null, pct(d.outOfRangePct)));
    tr.appendChild(el("td", null, pct(d.gateRedPct)));
    // A NULL mark is printed as unknown — the one thing it must never be is 0.
    tr.appendChild(
      el(
        "td",
        typeof d.inventoryMtmQuote === "number" && d.inventoryMtmQuote < 0 ? "num-down" : null,
        typeof d.inventoryMtmQuote === "number" ? money(d.inventoryMtmQuote) : "unknown",
      ),
    );
    tr.appendChild(el("td", null, typeof d.lastClose === "number" ? d.lastClose : "—"));
    body.appendChild(tr);
  }
}

/** The masthead's second instrument. */
function renderHeroMoney(snap) {
  const node = $("hero-pnl");
  const detail = $("hero-pnl-detail");
  if (!snap || !snap.headline) {
    node.textContent = "—";
    node.className = "hero-money";
    detail.textContent = "Waiting for the first ledger snapshot.";
    return;
  }
  const p = performancePresentation(snap);
  node.textContent = p.totalPnl;
  node.className = p.totalTone ? `hero-money money-${p.totalTone}` : "hero-money";
  const running = p.running === "no orders yet" ? "" : ` Running ${p.running}.`;
  detail.textContent = `${p.returnOnAllocation}. Realized ${p.realized}, unrealized ${p.unrealized}.${running}`;
}

function renderPerformance(snap) {
  lastPerformance = snap;
  renderHeroMoney(snap);
  renderEquity(snap);
  renderPriceChart(snap);
  renderDays(snap);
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
    row.appendChild(
      el("span", "row-body", `${amountText(fill.qty, fill.avgPrice, status.symbol)} at ${fill.avgPrice}`),
    );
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
    // 24.1: a plain sentence and a tone. The raw engine text stays reachable
    // as the row's title here, and in full on the Logs route.
    const said = describeEvent(event, lastStatus?.symbol);
    const row = el("li", `row row-tone-${said.tone}`);
    row.appendChild(el("span", "row-time", clock(event.ts)));
    row.appendChild(el("span", "row-dot"));
    const body = el("span", "row-body", said.text);
    if (said.text !== said.raw) body.setAttribute("title", said.raw);
    row.appendChild(body);
    list.appendChild(row);
  }
}

// ---- 24.1: orders, cycles, health -------------------------------------------

function renderOrders(payload, status) {
  const list = $("orders");
  clear(list);
  const orders = Array.isArray(payload?.orders) ? [...payload.orders] : [];
  // Sells above buys, highest price first: the same reading order as the ladder.
  orders.sort((a, b) => Number(b.price) - Number(a.price));
  $("orders-count").textContent = orders.length > 0 ? String(orders.length) : "";
  show($("orders-empty"), orders.length === 0);
  const mid = status && status.bid > 0 && status.ask > 0 ? (status.bid + status.ask) / 2 : 0;
  const now = Date.now();
  for (const order of orders) {
    const v = orderView(order, mid, now, payload?.currentGeneration ?? null);
    const row = el("li", `row row-order row-${v.side === "BUY" ? "buy" : "sell"}`);
    row.appendChild(el("span", "row-side", v.side === "BUY" ? "Buy" : "Sell"));
    row.appendChild(
      el("span", "row-body", `${amountText(v.size, v.price, status?.symbol)} at ${v.price}, ${v.level}`),
    );
    row.appendChild(el("span", "row-meta", `${v.distance} from price, placed ${v.age}`));
    if (v.partial) row.appendChild(el("span", "row-flag", "partly filled"));
    list.appendChild(row);
  }
}

function renderCycles(payload) {
  const list = $("cycles");
  clear(list);
  const cycles = Array.isArray(payload?.cycles) ? payload.cycles : [];
  show($("cycles-empty"), cycles.length === 0);
  for (const c of cycles) {
    const row = el("li", "row row-cycle");
    row.appendChild(el("span", "row-time", clock(c.closedAt)));
    row.appendChild(el("span", "row-side", `grid ${c.level}`));
    const net = Number(c.pnlQuote);
    const sym = lastStatus?.symbol;
    // Review 2026-10-16: the result reads in the same money as the costs beside
    // it. A bare "+0.0741" next to "sold for $11.84" named no currency at all,
    // and on a coin-quoted pair it named the wrong one by implication.
    const signed = Number.isFinite(net)
      ? `${net >= 0 ? "+" : "\u2212"}${moneyText(Math.abs(net), sym)}`
      : "\u2014";
    const coin = amountText(c.qty, null, sym);
    const body = el(
      "span",
      "row-body",
      `${coin} bought for ${moneyText(c.buyQuote, sym)}, sold for ${moneyText(c.sellQuote, sym)}`,
    );
    row.appendChild(body);
    const result = el(
      "span",
      `row-net ${c.unvalued ? "" : net > 0 ? "num-up" : net < 0 ? "num-down" : ""}`.trim(),
      c.unvalued ? `${signed}, fee not valued yet` : `${signed} after ${moneyText(c.feeQuote, sym)} fees`,
    );
    row.appendChild(result);
    list.appendChild(row);
  }
}

let lastStatus = null;

function renderHealth() {
  const list = $("health");
  if (!list || !lastStatus) return;
  clear(list);
  const age = lastBeatAt > 0 ? Date.now() - lastBeatAt : NaN;
  for (const item of healthItems(
    lastStatus,
    age,
    POLL_MS,
    credentialAlarms(lastCredentials, lastStatus.mode),
  )) {
    const chip = el("li", `health-item health-${item.tone}`);
    chip.appendChild(el("span", "health-label", item.label));
    chip.appendChild(el("span", "health-value", item.value));
    list.appendChild(chip);
  }
}

// Theme (Amendment 2026-09-27b): theme.js already applied it before paint;
// this only reflects and changes the choice.
{
  const pick = $("theme");
  const theme = window.sisyphusTheme;
  if (pick && theme) {
    pick.value = theme.get();
    pick.addEventListener("change", () => theme.set(pick.value));
  }
}

// Activity tabs: one panel at a time, arrow keys move between tabs.
const ACTIVITY_TABS = ["orders", "cycles", "fills", "days", "performance", "log"];
function selectActivityTab(name, focus) {
  for (const tab of ACTIVITY_TABS) {
    const on = tab === name;
    const button = $(`tab-${tab}`);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    show($(`panel-${tab}`), on);
    if (on && focus) button.focus();
  }
}
for (const [index, tab] of ACTIVITY_TABS.entries()) {
  const button = $(`tab-${tab}`);
  button.addEventListener("click", () => selectActivityTab(tab, false));
  button.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    selectActivityTab(ACTIVITY_TABS[(index + step + ACTIVITY_TABS.length) % ACTIVITY_TABS.length], true);
  });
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
    because = (status.gate.reasons ?? []).join("; ");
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
  for (const id of ["stop", "rerange", "config-full-submit", "apply-settings"]) {
    const el = $(id);
    if (el) el.disabled = !settled;
  }
  lastSettled = settled;
  applyRestartGate();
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
    status.bid > 0 && status.ask > 0 ? `bid ${plain(status.bid)}, ask ${plain(status.ask)}` : "";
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
  renderHealth();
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
    row.appendChild(el("span", "row-time", `score ${Math.round(c.score)}`));
    row.appendChild(el("span", "row-side", c.symbol === payload.incumbent ? "current" : ""));
    const range =
      c.lowerBound === null || c.upperBound === null
        ? "no range could be worked out"
        : `range ${c.lowerBound} to ${c.upperBound}` +
          (c.stepPctAtTop === null ? "" : `, ${c.stepPctAtTop.toFixed(2)}% between grids`);
    row.appendChild(el("span", "row-body", `${c.symbol}: ${range}`));
    list.appendChild(row);
  }

  // The rejected half is often the more useful one: it says WHY, in the
  // scanner's own words, rather than leaving a symbol silently absent.
  for (const c of rejected.slice(0, 5)) {
    const row = el("li", "row row-rejected");
    row.appendChild(el("span", "row-time", `score ${Math.round(c.score)}`));
    row.appendChild(el("span", "row-side", "skipped"));
    row.appendChild(el("span", "row-body", `${c.symbol}: ${c.reasons.join("; ") || "not suitable"}`));
    list.appendChild(row);
  }
}

/** Sibling-instance links. The href comes from the server's validated value
 *  and is accepted here a second time: https only, or the link stays hidden. */
function renderPeerLinks(links) {
  for (const [key, id] of [
    ["paper", "nav-paper"],
    ["live", "nav-live"],
  ]) {
    const node = $(id);
    const url = typeof links?.[key] === "string" && links[key].startsWith("https://") ? links[key] : null;
    if (url === null) {
      node.setAttribute("href", "#");
      show(node, false);
      continue;
    }
    node.setAttribute("href", url);
    show(node, true);
  }
}

function renderStatus(status) {
  lastStatus = status;
  if (status && status.bid > 0 && status.ask > 0) previewPrice = (status.bid + status.ask) / 2;
  renderPeerLinks(status.links);
  const mode = $("mode");
  mode.textContent = status.mode ?? "";
  mode.className = status.mode === "LIVE" ? "mode mode-live" : "mode";
  $("panel").classList.toggle("panel-live", status.mode === "LIVE");
  $("symbol").textContent = status.symbol ?? "";
  renderPrice(status);
  renderVerdict(status);
  gateControls(status);
  if (activeRoute === "overview") {
    renderLadder(status);
    renderFigures(status);
    renderFills(status);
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
    const detail = Array.isArray(body.errors) ? body.errors.join("; ") : (body.error ?? "Request failed");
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
    config: "Saved. It takes effect when the bot restarts.",
    apply: "Saved and restarting. This page reconnects on its own once the engine is back.",
    restart: "Restarting. This page reconnects on its own once the engine is back.",
    rotate: "Re-ranging: cancelling orders, then restarting on the new range. Watch the log.",
  };
  notice($("panel-error"), done[action] ?? "Done. Watch the log below.");
  $("panel-error").className = "notice notice-ok";
  if (action === "config" || action === "apply" || action === "restart" || action === "rotate") {
    // After a save or a restart the boxes must reload from the server, not
    // keep whatever was typed.
    configFullTouched.clear();
  }
  if (action !== "stop" && action !== "restart" && action !== "apply") requestRefresh();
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
function configPayload(form, baseline = null) {
  const payload = {};
  for (const name of NUMERIC_FIELDS) {
    const raw = (form.elements[name]?.value ?? "").trim();
    if (raw === "") continue;
    const value = Number(raw);
    const problem = fieldError(name, value);
    if (problem !== null) return { error: `${name} ${problem}.`, field: name };
    if (baseline?.has(name) && baseline.get(name) === value) continue;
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

const CONFIG_STATE_IDS = Object.freeze({
  lowerBound: "lowerBound",
  upperBound: "upperBound",
  numGrids: "numGrids",
  quotePerOrder: "quotePerOrder",
  totalQuoteCapital: "totalQuoteCapital",
  maxDailyLossQuote: "maxDailyLossQuote",
  maxUnrealizedLossQuote: "maxUnrealizedLossQuote",
});
const REFUSED_IDS = Object.freeze({
  useTestnet: "refused-useTestnet",
  shadowMode: "refused-shadowMode",
  symbol: "refused-symbol",
  autopilotEnabled: "refused-autopilotEnabled",
});
const configFullTouched = new Set();
const configFullBaseline = new Map();
// What renderConfig last put into each settings box, to tell typed-but-unsaved
// from loaded. Restart is blocked while they differ.
const configFullLoaded = {};

function settingsFormValues() {
  const form = $("config-full-form");
  const values = {};
  for (const name of NUMERIC_FIELDS) values[name] = form.elements[name]?.value ?? "";
  return values;
}

function settingsUnsaved() {
  return hasUnsavedEdits(settingsFormValues(), configFullLoaded);
}

// 24.3b: the running range, to enable "Apply this range now" only when the
// typed range differs from what the engine is trading.
let runningRange = null;
// Saved-but-not-running settings other than the range; a re-range's restart
// loads the saved file, so they take effect with it.
let pendingOtherSaved = [];

// Review 2026-09-22: a refusal of "Apply this range now" stays shown while the
// same range is typed against the same running range, so the 5-second poll
// cannot replace it with the note that suggests the action works. Many reasons
// pass (a transition, held coin, the price), so it lapses after a minute.
const APPLY_RANGE_REFUSAL_MS = 60_000;
let applyRangeRefusal = null;

function applyRangeGate() {
  const button = $("apply-range");
  const note = $("apply-range-note");
  if (!button) return;
  const form = $("config-full-form");
  const lower = Number((form.elements["lowerBound"]?.value ?? "").trim());
  const upper = Number((form.elements["upperBound"]?.value ?? "").trim());
  const typed = Number.isFinite(lower) && Number.isFinite(upper) && lower > 0 && upper > lower;
  const differs =
    typed && runningRange !== null && (lower !== runningRange.lower || upper !== runningRange.upper);
  button.disabled = !lastSettled || !differs;
  // Only the range moves this way; say so when other boxes were changed too.
  const others = ["numGrids", "quotePerOrder", "totalQuoteCapital"].some(
    (name) => String(form.elements[name]?.value ?? "").trim() !== String(configFullLoaded[name] ?? "").trim(),
  );
  const refusal = applyRangeRefusal;
  if (
    refusal !== null &&
    Date.now() - refusal.atMs < APPLY_RANGE_REFUSAL_MS &&
    differs &&
    refusal.lower === lower &&
    refusal.upper === upper &&
    refusal.runningLower === runningRange.lower &&
    refusal.runningUpper === runningRange.upper
  ) {
    notice(note, `Range not applied: ${refusal.message}`);
    note.className = "control-note grid-preview-problem";
    return;
  }
  applyRangeRefusal = null;
  note.className = "control-note";
  if (differs && pendingOtherSaved.length > 0) {
    notice(
      note,
      `Saved changes that are not running yet also take effect when this range is applied: ${pendingOtherSaved.join(", ")}.`,
    );
  } else if (differs && others) {
    notice(
      note,
      "Apply this range now moves only the range. Grids, amount per order and budget still need Save and Restart.",
    );
  } else if (differs) {
    notice(
      note,
      "Apply this range now cancels the resting orders first, so it works even while sells are resting.",
    );
  } else {
    notice(note, null);
  }
}

let lastSettled = true;
function applyRestartGate() {
  applyRangeGate();
  const unsaved = settingsUnsaved();
  const restart = $("restart");
  if (restart) restart.disabled = !lastSettled || unsaved;
  notice(
    $("restart-note"),
    unsaved ? "You have unsaved changes. Save them first: restarting now would keep the old grid." : null,
  );
  notice(
    $("engine-restart-note"),
    unsaved ? "Restart waits: Settings has unsaved changes. Save or clear them there first." : null,
  );
}

function renderConfig(payload) {
  const banner = stagedBanner(payload.staged);
  notice($("staged-banner"), banner.visible ? banner.text : null);
  $("staged-banner").className = `notice notice-${banner.tone}`;
  $("config-snapshot-age").textContent =
    typeof payload.staged?.capturedAtMs === "number"
      ? `snapshot ${clock(payload.staged.capturedAtMs)}`
      : "snapshot unknown";

  const setup = $("setup");
  clear(setup);
  for (const row of setupRows(payload.keys)) {
    const item = el("div", "setup-row");
    item.appendChild(el("dt", null, row.label));
    item.appendChild(el("dd", null, row.value));
    setup.appendChild(item);
  }

  const readonly = $("readonly-config");
  clear(readonly);
  const form = $("config-full-form");
  const hasKnownStaged = payload.staged?.state === "in-sync" || payload.staged?.state === "different";
  if (!hasKnownStaged) configFullBaseline.clear();
  for (const entry of Array.isArray(payload.keys) ? payload.keys : []) {
    if (entry.key === "feePctPerSide" && typeof entry.running === "number") previewFee = entry.running;
    if (entry.key === "lowerBound" && typeof entry.running === "number") {
      runningRange = { lower: entry.running, upper: runningRange?.upper ?? NaN };
    }
    if (entry.key === "upperBound" && typeof entry.running === "number") {
      runningRange = { lower: runningRange?.lower ?? NaN, upper: entry.running };
    }
    if (entry.key === "minSpacingFeeMultiple" && typeof entry.running === "number") {
      previewSpacingMultiple = entry.running;
    }
    if (entry.key === "minStepAbsPct" && typeof entry.running === "number")
      previewMinStepAbsPct = entry.running;
    if (entry.access === "editable" && Object.hasOwn(CONFIG_STATE_IDS, entry.key)) {
      const input = form.elements[entry.key];
      const hasStaged = Object.hasOwn(entry, "staged");
      const shown = hasStaged ? entry.staged : entry.running;
      if (!configFullTouched.has(entry.key) && document.activeElement !== input) {
        input.value = shown === undefined || shown === null ? "" : String(shown);
        configFullLoaded[entry.key] = input.value;
        const baseline = stagedBaselineValue(payload.staged, entry);
        if (baseline === undefined) configFullBaseline.delete(entry.key);
        else configFullBaseline.set(entry.key, baseline);
      }
      const state = $(`config-state-${CONFIG_STATE_IDS[entry.key]}`);
      if (state) state.textContent = settingCaption(entry);
      continue;
    }
    if (entry.access === "refused" && Object.hasOwn(REFUSED_IDS, entry.key)) {
      $(REFUSED_IDS[entry.key]).textContent =
        `${configValueState(entry)} — ${entry.reason ?? "not remotely editable"}`;
      continue;
    }
    if (entry.access === "read-only-other") {
      const row = el("div");
      row.appendChild(el("dt", null, entry.key));
      row.appendChild(el("dd", null, configValueState(entry)));
      readonly.appendChild(row);
    }
  }
  // The server's reason a grid change cannot be saved right now. It is the
  // most important sentence in the panel when present, so it is a warning.
  pendingOtherSaved = (
    Array.isArray(payload.staged?.differentKeys) ? payload.staged.differentKeys : []
  ).filter((key) => key !== "lowerBound" && key !== "upperBound" && Object.hasOwn(CONFIG_STATE_IDS, key));
  geometryRefusal = payload.geometry?.refusal ? payload.geometry.refusal : null;
  applyGeometryRefusal();
  $("geometry-restart-summary").textContent = payload.geometry?.restartSummary ?? "";
  renderGridPreview();
  applyRestartGate();
}

// ---- grid settings preview -------------------------------------------------
// The effect of the settings in the form, shown before anything is saved. It
// reads the boxes as they are (typed or loaded), the fee from config and the
// latest price, and says in words what a completed buy-then-sell earns, how
// much of the budget the grid can use, and whether the bot would start.

let previewFee = null;
let previewPrice = null;
let previewSpacingMultiple = null;
let previewMinStepAbsPct = null;

function previewNumber(form, name) {
  const raw = (form.elements[name]?.value ?? "").trim();
  return raw === "" ? NaN : Number(raw);
}

function pct(value) {
  return `${value >= 0 ? "" : "\u2212"}${Math.abs(value).toFixed(2)}%`;
}

function renderGridPreview() {
  const form = $("config-full-form");
  const list = $("grid-preview");
  const note = $("grid-preview-note");
  clear(list);
  const p = gridPreview({
    lower: previewNumber(form, "lowerBound"),
    upper: previewNumber(form, "upperBound"),
    grids: previewNumber(form, "numGrids"),
    perOrder: previewNumber(form, "quotePerOrder"),
    budget: previewNumber(form, "totalQuoteCapital"),
    price: previewPrice ?? NaN,
    feeFraction: previewFee ?? NaN,
    minSpacingFeeMultiple: previewSpacingMultiple ?? NaN,
    minStepAbsPct: previewMinStepAbsPct ?? NaN,
  });
  if (!p.ok) {
    note.textContent = p.problem;
    note.className = "control-note";
    return;
  }
  kv(list, "Gap between grids", priceText(p.step));
  kv(
    list,
    "Profit per completed grid",
    p.netWorstPct === null
      ? `${pct(p.grossWorstPct)} to ${pct(p.grossBestPct)} before fees`
      : `${pct(p.netWorstPct)} to ${pct(p.netBestPct)} after fees`,
    p.losesAfterFees ? "kv-alarm" : "",
  );
  if (p.maxCapital !== null) {
    kv(list, "Most the grid can use", plain(p.maxCapital), p.overBudget ? "kv-alarm" : "");
  }
  const problems = [];
  if (p.tooTight) {
    problems.push(
      `The gap is ${pct(p.stepPctAtTop)} at the top of the range, below the ${pct(p.requiredStepPct)} minimum, so Save will be refused: widen the range or use fewer grids.`,
    );
  }
  if (p.losesAfterFees)
    problems.push("A completed grid loses money after fees: widen the range or use fewer grids.");
  if (p.overBudget)
    problems.push("The grid can use more than the total budget: lower the amount per order or the grids.");
  if (p.priceState === "outside") {
    problems.push(
      `The price ${priceText(previewPrice)} is not at least one grid inside this range, so the bot will refuse to start.`,
    );
  }
  if (p.tooTight) note.className = "control-note grid-preview-problem";
  if (problems.length > 0) {
    note.textContent = problems.join(" ");
    note.className = "control-note grid-preview-problem";
  } else {
    note.textContent =
      p.priceState === "inside"
        ? `The price ${priceText(previewPrice)} sits inside this range, so the bot can start on it.`
        : "";
    note.className = "control-note";
  }
}

function renderCredentials(payload) {
  const source = payload.source ?? {};
  $("credentials-source").textContent = `${source.envFile ?? ".env"}, ${source.mode ?? "mode unknown"}`;
  $("credentials-age").textContent =
    typeof payload.ageMs === "number" ? `checked ${duration(payload.ageMs)}` : "snapshot unknown";
  const properties = payload.properties ?? {};
  for (const [id, key] of [
    ["withdrawals", "withdrawalsDisabled"],
    ["spot", "spotOnly"],
    ["ip", "ipRestricted"],
  ]) {
    const shown = credentialRowPresentation(properties[key], payload.ageMs);
    const node = $(`credential-${id}`);
    node.textContent = shown.text;
    node.className = `credential-state credential-state-${shown.tone}`;
    notice($(`credential-${id}-fix`), credentialFix(key, properties[key]));
  }
}

// Amendment 2026-09-27d: the key check's persisted snapshot, read at most once
// a minute on any page, so an unsafe key reaches the Bot page's health strip.
// The server answers from its snapshot; this never causes an exchange call.
const CREDENTIALS_REFRESH_MS = 60_000;
let lastCredentials = null;
let credentialsFetchedAt = 0;

async function refreshCredentials() {
  if (Date.now() - credentialsFetchedAt < CREDENTIALS_REFRESH_MS) return;
  credentialsFetchedAt = Date.now();
  const res = await api("/api/credentials");
  if (res.status !== 200) return;
  lastCredentials = res.body;
  renderCredentials(res.body);
  renderHealth();
}

// ---- bounded event history -------------------------------------------------

let logEvents = [];
let logsLoaded = false;
let olderRequested = false;
let logsEndReached = false;

function eventMatchesSearch(event) {
  const needle = $("logs-search").value.trim().toLocaleLowerCase();
  if (needle === "") return true;
  return `${event.kind} ${event.message}`.toLocaleLowerCase().includes(needle);
}

function eventRow(event) {
  const row = el("li", "row");
  row.dataset.eventId = String(event.id);
  row.appendChild(el("span", "row-time", clock(event.ts)));
  row.appendChild(el("span", "row-side", event.kind));
  row.appendChild(el("span", "row-body", event.message));
  return row;
}

function updateLogMeta() {
  const shown = logEvents.filter(eventMatchesSearch).length;
  $("logs-count").textContent = `${shown} shown of ${logEvents.length} loaded`;
  show($("logs-empty"), shown === 0);
  const olderState = olderButtonState(logEvents.length, logsEndReached);
  $("logs-older").disabled = olderState.disabled;
  $("logs-older").textContent = olderState.text;
}

function renderLogWindow() {
  const list = $("logs-events");
  clear(list);
  for (const event of logEvents) {
    if (eventMatchesSearch(event)) list.appendChild(eventRow(event));
  }
  updateLogMeta();
}

function mergeLogPage(incoming, older) {
  const known = new Set(logEvents.map((event) => event.id));
  const next = mergeEvents(logEvents, incoming, LOG_PAGE_CAP);
  const retained = new Set(next.map((event) => event.id));
  const additions = incoming.filter((event) => !known.has(event.id) && retained.has(event.id));
  const list = $("logs-events");
  if (!logsLoaded) {
    logEvents = next;
    logsLoaded = true;
    renderLogWindow();
    return;
  }

  logEvents = next;
  if (older) {
    for (const event of additions) {
      if (eventMatchesSearch(event)) list.appendChild(eventRow(event));
    }
  } else {
    for (const event of additions.slice().sort((left, right) => left.id - right.id)) {
      if (eventMatchesSearch(event)) list.prepend(eventRow(event));
    }
  }
  for (const child of [...list.children]) {
    if (!retained.has(Number(child.dataset.eventId))) child.remove();
  }
  updateLogMeta();
}

async function fetchLogPage(older, seq, version) {
  const oldest = logEvents.at(-1)?.id;
  const newest = logEvents.at(0)?.id;
  if (older && oldest === undefined) return;
  const query = new URLSearchParams({ limit: "100" });
  if (older) query.set("beforeId", String(oldest));
  else if (newest !== undefined) query.set("afterId", String(newest));
  const result = await api(`/api/events?${query.toString()}`);
  if (seq !== pollSeq || version !== routeVersion || activeRoute !== "logs") return;
  if (result.status === 200) {
    const incoming = Array.isArray(result.body.events) ? result.body.events : [];
    if ((older || !logsLoaded) && incoming.length < 100) logsEndReached = true;
    mergeLogPage(incoming, older);
  }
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

function requestRefresh() {
  if (polling) return;
  void refresh();
}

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
    await refreshCredentials();
    if (seq !== pollSeq) return;
    const route = activeRoute;
    const version = routeVersion;
    if (route !== "overview") {
      // The masthead's Total PnL is on every page, not only the Bot page,
      // which reads the same prebuilt snapshot below.
      const performance = await api("/api/performance");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== route) return;
      renderHeroMoney(performance.status === 200 ? performance.body : null);
    }
    if (route === "overview") {
      await refreshMarket(status.body);
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      // The settings form lives on the Settings page now, but Restart is
      // still gated on unsaved edits there, so the Bot page keeps it current.
      const settings = await api("/api/config");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      if (settings.status === 200) renderConfig(settings.body);
      const orders = await api("/api/orders");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      if (orders.status === 200) renderOrders(orders.body, status.body);
      const cycles = await api("/api/cycles?limit=50");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      if (cycles.status === 200) renderCycles(cycles.body);
      const events = await api("/api/events?limit=20");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      if (events.status === 200) renderEvents(events.body.events ?? []);
      // 23.7: a persisted snapshot. 503 means the heartbeat has not built one
      // yet; the Result card then says so rather than inventing figures.
      const performance = await api("/api/performance");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "overview") return;
      if (performance.status === 200) {
        renderPerformance(performance.body);
        renderFigures(status.body);
      } else {
        lastPerformance = null;
        renderHeroMoney(null);
        renderFigures(status.body);
      }
    } else if (route === "config") {
      const config = await api("/api/config");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "config") return;
      if (config.status === 200) renderConfig(config.body);
      // Candidates live here now, beside the controls that act on them.
      const candidates = await api("/api/candidates");
      if (seq !== pollSeq || version !== routeVersion || activeRoute !== "config") return;
      if (candidates.status === 200) renderCandidates(candidates.body);
    } else if (route === "logs") {
      const older = olderRequested;
      olderRequested = false;
      if (older || !logsLoaded || $("logs-follow").checked) {
        await fetchLogPage(older, seq, version);
      }
    }
  } finally {
    polling = false;
    // A slow response may span one or more interval ticks. Only a later
    // scheduled tick can re-arm polling after this request completes.
  }
}

let staleTimer = null;

function toPanel() {
  show($("gate"), false);
  show($("panel"), true);
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    requestRefresh();
  }, POLL_MS);
  if (staleTimer) clearInterval(staleTimer);
  staleTimer = setInterval(checkStale, 1000);
  applyRoute();
  // A backtest started before a reload is still running on the server: show
  // it, and keep polling it until it finishes.
  void pollBacktest();
}

function toGate(message) {
  if (timer) clearInterval(timer);
  timer = null;
  stopBacktestPolling();
  if (staleTimer) clearInterval(staleTimer);
  staleTimer = null;
  lastBeatAt = 0;
  pollSeq += 1;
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

window.addEventListener("hashchange", applyRoute);

$("config-full-form").addEventListener("input", (e) => {
  if (e.target && e.target.name) configFullTouched.add(e.target.name);
  renderGridPreview();
  applyRestartGate();
  applyGeometryRefusal();
});

// The server's reason a grid-geometry change cannot be saved right now (sells
// still resting). It is true whenever sells rest, so it is shown only once a
// geometry box differs from the saved value: a warning about a change nobody
// is making is noise (Amendment 2026-09-27).
let geometryRefusal = null;
function applyGeometryRefusal() {
  const form = $("config-full-form");
  const editing = ["lowerBound", "upperBound", "numGrids"].some(
    (name) => String(form.elements[name]?.value ?? "").trim() !== String(configFullLoaded[name] ?? "").trim(),
  );
  notice($("geometry-refusal"), editing ? geometryRefusal : null);
  $("geometry-refusal").className = "notice notice-warn";
}

// ---- 24.2: backtest the typed settings -----------------------------------------
// Starts a background job on a worker thread (the server never awaits it), then
// the page polls /api/backtest. Reads the market; places no orders.

let backtestPolling = null;

function renderBacktest(b) {
  const view = backtestPresentation(b, Date.now(), lastStatus?.symbol);
  const status = $("backtest-status");
  status.textContent = view.status;
  status.className = view.failed || view.halted ? "control-note grid-preview-problem" : "control-note";
  const list = $("backtest-result");
  clear(list);
  for (const [label, value] of view.rows) kv(list, label, value);
  show(list, view.rows.length > 0);
  show($("backtest-caveat"), view.showCaveat);
  $("backtest-run").disabled = view.running;
  if (view.running) startBacktestPolling();
  else stopBacktestPolling();
}

function startBacktestPolling() {
  if (backtestPolling === null) backtestPolling = window.setInterval(() => void pollBacktest(), 2000);
}

function stopBacktestPolling() {
  if (backtestPolling === null) return;
  window.clearInterval(backtestPolling);
  backtestPolling = null;
}

async function pollBacktest() {
  const res = await api("/api/backtest");
  if (res.status === 200) renderBacktest(res.body);
  else if (res.status === 401) stopBacktestPolling(); // the refresh loop shows the sign-in
}

$("backtest-run").addEventListener("click", async () => {
  const form = $("config-full-form");
  const payload = { days: 7 };
  for (const name of ["lowerBound", "upperBound", "numGrids", "quotePerOrder", "totalQuoteCapital"]) {
    const raw = (form.elements[name]?.value ?? "").trim();
    if (raw !== "") payload[name] = Number(raw);
  }
  $("backtest-run").disabled = true;
  $("backtest-status").textContent = "Starting\u2026";
  // api() encodes the body itself; passing a string here would double-encode it
  // and the server would silently backtest the running settings instead.
  const res = await api("/api/control/backtest", { method: "POST", body: { payload } });
  if (res.status !== 202) {
    const errors = Array.isArray(res.body?.errors) ? ` ${res.body.errors.join(" ")}` : "";
    $("backtest-status").textContent = `${res.body?.error ?? "The backtest could not start."}${errors}`;
    $("backtest-status").className = "control-note grid-preview-problem";
    $("backtest-run").disabled = false;
    return;
  }
  await pollBacktest();
  startBacktestPolling();
});

// 24.2: fill the range from the latest SAVED scan. It reads, it never scans,
// and it never saves: the operator reviews the preview and presses Save.
$("suggest-range").addEventListener("click", async () => {
  const note = $("suggest-note");
  const symbol = lastStatus?.symbol;
  if (!symbol) {
    notice(note, "Waiting for the bot's status.");
    return;
  }
  const res = await api("/api/candidates");
  if (res.status !== 200) {
    notice(note, "Could not read the latest scan.");
    return;
  }
  const s = suggestedRange(res.body, symbol);
  if (!s.ok) {
    notice(note, s.problem);
    note.className = "control-note grid-preview-problem";
    return;
  }
  const form = $("config-full-form");
  for (const [name, value] of [
    ["lowerBound", s.lower],
    ["upperBound", s.upper],
  ]) {
    form.elements[name].value = String(value);
    configFullTouched.add(name);
  }
  const gap = s.stepPctAtTop === null ? "" : ` with a ${s.stepPctAtTop.toFixed(2)}% gap at the top`;
  notice(
    note,
    `Filled from the scan ${s.age}: ${s.lower} to ${s.upper}${gap}. Check the preview, then Save.`,
  );
  note.className = "control-note";
  renderGridPreview();
  applyRestartGate();
  applyGeometryRefusal(); // a filled range is a geometry edit, though no input event fired
});

$("config-full-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  notice($("panel-error"), null);
  const { payload, error } = configPayload($("config-full-form"), configFullBaseline);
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

// 24.3c: save and restart as ONE confirmed action. Same payload rules as Save
// (only the boxes that differ are sent); the server validates, writes
// atomically, then restarts.
$("apply-settings").addEventListener("click", async () => {
  notice($("panel-error"), null);
  const { payload, error } = configPayload($("config-full-form"), configFullBaseline);
  if (error) {
    notice($("panel-error"), error);
    $("panel-error").className = "notice notice-alarm";
    return;
  }
  const result = await control("apply", payload);
  if (result && !result.ok) {
    notice($("panel-error"), result.message);
    $("panel-error").className = "notice notice-alarm";
  }
});

$("screen").addEventListener("click", async () => {
  const button = $("screen");
  const status = $("screen-status");
  button.disabled = true;
  status.textContent = "Screening the universe…";
  // api() encodes the body itself. This used to pass JSON.stringify({}), which
  // arrived as a JSON *string*; the server requires an object and answered 400,
  // so the button never started a screening.
  const result = await api("/api/control/screen", { method: "POST", body: { payload: {} } });
  if (result.status === 202) {
    // The scan runs in the background; the ranking below refreshes when the
    // next poll picks up the new snapshot.
    status.textContent = "Screening started. The ranking updates when it finishes.";
  } else {
    status.textContent = result.body?.error ?? "Screening could not start.";
  }
  // Screening is capped at one run per 10 minutes, so leave the button out of
  // action long enough that a second click cannot be mistaken for a failure.
  window.setTimeout(() => {
    button.disabled = false;
  }, 30_000);
});

$("logs-search").addEventListener("input", renderLogWindow);

$("logs-older").addEventListener("click", () => {
  olderRequested = true;
  requestRefresh();
});

$("logs-follow").addEventListener("change", () => {
  if ($("logs-follow").checked) requestRefresh();
});

// 24.3a: the server shows the plan (ranges, orders cancelled, coin kept) in the
// confirmation, and refuses before any token when the re-range cannot run.
$("rerange").addEventListener("click", async () => {
  notice($("rerange-note"), null);
  const result = await control("rotate", { kind: "rerange" });
  if (result && !result.ok) notice($("rerange-note"), `Re-range not started: ${result.message}`);
});

// 24.3b: the typed range through the same plan-first confirmation as Re-range.
$("apply-range").addEventListener("click", async () => {
  const form = $("config-full-form");
  const lowerBound = Number(form.elements["lowerBound"].value.trim());
  const upperBound = Number(form.elements["upperBound"].value.trim());
  const result = await control("rotate", { kind: "rerange", lowerBound, upperBound });
  // A first call opens the plan confirmation and returns null; only a refusal
  // made before any token (range invalid, cap, transition) comes back here.
  applyRangeRefusal =
    result && !result.ok && runningRange !== null
      ? {
          lower: lowerBound,
          upper: upperBound,
          runningLower: runningRange.lower,
          runningUpper: runningRange.upper,
          message: result.message,
          atMs: Date.now(),
        }
      : null;
  if (result && !result.ok) {
    notice($("apply-range-note"), `Range not applied: ${result.message}`);
    $("apply-range-note").className = "control-note grid-preview-problem";
  }
});

$("stop").addEventListener("click", () => {
  void control("stop");
});

$("restart").addEventListener("click", () => {
  void control("restart");
});

// 24.3d: the second exit choice is the kill switch itself, offered where the
// operator is deciding how to stop. Never gated, like the masthead Halt.
$("stop-cancel").addEventListener("click", () => {
  void control("kill");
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
  applyRoute();
  const probe = await api("/api/status");
  if (probe.status === 200) toPanel();
})();
