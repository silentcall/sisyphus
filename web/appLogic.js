// Pure browser-side state helpers. Kept separate from DOM wiring so routing,
// bounded event merging and staged-state language are directly testable with
// Node's built-in test runner; this is still plain, unbundled browser JS.
(function installUiLogic(root) {
  "use strict";

  const LOG_PAGE_CAP = 500;

  function resolveRoute(hash) {
    switch (hash) {
      // Amendment 2026-09-27d: the key check lives in Settings now; an old
      // bookmark to the Credentials tab lands there.
      case "#/config":
      case "#/credentials":
        return "config";
      case "#/logs":
        return "logs";
      case "#/overview":
      default:
        return "overview";
    }
  }

  function mergeEvents(current, incoming, cap = LOG_PAGE_CAP) {
    const byId = new Map();
    for (const event of current) {
      if (Number.isSafeInteger(event?.id)) byId.set(event.id, event);
    }
    for (const event of incoming) {
      if (Number.isSafeInteger(event?.id)) byId.set(event.id, event);
    }
    return [...byId.values()].sort((left, right) => right.id - left.id).slice(0, cap);
  }

  function configValueState(entry) {
    const display = (value) =>
      typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
    return Object.hasOwn(entry, "staged")
      ? `running ${display(entry.running)}, staged ${display(entry.staged)}`
      : `running ${display(entry.running)}, staged unknown`;
  }

  /** The caption under a grid setting, in words an operator reads at a glance.
   *  Silent-by-default when nothing is pending: "in use" is enough, and the
   *  number is already in the box. It only spells out both values when the
   *  saved value differs from what the engine is running. */
  function settingCaption(entry) {
    const display = (value) =>
      typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
    if (!Object.hasOwn(entry, "staged")) return `running ${display(entry.running)}; saved value unknown`;
    if (JSON.stringify(entry.staged) === JSON.stringify(entry.running)) return "in use";
    return `running ${display(entry.running)} now, ${display(entry.staged)} after restart`;
  }

  function stagedBaselineValue(staged, entry) {
    const known = staged?.state === "in-sync" || staged?.state === "different";
    return known && Object.hasOwn(entry, "staged") ? Number(entry.staged) : undefined;
  }

  function olderButtonState(eventCount, endReached, cap = LOG_PAGE_CAP) {
    // Three reasons the button can be disabled, and the operator is entitled
    // to know which. At the cap, history continues — the window does not.
    const atCap = !endReached && eventCount >= cap;
    return {
      disabled: endReached || eventCount === 0 || eventCount >= cap,
      text: endReached ? "No older events" : atCap ? `Oldest ${cap} loaded` : "Load older",
    };
  }

  function stagedBanner(staged) {
    if (staged?.state === "different") {
      const keys = Array.isArray(staged.differentKeys) ? staged.differentKeys.join(", ") : "";
      return {
        visible: true,
        tone: "warn",
        text: `Staged config differs from the running engine: ${keys}. A restart is required for these keys to take effect.`,
      };
    }
    if (staged?.state === "in-sync") return { visible: false, tone: "ok", text: "" };
    if (staged?.state === "invalid") {
      return {
        visible: true,
        tone: "alarm",
        text: `Staged config is invalid: ${staged.reason ?? "unknown validation failure"}. The engine cannot restart with this file.`,
      };
    }
    return {
      visible: true,
      tone: "warn",
      text: "Staged config state is unknown. The config file has not been snapshotted yet; this is not an in-sync result.",
    };
  }

  function duration(ageMs) {
    if (!Number.isFinite(ageMs) || ageMs < 0) return "age unknown";
    const minutes = Math.floor(ageMs / 60_000);
    if (minutes < 1) return "less than a minute ago";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  // ---- Section 23: decision data, pure ------------------------------------

  /** Numbers for the wire become fixed-precision strings here, once. */
  function fixed(n, digits) {
    return typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "—";
  }
  function signedFixed(n, digits) {
    return typeof n === "number" && Number.isFinite(n) ? (n >= 0 ? "+" : "") + n.toFixed(digits) : "—";
  }

  /** A Section 22 ratio prints its number with n, or its refusal — never a
   *  blank. The disclaimer is the CALLER's duty to place in the same card. */
  function ratioText(ratio, n) {
    if (!ratio || typeof ratio !== "object") return "unavailable";
    if (typeof ratio.value === "number") return `${ratio.value.toFixed(2)} (n=${n})`;
    return ratio.note || "unavailable";
  }

  /** Headline and KPI strings for the Result card (23.1, 23.2). */
  function performancePresentation(snapshot) {
    const h = snapshot?.headline ?? {};
    const k = snapshot?.kpis ?? {};
    const runDays = typeof snapshot?.runDays === "number" ? snapshot.runDays : null;
    return {
      totalPnl: signedFixed(h.totalPnlQuote, 2),
      totalTone:
        typeof h.totalPnlQuote !== "number" || h.totalPnlQuote === 0
          ? ""
          : h.totalPnlQuote > 0
            ? "up"
            : "down",
      realized: signedFixed(h.realizedNetQuote, 2),
      unrealized: signedFixed(h.unrealizedQuote, 2),
      returnOnAllocation:
        typeof h.returnOnAllocationPct === "number"
          ? `${signedFixed(h.returnOnAllocationPct, 2)}% of ${fixed(snapshot.totalQuoteCapital, 0)} over the run`
          : "—",
      fees: `${fixed(h.feesAllQuote, 4)} this run, ${fixed(h.feesTodayQuote, 4)} today`,
      running:
        runDays === null
          ? "no orders yet"
          : runDays < 1
            ? `${Math.max(1, Math.round(runDays * 24))}h`
            : `${runDays.toFixed(1)}d`,
      resting: `${h.restingBuys ?? "—"} buys, ${h.restingSells ?? "—"} sells`,
      cycles: `${h.cyclesToday ?? "—"} today, ${h.cyclesAll ?? "—"} this run`,
      capture7d:
        typeof k.captureRatio7d === "number"
          ? `${k.captureRatio7d.toFixed(2)} (${k.cycles7d} of ${k.reversals7d} offered)`
          : `— (${k.reversals7d ?? 0} offered in 7d)`,
      drawdownBudget:
        typeof k.drawdownBudgetUsedPct === "number"
          ? `${k.drawdownBudgetUsedPct.toFixed(0)}% now, ${
              typeof k.worstDrawdownBudgetUsedPct7d === "number"
                ? k.worstDrawdownBudgetUsedPct7d.toFixed(0) + "% at worst this week"
                : "no reading this week"
            }`
          : "—",
      drawdownTone:
        typeof k.drawdownBudgetUsedPct === "number" && k.drawdownBudgetUsedPct >= 60 ? "warn" : "",
    };
  }

  /** Section 22 card strings (23.6). Ratios are withheld by the SERVER below
   *  MIN_OBS; this only renders what arrived, and always the disclaimer. */
  function equityPresentation(equity) {
    if (!equity || typeof equity !== "object") return null;
    const dd = equity.maxDrawdown;
    const bh = equity.buyAndHold ?? {};
    const headToHead =
      bh.ok && typeof bh.totalReturnPct === "number" && typeof equity.totalReturnPct === "number"
        ? equity.totalReturnPct - bh.totalReturnPct
        : null;
    return {
      ok: equity.ok === true,
      reason: equity.reason || null,
      windowReturn:
        typeof equity.totalReturnPct === "number"
          ? `${signedFixed(equity.totalReturnPct, 2)}%`
          : "unavailable",
      maxDrawdown: dd
        ? dd.quote === 0
          ? "none in window"
          : `${fixed(dd.quote, 2)} (${fixed(dd.pct, 2)}%), ${dd.peakDay} to ${dd.troughDay}` +
            (dd.daysToRecovery === null ? ", not recovered" : `, recovered in ${dd.daysToRecovery} days`)
        : "unavailable",
      buyAndHold: bh.ok
        ? `${signedFixed(bh.totalReturnPct, 2)}%, max drawdown ${fixed(bh.maxDrawdownPct, 2)}%`
        : bh.reason || "not computable",
      headToHead:
        headToHead === null
          ? "—"
          : `bot ${signedFixed(headToHead, 2)} points vs buy and hold` +
            (headToHead < 0 ? ". Doing nothing paid better." : ""),
      sharpe: ratioText(equity.sharpe, equity.n),
      sortino: ratioText(equity.sortino, equity.n),
      disclaimer: typeof equity.disclaimer === "string" ? equity.disclaimer : "",
    };
  }

  /** Map values to a viewBox, y inverted. A degenerate range still maps. */
  function scale(min, max, size, pad) {
    const span = max - min || 1;
    return (v) => pad + ((v - min) / span) * (size - 2 * pad);
  }

  /**
   * SVG path data for a series with gaps. A null value BREAKS the line
   * (23.4): the next real point starts a new subpath rather than being joined
   * across the unknown day. Returns the path and the y-range it used.
   */
  function seriesPath(values, width, height, pad = 6, range = null) {
    const real = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (real.length === 0) return { d: "", min: 0, max: 0, gaps: [] };
    const min = range ? range.min : Math.min(...real);
    const max = range ? range.max : Math.max(...real);
    const x = scale(0, Math.max(1, values.length - 1), width, pad);
    const y = scale(min, max, height, pad);
    let d = "";
    let pen = false;
    const gaps = [];
    values.forEach((v, i) => {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        pen = false;
        gaps.push(i);
        return;
      }
      const px = x(i).toFixed(1);
      const py = (height - y(v)).toFixed(1);
      d += `${pen ? "L" : "M"}${px} ${py}`;
      pen = true;
    });
    return { d, min, max, gaps };
  }

  // ---- Section 24: read like a mature bot, pure ------------------------------

  /** An engine event as one plain sentence and a tone (24.1). The mapping is
   *  a convenience over the raw text, never a replacement: anything it does
   *  not recognise comes back verbatim, and the Logs tab always shows raw. */
  function describeEvent(event, symbol) {
    const kind = String(event?.kind ?? "");
    const message = String(event?.message ?? "");
    const said = (text, tone = "neutral") => ({ text, tone, raw: message });
    let m;
    switch (kind) {
      case "gate":
        if (/^gate GREEN/.test(message)) return said("Market calm again: buying is allowed", "ok");
        if ((m = /^gate RED: spike cooldown: (\d+) min remaining/.exec(message))) {
          return said(`Buying paused: a sharp price spike, ${m[1]} min of cooldown left`, "warn");
        }
        if (/^gate RED: spread/.test(message))
          return said("Buying paused: the spread is unusually wide", "warn");
        if ((m = /^gate RED: (.+)$/.exec(message))) return said(`Buying paused: ${m[1]}`, "warn");
        if ((m = /^re-arm BUY at L(\d+) deferred/.exec(message))) {
          return said(`The buy at grid ${m[1]} waits until buying is allowed again`, "warn");
        }
        break;
      case "halt":
        if ((m = /^market data stale for (\d+(?:\.\d+)?)s/.exec(message))) {
          return said(`Bot halted: no market data for ${m[1]}s, and it never trades blind`, "alarm");
        }
        return said(`Bot halted: ${message}`, "alarm");
      case "risk":
        if ((m = /^buys paused: (.+)$/.exec(message))) return said(`Buying paused: ${m[1]}`, "warn");
        if (/^buys resumed/.test(message))
          return said("Buying resumed: the price is back inside the range", "ok");
        break;
      case "cycle":
        if ((m = /^cycle (partially )?closed at L(\d+): PnL (-?[\d.]+) \(fees ([\d.]+)\)/.exec(message))) {
          const what = m[1] ? "partly completed a buy and sell" : "completed a buy and sell";
          const pnl = Number(m[3]);
          // Review 2026-10-16: the same money the Cycles tab beside this log
          // now names. A bare "+0.0741" named no currency, and on a
          // coin-quoted pair it implied the wrong one.
          const signed = `${pnl >= 0 ? "+" : "−"}${moneyText(Math.abs(pnl), symbol)}`;
          return said(
            `Grid ${m[2]} ${what}: ${signed} after ${moneyText(Number(m[4]), symbol)} in fees`,
            pnl >= 0 ? "ok" : "warn",
          );
        }
        break;
      case "order":
        if ((m = /^(BUY|SELL) ([\d.]+) @ ([\d.]+) \(L(\d+)\) placed/.exec(message))) {
          return said(`Placed a ${m[1] === "BUY" ? "buy" : "sell"} for ${m[2]} at ${m[3]} on grid ${m[4]}`);
        }
        break;
      case "pair":
        if (/^PENDING_PAIR for .+ placed/.test(message))
          return said("Placed the sell that pairs a filled buy");
        if (/rejected: would immediately match/.test(message)) {
          return said("Held a sell back: the price was already past it, so it would have filled at once");
        }
        if ((m = /^repricing SELL: level L(\d+) -> L(\d+)/.exec(message))) {
          return said(`Moved a sell from grid ${m[1]} to grid ${m[2]} because the price moved`);
        }
        break;
      case "reconcile":
        if (/^retroactive replace-on-fill/.test(message)) {
          return said("Caught up on a fill that happened while the bot was offline", "ok");
        }
        break;
      case "ws":
        if (/^websocket connected/.test(message)) return said("Connected to the exchange", "ok");
        if (/^user data stream subscribed/.test(message))
          return said("Receiving live updates about your orders", "ok");
        if (/^reconnecting: market data stale/.test(message))
          return said("Market data went quiet, reconnecting", "warn");
        if (/^websocket reconnect in/.test(message)) return said("Connection dropped, reconnecting", "warn");
        break;
      case "stream":
        if (/pausing new orders/.test(message)) {
          return said(
            "Order updates interrupted: new orders paused until nothing missed is confirmed",
            "alarm",
          );
        }
        if (/reconciled/.test(message)) return said("Order updates restored and checked: resuming", "ok");
        break;
      case "fee":
        if (/^buys paused for fee integrity/.test(message))
          return said("Buying paused: a fee could not be valued yet", "warn");
        if (/resolved/.test(message)) return said("Fee valuation resolved: buying can resume", "ok");
        break;
      case "warn":
        if (/assumes the BNB discount but fees are paid in/.test(message)) {
          return said(
            "The fee setting assumes the BNB discount, but the discount is not active on the account",
            "warn",
          );
        }
        return said(message, "warn");
      case "quarantine":
        return said(`Quarantined: ${message}`, "alarm");
      case "alert":
        return said(message, "warn");
      case "shutdown":
        // One kind covers requests that were ignored or queued, and restarts
        // from this page, not only stops; never say it stopped when it did not.
        if (/ignored — a safety transition is already in flight$/.test(message)) {
          return said("A stop or restart was ignored: a safety action was already running", "warn");
        }
        if (/: stop queued — /.test(message)) {
          return said("Stop queued: the bot exits once it has finished cancelling orders", "warn");
        }
        if (/^config applied and restart requested \(web UI\)$/.test(message)) {
          return said("Settings saved and the bot restarted from this page");
        }
        if (/^restart requested \(web UI\)$/.test(message))
          return said("The bot was restarted from this page");
        if (/^stop requested \(web UI\)$/.test(message)) return said("The bot was stopped from this page");
        if (/^SIG(TERM|INT)$/.test(message)) return said("The bot was stopped on the host");
        return said(`The bot stopped: ${message}`);
      case "credentials":
        if (/unsupported on this venue/.test(message))
          return said("Key permissions cannot be checked on this exchange");
        break;
      case "web-auth":
        if ((m = /^login from (.+)$/.exec(message))) return said(`Signed in to this page from ${m[1]}`);
        break;
      default:
        break;
    }
    return said(message);
  }

  /** A price or price gap with as many decimals as its size needs. Two fixed
   *  decimals collapse neighbouring grid lines on a pair priced under $1
   *  ("0.12" for every level) and show a real gap as "0.00". */
  /**
   * 2026-09-29: coin amounts with their money value beside them. The bot's
   * money is the pair's quote asset; for the dollar stablecoins that is
   * shown as "$" (USDT tracks the US dollar; the page says so once), for any
   * other quote as the amount and its code. The coin keeps its own digits,
   * without the exchange's trailing zeros.
   */
  const USD_QUOTES = ["FDUSD", "USDT", "USDC", "TUSD", "BUSD", "USD"];
  // Review 2026-09-29: the other quote assets Binance lists, so a non-dollar
  // pair shows its own code instead of a bare number. Longest first, so
  // FDUSD is never read as USD.
  const QUOTES = [...USD_QUOTES, "BTC", "ETH", "BNB", "EUR", "TRY", "BRL", "JPY", "GBP", "AUD", "DAI"].sort(
    (a, b) => b.length - a.length,
  );
  function pairAssets(symbol) {
    const sym = String(symbol ?? "").toUpperCase();
    const quote = QUOTES.find((q) => sym.endsWith(q) && sym.length > q.length) ?? null;
    return quote === null
      ? { base: null, quote: null, usd: false }
      : { base: sym.slice(0, -quote.length), quote, usd: USD_QUOTES.includes(quote) };
  }

  function moneyText(quoteAmount, symbol) {
    const n = Number(quoteAmount);
    if (!Number.isFinite(n)) return "\u2014";
    const { usd, quote } = pairAssets(symbol);
    if (usd) return `$${n.toFixed(Math.abs(n) >= 1 ? 2 : 4)}`;
    // Review 2026-09-29: a coin-quoted value (BTC, ETH...) is small; cents-style
    // rounding printed a 0.00003 BTC profit as 0.0000. Significant digits instead.
    const text = n === 0 ? "0" : String(Number(n.toPrecision(4)));
    return `${text}${quote ? ` ${quote}` : ""}`;
  }

  function amountText(qty, price, symbol) {
    const q = Number(qty);
    if (!Number.isFinite(q)) return "\u2014";
    const { base } = pairAssets(symbol);
    const coin = `${Number(q.toPrecision(8))}${base ? ` ${base}` : ""}`;
    const p = Number(price);
    return Number.isFinite(p) && p > 0 ? `${coin} (${moneyText(q * p, symbol)})` : coin;
  }

  function priceText(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "\u2014";
    const abs = Math.abs(n);
    if (abs === 0) return "0";
    if (abs >= 100) return n.toFixed(2);
    // Six significant figures, then trailing zeros trimmed.
    return String(Number(n.toPrecision(6)));
  }

  /** 24.2: the range the latest persisted scan derived for the running symbol,
   *  or the reason there is none. Reads /api/candidates' shape; never scans. */
  function suggestedRange(payload, symbol) {
    if (!payload || payload.scanTs === null || payload.scanTs === undefined) {
      return { ok: false, problem: "No scan has been saved yet. Run screening in Tools first." };
    }
    const age = duration(Number(payload.ageMs));
    if (payload.stale) {
      return {
        ok: false,
        problem: `The latest scan is from ${age}, too old to suggest from. Run screening in Tools first.`,
      };
    }
    // The incumbent's own row first: the best-first lists are capped and a
    // low-scoring incumbent falls off them. The lists remain a fallback.
    const views = [payload.incumbentRow, ...(payload.candidates ?? []), ...(payload.rejected ?? [])];
    const mine = views.find((v) => v && v.symbol === symbol && v.role === "incumbent");
    if (!mine) {
      return {
        ok: false,
        problem: `The latest scan (${age}) has no row for ${symbol}. Run screening in Tools first.`,
      };
    }
    if (!(mine.lowerBound > 0) || !(mine.upperBound > mine.lowerBound)) {
      return { ok: false, problem: `The latest scan (${age}) could not derive a range for ${symbol}.` };
    }
    return {
      ok: true,
      lower: mine.lowerBound,
      upper: mine.upperBound,
      stepPctAtTop: typeof mine.stepPctAtTop === "number" ? mine.stepPctAtTop : null,
      age,
    };
  }

  /** 24.2: the backtest job as words. Never a projection: past window only. */
  function backtestPresentation(b, nowMs, symbol) {
    if (!b || b.state === "idle") return { status: "", rows: [], showCaveat: false, running: false };
    if (b.state === "running") {
      const secs = Math.max(0, Math.round((nowMs - b.startedAtMs) / 1000));
      return {
        status: `Replaying the last ${b.days} days\u2026 ${secs}s`,
        rows: [],
        showCaveat: false,
        running: true,
      };
    }
    if (b.state === "failed") {
      return {
        status: `The backtest failed: ${b.error}`,
        rows: [],
        showCaveat: false,
        running: false,
        failed: true,
      };
    }
    const s = b.summary ?? {};
    const money = (n) => `${n >= 0 ? "+" : "\u2212"}${moneyText(Math.abs(Number(n)), symbol)}`;
    const rows = [
      ["Completed grids", String(s.cycles)],
      ["Net after fees", money(s.netQuote)],
      ["Fees", moneyText(Number(s.feeQuote), symbol)],
      ["Worst drop on held coin", moneyText(Number(s.worstDrawdownQuote), symbol)],
      ["Time outside the range", `${Number(s.outOfRangePct).toFixed(0)}%`],
      ["Time buying was paused", `${Number(s.gateRedPct).toFixed(0)}%`],
    ];
    // The same words as the settings form, never internal key names.
    const words = {
      lowerBound: "lowest price",
      upperBound: "highest price",
      numGrids: "grids",
      quotePerOrder: "per order",
      totalQuoteCapital: "budget",
    };
    const settings = Object.entries(b.overrides ?? {})
      .filter(([k]) => Object.hasOwn(words, k))
      .map(([k, v]) => `${words[k]} ${v}`)
      .join(", ");
    return {
      status:
        // The requested window, not the count of calendar days it touched (a
        // one-day window that crosses midnight touches two).
        `Over the last ${b.days} days${settings ? ` with ${settings}` : ""}` +
        (s.halted ? `. The bot would have halted: ${s.haltReason ?? "reason not recorded"}.` : "."),
      rows,
      showCaveat: true,
      running: false,
      halted: Boolean(s.halted),
    };
  }

  /** One resting order as the Orders tab shows it (24.1). */
  function orderView(order, mid, nowMs, currentGeneration = null) {
    const price = Number(order?.price);
    const size = Number(order?.origQty);
    const filled = Number(order?.executedQty);
    const distance =
      mid > 0 && price > 0
        ? `${price >= mid ? "+" : "−"}${Math.abs(((price - mid) / mid) * 100).toFixed(2)}%`
        : "—";
    return {
      side: order?.side === "SELL" ? "SELL" : "BUY",
      // An order from an earlier generation rests on the PREVIOUS grid; its level
      // number is not a level of the current grid, so it is never shown as one.
      level:
        Number.isInteger(currentGeneration) &&
        Number.isInteger(order?.generation) &&
        order.generation < currentGeneration
          ? "left from the previous grid"
          : Number.isInteger(order?.level)
            ? `grid ${order.level}`
            : "grid ?",
      // The exchange's own price string: it already carries the symbol's tick
      // precision, which two fixed decimals would destroy below $1.
      price: Number.isFinite(price) ? String(order.price) : "—",
      size: Number.isFinite(size) ? String(order.origQty) : "—",
      partial: Number.isFinite(filled) && filled > 0,
      distance,
      age: typeof order?.createdAt === "number" ? duration(nowMs - order.createdAt) : "age unknown",
    };
  }

  /** The health strip (24.1): each item a label, a short value and a tone,
   *  from data the page already has. Worst-first ordering is the verdict's
   *  job; this row is the detail beside it. */
  function healthItems(status, beatAgeMs, pollMs, keyAlarms = []) {
    const items = [];
    // Amendment 2026-09-27d: a key verified as unsafe is the first thing said.
    if (Array.isArray(keyAlarms) && keyAlarms.length > 0) {
      items.push({ label: "Exchange key", value: keyAlarms.join(", "), tone: "alarm" });
    }
    const stale = !(beatAgeMs >= 0) || beatAgeMs > pollMs * 3;
    items.push({
      label: "Data",
      value: !(beatAgeMs >= 0) ? "waiting" : stale ? `stale ${Math.round(beatAgeMs / 1000)}s` : "live",
      tone: stale ? "alarm" : "ok",
    });
    items.push(
      status?.halted
        ? { label: "Engine", value: "halted", tone: "alarm" }
        : status?.buysPaused
          ? { label: "Engine", value: "buys paused", tone: "warn" }
          : { label: "Engine", value: "trading", tone: "ok" },
    );
    // A shadow (paper) instance has no order stream to be live or broken.
    const paper = /^SHADOW/.test(String(status?.mode ?? ""));
    items.push(
      paper
        ? { label: "Order updates", value: "none (paper)", tone: "neutral" }
        : status?.userStreamGap
          ? { label: "Order updates", value: "interrupted", tone: "alarm" }
          : { label: "Order updates", value: "live", tone: "ok" },
    );
    const green = status?.gate?.green !== false;
    items.push({ label: "Market", value: green ? "calm" : "buying paused", tone: green ? "ok" : "warn" });
    const limit = Number(status?.perf?.unrealizedLimit);
    const unrealized = Number(status?.perf?.unrealized);
    if (limit > 0 && Number.isFinite(unrealized)) {
      const used = (Math.max(0, -unrealized) / limit) * 100;
      items.push({
        label: "Loss budget",
        value: `${used.toFixed(0)}% used`,
        tone: used >= 80 ? "alarm" : used >= 50 ? "warn" : "ok",
      });
    }
    if (typeof status?.apiWeight === "number") {
      // Shown, never judged: the engine holds no limit constant, and a guessed
      // threshold would warn at the wrong number.
      items.push({ label: "API weight, last minute", value: String(status.apiWeight), tone: "neutral" });
    }
    return items;
  }

  /** What a set of grid settings means before it is saved — the preview every
   *  grid product shows beside its settings. Pure arithmetic over the same
   *  rules the engine uses: levels are evenly spaced (grid.ts), a buy at level
   *  L sells one step above it, and startup refuses unless the price sits at
   *  least one step inside the range (rangeMarginViolation). The fee is a
   *  FRACTION per side (0.00075 = 0.075%), never a percentage. Nothing here is
   *  a forecast: it is the profit of one completed buy-then-sell. */
  function gridPreview(input) {
    const lower = Number(input?.lower);
    const upper = Number(input?.upper);
    const grids = Number(input?.grids);
    const perOrder = Number(input?.perOrder);
    const budget = Number(input?.budget);
    const price = Number(input?.price);
    const fee = Number(input?.feeFraction);
    const spacingMultiple = Number(input?.minSpacingFeeMultiple);
    const minStepAbsPct = Number(input?.minStepAbsPct);
    if (!(lower > 0) || !(upper > lower) || !Number.isInteger(grids) || grids < 2) {
      return { ok: false, problem: "Enter a lower price below the upper price and at least 2 grids." };
    }
    const step = (upper - lower) / grids;
    const feeBoth = Number.isFinite(fee) && fee >= 0 ? 2 * fee : null;
    // Lowest buy (at the floor) earns the most per cycle; the highest buy
    // (one step under the ceiling) earns the least.
    const grossBest = step / lower;
    const grossWorst = step / (upper - step);
    const result = {
      ok: true,
      step,
      grossBestPct: grossBest * 100,
      grossWorstPct: grossWorst * 100,
      netBestPct: feeBoth === null ? null : (grossBest - feeBoth) * 100,
      netWorstPct: feeBoth === null ? null : (grossWorst - feeBoth) * 100,
      losesAfterFees: feeBoth !== null && grossWorst - feeBoth <= 0,
      // config.ts's fee-aware spacing rule, verbatim: the step measured against
      // the UPPER bound must clear max(multiple x round-trip fee, absolute
      // floor). Save is refused otherwise, so the preview must say so first.
      stepPctAtTop: (step / upper) * 100,
      requiredStepPct: null,
      tooTight: false,
      maxCapital: perOrder > 0 ? perOrder * grids : null,
      overBudget: perOrder > 0 && budget > 0 ? perOrder * grids > budget : false,
      priceState: "unknown",
    };
    if (feeBoth !== null && Number.isFinite(spacingMultiple)) {
      const feeFloorPct = spacingMultiple * feeBoth * 100;
      const required = Math.max(feeFloorPct, Number.isFinite(minStepAbsPct) ? minStepAbsPct : 0);
      result.requiredStepPct = required;
      result.tooTight = result.stepPctAtTop < required;
    }
    if (price > 0) {
      result.priceState = price < lower + step || price > upper - step ? "outside" : "inside";
    }
    return result;
  }

  /** True when any settings box holds something other than what was last
   *  loaded into it — i.e. typed but not saved. Restart applies only what is
   *  SAVED, so restarting over unsaved edits would keep the old grid while the
   *  boxes still show the new one. */
  function hasUnsavedEdits(current, loaded) {
    for (const [name, value] of Object.entries(current ?? {})) {
      const was = loaded && Object.hasOwn(loaded, name) ? loaded[name] : "";
      if (String(value ?? "").trim() !== String(was ?? "").trim()) return true;
    }
    return false;
  }

  /** Points a stroke cannot show: a segment that is a single "Mx y" with no
   *  following "L". That is every series with one value (a ledger's first
   *  day) and any value isolated between two NULL days. Without a mark the
   *  chart reads as empty when it is not. */
  function isolatedPoints(d) {
    const points = [];
    const segments = String(d).split("M").slice(1);
    for (const segment of segments) {
      if (segment.includes("L")) continue;
      const [x, y] = segment.trim().split(" ").map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push({ x: x.toFixed(1), y: y.toFixed(1) });
    }
    return points;
  }

  /** Geometry for the price-with-grid chart (23.4). Levels outside the close
   *  range widen the y-range so the whole ladder is visible. */
  function priceChartGeometry(chart, width, height, pad = 6) {
    const closes = Array.isArray(chart?.closes)
      ? chart.closes.map((c) => (typeof c?.close === "number" ? c.close : null))
      : [];
    const levels = Array.isArray(chart?.levels) ? chart.levels.filter((l) => typeof l === "number") : [];
    const real = closes.filter((c) => c !== null);
    const lo = Math.min(
      ...real,
      ...levels,
      typeof chart?.lowerBound === "number" ? chart.lowerBound : Infinity,
    );
    const hi = Math.max(
      ...real,
      ...levels,
      typeof chart?.upperBound === "number" ? chart.upperBound : -Infinity,
    );
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    const y = scale(lo, hi, height, pad);
    const path = seriesPath(closes, width, height, pad, { min: lo, max: hi });
    const rule = (price) => (height - y(price)).toFixed(1);
    // Fills as marks (23.4): x is the index of the fill's UTC day among the
    // closes, y its price. A fill on a day outside the window is not drawn.
    const dayIndex = new Map();
    if (Array.isArray(chart?.closes)) chart.closes.forEach((c, idx) => dayIndex.set(c?.day, idx));
    const x = scale(0, Math.max(1, closes.length - 1), width, pad);
    const fills = Array.isArray(chart?.fills)
      ? chart.fills
          .map((f) => {
            const idx = dayIndex.get(new Date(f?.ts ?? 0).toISOString().slice(0, 10));
            if (idx === undefined || typeof f?.price !== "number") return null;
            return { x: x(idx).toFixed(1), y: rule(f.price), side: f.side === "SELL" ? "SELL" : "BUY" };
          })
          .filter((m) => m !== null)
      : [];
    return {
      path: path.d,
      fills,
      levelYs: levels.map(rule),
      lowerY: typeof chart?.lowerBound === "number" ? rule(chart.lowerBound) : null,
      upperY: typeof chart?.upperBound === "number" ? rule(chart.upperBound) : null,
      lo,
      hi,
      outOfRangeDays: closes.filter(
        (c) =>
          c !== null &&
          ((typeof chart?.lowerBound === "number" && c < chart.lowerBound) ||
            (typeof chart?.upperBound === "number" && c > chart.upperBound)),
      ).length,
    };
  }

  /**
   * Amendment 2026-09-27c: Bot setup in words. Only the settings an operator
   * reasons about, each as a label and a sentence; every setting still sits,
   * under its real name, in the closed "All settings" list beside it.
   * feePctPerSide is a FRACTION (0.00075), so it is shown times 100.
   */
  function setupRows(keys) {
    const byKey = new Map((Array.isArray(keys) ? keys : []).map((k) => [k?.key, k]));
    const onOff = (v) => (v === true ? "on" : v === false ? "off" : "unknown");
    const rows = [
      [
        "useTestnet",
        "Exchange",
        (v) =>
          v === true ? "Binance testnet (practice money)" : v === false ? "Binance (real money)" : "unknown",
      ],
      [
        "shadowMode",
        "Paper trading",
        (v) =>
          v === true
            ? "on: watches the market, places no orders"
            : v === false
              ? "off: places real orders"
              : "unknown",
      ],
      ["symbol", "Pair", (v) => String(v)],
      [
        "symbol",
        "Money is kept in",
        (v) => {
          const { usd, quote } = pairAssets(v);
          return usd
            ? `${quote}, which tracks the US dollar: every $ on this page is ${quote}`
            : quote
              ? `${quote}; amounts on this page are in ${quote}, not dollars`
              : "the pair's second asset";
        },
      ],
      ["autopilotEnabled", "Auto-recenter", onOff],
      ["scanIntervalHours", "Auto-recenter checks every", (v) => `${v} hours`],
      [
        "maxRotationsPer30d",
        "Switches to another pair by itself",
        (v) => (v === 0 ? "never" : `at most ${v} times in 30 days`),
      ],
      [
        "pauseBuysOnRangeExit",
        "If the price leaves the range",
        (v) =>
          v === true ? "pause buying, keep selling" : v === false ? "halt and cancel all orders" : "unknown",
      ],
      [
        "feePctPerSide",
        "Fee per trade",
        (v) => (typeof v === "number" ? `${Number((v * 100).toFixed(4))}%` : "unknown"),
      ],
      ["maxRotateInventoryQuote", "Unsold coin a re-range may leave", (v) => String(v)],
      ["staleDataHaltSec", "Stops if market data goes quiet for", (v) => `${v} seconds`],
      ["telegramEnabled", "Telegram alerts", onOff],
    ];
    const out = [];
    for (const [key, label, say] of rows) {
      const entry = byKey.get(key);
      if (!entry || !Object.hasOwn(entry, "running")) continue;
      let value = say(entry.running);
      if (Object.hasOwn(entry, "staged") && JSON.stringify(entry.staged) !== JSON.stringify(entry.running)) {
        value += ` (saved as ${say(entry.staged)}, applies at the next restart)`;
      }
      out.push({ key, label, value });
    }
    return out;
  }

  /**
   * Amendment 2026-09-27c: the Market card's chart. The last hours of 1m
   * closes with every grid level across them, each coloured by the order
   * resting there (buy, sell, or none), and the current price. The y-range
   * always contains the whole grid, so a price outside it reads as outside.
   */
  function marketChartGeometry(candles, levels, lowerBound, upperBound, mid, width, height, pad = 6) {
    const closes = Array.isArray(candles)
      ? candles.map((c) => (Array.isArray(c) && typeof c[1] === "number" ? c[1] : null))
      : [];
    const rungs = Array.isArray(levels)
      ? levels
          .map((l) => ({
            price: Number(l?.price),
            side: l?.side === "BUY" || l?.side === "SELL" ? l.side : null,
          }))
          .filter((l) => Number.isFinite(l.price))
      : [];
    const real = closes.filter((c) => c !== null);
    const marks = [...real, ...rungs.map((l) => l.price)];
    if (typeof lowerBound === "number") marks.push(lowerBound);
    if (typeof upperBound === "number") marks.push(upperBound);
    if (typeof mid === "number" && mid > 0) marks.push(mid);
    if (real.length === 0 || marks.length === 0) return null;
    const lo = Math.min(...marks);
    const hi = Math.max(...marks);
    const y = scale(lo, hi, height, pad);
    const rule = (price) => (height - y(price)).toFixed(1);
    const first = candles.find((c) => Array.isArray(c));
    const last = [...candles].reverse().find((c) => Array.isArray(c));
    return {
      path: seriesPath(closes, width, height, pad, { min: lo, max: hi }).d,
      levels: rungs.map((l) => ({ y: rule(l.price), side: l.side, price: l.price })),
      lowerY: typeof lowerBound === "number" ? rule(lowerBound) : null,
      upperY: typeof upperBound === "number" ? rule(upperBound) : null,
      priceY: typeof mid === "number" && mid > 0 ? rule(mid) : null,
      lo,
      hi,
      fromMs: first ? first[0] : null,
      toMs: last ? last[0] + 60_000 : null,
      count: real.length,
    };
  }

  /**
   * Amendment 2026-09-27c: what the bot's safety check sees, in words, each
   * reading against the limit that pauses buying. The gate already decided;
   * these only show why. Also where the price sits in the range, and the
   * auto-recenter's next scan. Tone: ok / warn (near or at the limit) / alarm.
   */
  function marketConditions(status) {
    const m = status?.gate?.metrics ?? null;
    const items = [];
    const near = (value, max) => (value > max ? "alarm" : value > max * 0.7 ? "warn" : "ok");
    if (m?.warmup) {
      items.push({
        label: "Safety check",
        value: `warming up, ${m.warmup.have} of ${m.warmup.need} minutes seen`,
        limit: "buying waits until it has enough history",
        tone: "warn",
      });
    }
    if (m && typeof m.volRatio === "number") {
      items.push({
        label: "Choppiness",
        value: `${m.volRatio.toFixed(1)}\u00d7 its usual`,
        limit: `buying pauses above ${m.volRatioMax}\u00d7`,
        tone: near(m.volRatio, m.volRatioMax),
      });
    }
    if (m && typeof m.trendPctPerHour === "number") {
      const t = m.trendPctPerHour;
      const word = Math.abs(t) < 0.05 ? "flat" : t > 0 ? "rising" : "falling";
      items.push({
        label: "Trend",
        value: `${word}, ${t >= 0 ? "+" : "\u2212"}${Math.abs(t).toFixed(2)}% an hour`,
        limit: `buying pauses beyond ${m.trendMaxPctPerHour}% an hour either way`,
        tone: near(Math.abs(t), m.trendMaxPctPerHour),
      });
    }
    if (m) {
      items.push(
        typeof m.spreadRatio === "number"
          ? {
              label: "Spread",
              value: `${m.spreadRatio.toFixed(1)}\u00d7 its usual`,
              limit: `buying pauses above ${m.spreadMaxRatio}\u00d7`,
              tone: near(m.spreadRatio, m.spreadMaxRatio),
            }
          : { label: "Spread", value: "still measuring", limit: "", tone: "neutral" },
      );
      items.push(
        m.spikeCooldownMin > 0
          ? {
              label: "Big candle",
              value: `cooling down, ${Math.ceil(m.spikeCooldownMin)} min left`,
              limit: "buying pauses after a sharp one-minute move",
              tone: "warn",
            }
          : { label: "Big candle", value: "none recently", limit: "", tone: "ok" },
      );
    }
    const lower = Number(status?.lowerBound);
    const upper = Number(status?.upperBound);
    const mid = (Number(status?.bid) + Number(status?.ask)) / 2;
    if (upper > lower && mid > 0) {
      const pct = (a, b) => `${((Math.abs(a - b) / mid) * 100).toFixed(1)}%`;
      if (mid > upper) {
        items.push({
          label: "Price in range",
          value: `above the range by ${pct(mid, upper)}`,
          limit: "buys wait",
          tone: "alarm",
        });
      } else if (mid < lower) {
        items.push({
          label: "Price in range",
          value: `below the range by ${pct(lower, mid)}`,
          limit: "buys wait",
          tone: "alarm",
        });
      } else {
        const up = Math.round(((mid - lower) / (upper - lower)) * 100);
        items.push({
          label: "Price in range",
          value: `${up}% of the way up`,
          limit: `${pct(upper, mid)} to the top, ${pct(mid, lower)} to the bottom`,
          tone: up <= 10 || up >= 90 ? "warn" : "ok",
        });
      }
    }
    const auto = typeof status?.autopilot === "string" ? status.autopilot : null;
    items.push({
      label: "Auto-recenter",
      value: auto === null ? "off" : auto.split(" \u00b7 ")[0],
      limit: auto === null ? "" : (auto.split(" \u00b7 last: ")[1] ?? "no decision yet"),
      tone: "neutral",
    });
    return items;
  }

  /** The equity chart's max-drawdown span (23.4): x-extent from peak day to
   *  trough day among the points, or null when there is no drawdown. */
  function drawdownSpan(points, drawdown, width, pad = 6) {
    if (!drawdown || !Array.isArray(points) || !(drawdown.quote > 0)) return null;
    const idx = (day) => points.findIndex((p) => p?.day === day);
    const a = idx(drawdown.peakDay);
    const b = idx(drawdown.troughDay);
    if (a < 0 || b < 0) return null;
    const x = scale(0, Math.max(1, points.length - 1), width, pad);
    const left = x(Math.min(a, b));
    const right = x(Math.max(a, b));
    return { x: left.toFixed(1), width: Math.max(1, right - left).toFixed(1) };
  }

  function credentialRowPresentation(property, ageMs) {
    if (property?.state === "verified" && property.compliant === true) {
      return { tone: "verified", text: "Verified: set safely" };
    }
    if (property?.state === "verified" && property.compliant === false) {
      return { tone: "warning", text: "Warning: not set safely" };
    }
    if (property?.state === "unsupported") {
      return {
        tone: "unsupported",
        text: "Unsupported: this exchange cannot report it (always so on testnet)",
      };
    }
    if (property?.state === "stale") {
      return { tone: "stale", text: `Stale: last checked ${duration(ageMs)}, checking again later` };
    }
    if (property?.state === "failed") {
      return { tone: "failed", text: "Failed: the exchange did not answer; it tries again later" };
    }
    return { tone: "unknown", text: "Unknown: not checked yet" };
  }

  /** Amendment 2026-09-27d: what to change on Binance when a check is
   *  VERIFIED unsafe, and the short name the health strip uses for it. */
  const CREDENTIAL_FIXES = Object.freeze({
    withdrawalsDisabled: {
      short: "withdrawals ON",
      fix: "On Binance, API Management: edit this key and untick Enable Withdrawals. The bot never needs it.",
    },
    spotOnly: {
      short: "not spot only",
      fix: "On Binance, API Management: leave only Enable Spot & Margin Trading ticked; untick futures and every other permission.",
    },
    ipRestricted: {
      short: "no IP limit",
      fix: "On Binance, API Management: choose Restrict access to trusted IPs only and add your server's IP address.",
    },
  });

  function credentialFix(key, property) {
    return property?.state === "verified" && property.compliant === false
      ? (CREDENTIAL_FIXES[key]?.fix ?? null)
      : null;
  }

  /** The unsafe checks, by short name, for the health strip. Only VERIFIED
   *  unsafe counts: what could not be checked is neither alarm nor green. */
  function credentialAlarms(payload, mode) {
    const properties = payload?.properties ?? {};
    // A paper (shadow) instance runs on a read-only key by design, which the
    // spot-only check reads as "not spot only". That is the correct setup
    // there, not an alarm; the card still shows the result.
    const paper = /^SHADOW/.test(String(mode ?? ""));
    return Object.keys(CREDENTIAL_FIXES)
      .filter((key) => !(paper && key === "spotOnly"))
      .filter((key) => properties[key]?.state === "verified" && properties[key]?.compliant === false)
      .map((key) => CREDENTIAL_FIXES[key].short);
  }

  root.SisyphusUiLogic = Object.freeze({
    LOG_PAGE_CAP,
    configValueState,
    credentialAlarms,
    credentialFix,
    credentialRowPresentation,
    drawdownSpan,
    duration,
    equityPresentation,
    mergeEvents,
    olderButtonState,
    performancePresentation,
    priceChartGeometry,
    marketChartGeometry,
    marketConditions,
    setupRows,
    ratioText,
    resolveRoute,
    seriesPath,
    isolatedPoints,
    describeEvent,
    gridPreview,
    hasUnsavedEdits,
    healthItems,
    backtestPresentation,
    orderView,
    priceText,
    amountText,
    moneyText,
    pairAssets,
    suggestedRange,
    settingCaption,
    stagedBanner,
    stagedBaselineValue,
  });
})(globalThis);
