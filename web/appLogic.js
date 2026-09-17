// Pure browser-side state helpers. Kept separate from DOM wiring so routing,
// bounded event merging and staged-state language are directly testable with
// Node's built-in test runner; this is still plain, unbundled browser JS.
(function installUiLogic(root) {
  "use strict";

  const LOG_PAGE_CAP = 500;

  function resolveRoute(hash) {
    switch (hash) {
      case "#/config":
        return "config";
      case "#/credentials":
        return "credentials";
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
      result.priceState =
        price < lower + step || price > upper - step ? "outside" : "inside";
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
      return { tone: "verified", text: "Verified — restriction is satisfied" };
    }
    if (property?.state === "verified" && property.compliant === false) {
      return { tone: "warning", text: "Warning — restriction is not satisfied" };
    }
    if (property?.state === "unsupported") {
      return { tone: "unsupported", text: "Unsupported — cannot be verified on this venue" };
    }
    if (property?.state === "stale") {
      return { tone: "stale", text: `Stale — last checked ${duration(ageMs)}` };
    }
    if (property?.state === "failed") {
      return { tone: "failed", text: "Failed — exchange check did not succeed" };
    }
    return { tone: "unknown", text: "Unknown — no persisted snapshot" };
  }

  root.SisyphusUiLogic = Object.freeze({
    LOG_PAGE_CAP,
    configValueState,
    credentialRowPresentation,
    drawdownSpan,
    duration,
    equityPresentation,
    mergeEvents,
    olderButtonState,
    performancePresentation,
    priceChartGeometry,
    ratioText,
    resolveRoute,
    seriesPath,
    isolatedPoints,
    gridPreview,
    hasUnsavedEdits,
    settingCaption,
    stagedBanner,
    stagedBaselineValue,
  });
})(globalThis);
