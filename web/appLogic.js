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
      ? `running ${display(entry.running)} · staged ${display(entry.staged)}`
      : `running ${display(entry.running)} · staged unknown`;
  }

  function stagedBaselineValue(staged, entry) {
    const known = staged?.state === "in-sync" || staged?.state === "different";
    return known && Object.hasOwn(entry, "staged") ? Number(entry.staged) : undefined;
  }

  function olderButtonState(eventCount, endReached, cap = LOG_PAGE_CAP) {
    return {
      disabled: endReached || eventCount === 0 || eventCount >= cap,
      text: endReached ? "No older events" : "Load older",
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

  root.SisyphusUiLogic = Object.freeze({
    LOG_PAGE_CAP,
    configValueState,
    mergeEvents,
    olderButtonState,
    resolveRoute,
    stagedBanner,
    stagedBaselineValue,
  });
})(globalThis);
