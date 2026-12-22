import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { safeStaticPath, SECURITY_HEADERS } from "./webServer.js";
import { CONFIG_REFUSED_KEYS } from "./webControl.js";
import { stopQueuedMessage } from "./index.js";

const WEB_DIR = join(import.meta.dirname, "..", "web");
const read = (name: string): string => readFileSync(join(WEB_DIR, name), "utf8");

const html = read("index.html");
const js = read("app.js");
const css = read("app.css");
const design = read("DESIGN.md");
const logic = read("appLogic.js");

/** Comments are prose, not behaviour. Scanning them for forbidden API names
 *  would mean the file cannot document why it avoids them — and would let
 *  someone silence the check by rewording a comment instead of the code. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const jsCode = code(js);
const htmlCode = html.replace(/<!--[\s\S]*?-->/g, "");

// ---- 21.3a: text-content-only rendering ----

test("the control page never assigns markup", () => {
  for (const [name, source] of [
    ["app.js", jsCode],
    ["index.html", htmlCode],
  ] as const) {
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      assert.ok(
        !source.includes(sink),
        `${name} uses ${sink} — 21.3a requires text-content-only rendering, and this page ` +
          `renders halt reasons and event messages it did not author`,
      );
    }
  }
  assert.ok(jsCode.includes("textContent"), "values are inserted as text");
});

test("no eval-shaped construction sneaks markup in another way", () => {
  for (const sink of ["eval(", "new Function(", 'setTimeout("', 'setInterval("']) {
    assert.ok(!jsCode.includes(sink), `app.js uses ${sink}`);
  }
});

// ---- CSP compatibility: an inline block would simply not run ----

test("the page carries no inline script or style, which the CSP would refuse", () => {
  // <script src=...> is fine; <script>…</script> with a body is not.
  const inlineScript = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i;
  assert.ok(!inlineScript.test(htmlCode), "inline <script> would be blocked by script-src 'self'");
  assert.ok(!/<style[\s>]/i.test(htmlCode), "inline <style> would be blocked by style-src 'self'");
  assert.ok(!/\sstyle\s*=/i.test(htmlCode), "style attributes would be blocked too");
  assert.ok(!/\son[a-z]+\s*=/i.test(htmlCode), "inline event handlers would be blocked");
  assert.match(SECURITY_HEADERS["Content-Security-Policy"]!, /script-src 'self'/);
});

test("every asset the page references is local and servable", () => {
  const refs = [...htmlCode.matchAll(/(?:href|src)="([^"]+)"/g)]
    .map((m) => m[1]!)
    .filter((ref) => !ref.startsWith("#"));
  assert.ok(refs.length >= 2, "the page should reference its stylesheet and script");
  for (const ref of refs) {
    assert.ok(
      !/^(https?:)?\/\//.test(ref),
      `${ref} is remote — the CSP is default-src 'self' and it would not load`,
    );
    const assetPath = safeStaticPath(WEB_DIR, ref);
    assert.notEqual(assetPath, null, `${ref} is not servable by the static route`);
    assert.ok(assetPath !== null && existsSync(assetPath), `${ref} is referenced but missing on disk`);
  }
  assert.ok(css.length > 0 && js.length > 0);
});

interface UiLogic {
  resolveRoute: (hash: string) => "overview" | "config" | "credentials" | "logs";
  mergeEvents: (
    current: Array<{ id: number; ts: number; kind: string; message: string }>,
    incoming: Array<{ id: number; ts: number; kind: string; message: string }>,
    cap?: number,
  ) => Array<{ id: number; ts: number; kind: string; message: string }>;
  stagedBanner: (staged: { state: string; differentKeys?: string[]; reason?: string }) => {
    visible: boolean;
    text: string;
    tone: string;
  };
  configValueState: (entry: { running: unknown; staged?: unknown }) => string;
  stagedBaselineValue: (staged: { state: string }, entry: { staged?: unknown }) => number | undefined;
  olderButtonState: (
    eventCount: number,
    endReached: boolean,
    cap?: number,
  ) => {
    disabled: boolean;
    text: string;
  };
  credentialRowPresentation: (
    property: { state: string; compliant: boolean | null },
    ageMs: number | null,
  ) => { tone: string; text: string };
  duration: (ageMs: number | null) => string;
}

function browserLogic(): UiLogic {
  const context: { SisyphusUiLogic?: UiLogic } = {};
  runInNewContext(logic, context);
  assert.ok(context.SisyphusUiLogic);
  return context.SisyphusUiLogic;
}

test("acceptance 3: a hostile hash resolves to Overview and never reaches the DOM as markup", () => {
  const hostile = "#/<img src=x onerror=alert(1)>";
  assert.equal(browserLogic().resolveRoute(hostile), "overview");
  assert.ok(!jsCode.includes("$(location.hash)"));
  assert.ok(!jsCode.includes("getElementById(location.hash"));
  assert.ok(!jsCode.includes("querySelector(location.hash"));
  assert.ok(!jsCode.includes("innerHTML"));
});

test("acceptance 2: refused keys show exact server reasons and expose no input control", () => {
  for (const [key, reason] of Object.entries(CONFIG_REFUSED_KEYS)) {
    const row = html.match(new RegExp(`<div data-refused-key="${key}">([\\s\\S]*?)<\\/div>`))?.[1];
    assert.ok(row, `${key} has a dedicated refused row`);
    assert.ok(!/<input\b/i.test(row), `${key} must not provide somewhere to type`);
    assert.match(jsCode, /entry\.reason/, "the displayed reason is the server's exact string");
    assert.ok(reason.length > 0);
  }
});

test("acceptance 6: follow-mode merge is idempotent", () => {
  const merge = browserLogic().mergeEvents;
  const event = { id: 7, ts: 100, kind: "exchange", message: "hostile <error>" };
  const once = merge([], [event]);
  const twice = merge(once, [event]);
  assert.equal(twice.map((row) => row.id).join(","), "7");
});

test("acceptance 7: staged banner names differences and unknown is never in sync", () => {
  const banner = browserLogic().stagedBanner;
  const different = banner({ state: "different", differentKeys: ["lowerBound", "numGrids"] });
  assert.equal(different.visible, true);
  assert.match(different.text, /lowerBound, numGrids/);
  assert.match(different.text, /restart is required/i);
  const unknown = banner({ state: "unknown" });
  assert.equal(unknown.visible, true);
  assert.match(unknown.text, /unknown/i);
  assert.doesNotMatch(unknown.text, /^in sync$/i);
});

test("an invalid staged snapshot is an alarm with its restart-blocking reason", () => {
  const invalid = browserLogic().stagedBanner({ state: "invalid", reason: "numGrids must be at least 2" });
  assert.equal(invalid.visible, true);
  assert.equal(invalid.tone, "alarm");
  assert.match(invalid.text, /numGrids must be at least 2/);
  assert.match(invalid.text, /cannot restart/i);
});

test("unknown staged values never become no-op suppression baselines", () => {
  const baseline = browserLogic().stagedBaselineValue;
  assert.equal(baseline({ state: "unknown" }, { staged: 8 }), undefined);
  assert.equal(baseline({ state: "invalid" }, { staged: 8 }), undefined);
  assert.equal(baseline({ state: "different" }, { staged: 8 }), 8);
  assert.equal(baseline({ state: "in-sync" }, { staged: 9 }), 9);
});

test("refused and read-only config rows expose running and staged values", () => {
  const state = browserLogic().configValueState;
  assert.equal(state({ running: true, staged: false }), "running true, staged false");
  assert.equal(state({ running: "LINKUSDT" }), "running LINKUSDT, staged unknown");
  assert.match(jsCode, /configValueState\(entry\).*entry\.reason/s);
  assert.match(jsCode, /read-only-other[\s\S]*configValueState\(entry\)/);
});

test("load older exposes and disables a no-older-events terminal state", () => {
  const button = browserLogic().olderButtonState;
  assert.equal(button(20, true).disabled, true);
  assert.equal(button(20, true).text, "No older events");
  assert.equal(button(20, false).disabled, false);
  assert.equal(button(20, false).text, "Load older");
  // At the cap the button greys out but history has NOT ended — saying
  // "Load older" there is a lie the operator cannot see through.
  assert.equal(button(500, false).disabled, true);
  assert.equal(button(500, false).text, "Oldest 500 loaded");
  assert.equal(button(10, false, 10).text, "Oldest 10 loaded");
  assert.equal(button(0, false).disabled, true, "nothing loaded yet, nothing older to ask for");
  assert.match(jsCode, /incoming\.length < 100\) logsEndReached = true/);
});

test("acceptance 9: navigation is keyboard-operable and hidden panels leave the tab order", () => {
  const overview = html.indexOf('id="nav-overview"');
  const config = html.indexOf('id="nav-config"');
  const logs = html.indexOf('id="nav-logs"');
  assert.ok(overview >= 0 && overview < config && config < logs, "links are in DOM navigation order");
  assert.ok(!html.includes('id="nav-credentials"'), "Amendment 2026-09-27d: no Credentials tab");
  assert.match(html, /<a id="nav-overview"[^>]*href="#\/overview"/);
  assert.match(html, /id="config-panel"[^>]*hidden/);
  assert.match(html, /id="logs-panel"[^>]*hidden/);
  assert.match(jsCode, /setAttribute\("aria-current", "page"\)/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /\[hidden\][\s\S]*?display: none !important/);
});

test("Amendment 2026-09-27d: the key check lives in Settings; its snapshot is read at most once a minute", () => {
  assert.equal(browserLogic().resolveRoute("#/credentials"), "config", "an old bookmark lands on Settings");
  const settingsPage = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));
  assert.match(settingsPage, /<h2 id="credentials-title" class="section-title">Exchange key safety<\/h2>/);
  assert.equal((jsCode.match(/api\("\/api\/credentials"\)/g) ?? []).length, 1, "one fetch site");
  const refresh = jsCode.slice(jsCode.indexOf("async function refreshCredentials"));
  assert.match(
    refresh.slice(0, refresh.indexOf("\n}")),
    /if \(Date\.now\(\) - credentialsFetchedAt < CREDENTIALS_REFRESH_MS\) return;/,
  );
  assert.match(jsCode, /const CREDENTIALS_REFRESH_MS = 60_000;/);
});

test("Amendment 2026-09-27d: only a key VERIFIED unsafe raises the health alarm, and it says what to change", () => {
  const raw = browserLogic() as unknown as {
    credentialAlarms: (p: unknown, mode?: string) => string[];
    credentialFix: (k: string, p: unknown) => string | null;
    healthItems: (
      s: unknown,
      a: number,
      p: number,
      k?: string[],
    ) => { label: string; value: string; tone: string }[];
  };
  const bad = { state: "verified", compliant: false };
  const payload = {
    properties: {
      withdrawalsDisabled: bad,
      spotOnly: { state: "unsupported", compliant: null },
      ipRestricted: bad,
    },
  };
  assert.deepEqual([...raw.credentialAlarms(payload)], ["withdrawals ON", "no IP limit"]);
  for (const state of ["unsupported", "unknown", "stale", "failed"]) {
    assert.deepEqual(
      [...raw.credentialAlarms({ properties: { withdrawalsDisabled: { state, compliant: null } } })],
      [],
      `${state} raises nothing`,
    );
  }
  assert.match(raw.credentialFix("withdrawalsDisabled", bad)!, /untick Enable Withdrawals/);
  assert.equal(raw.credentialFix("withdrawalsDisabled", { state: "verified", compliant: true }), null);
  const first = raw.healthItems({ gate: { green: true } }, 1000, 5000, ["withdrawals ON"])[0]!;
  assert.deepEqual({ ...first }, { label: "Exchange key", value: "withdrawals ON", tone: "alarm" });
  assert.equal(
    raw.healthItems({ gate: { green: true } }, 1000, 5000, [])[0]!.label,
    "Data",
    "nothing added when all is well",
  );
  assert.match(
    jsCode,
    /healthItems\(\s*lastStatus,\s*age,\s*POLL_MS,\s*credentialAlarms\(lastCredentials, lastStatus\.mode\),?\s*\)/,
  );
  // Paper runs on a read-only key by design: spot-only is not its alarm; withdrawals still is.
  const both = { properties: { withdrawalsDisabled: bad, spotOnly: bad } };
  assert.deepEqual([...raw.credentialAlarms(both, "SHADOW")], ["withdrawals ON"]);
  assert.deepEqual([...raw.credentialAlarms(both, "LIVE")], ["withdrawals ON", "not spot only"]);
});

test("acceptance 2 UI: unsupported is distinct and is never rendered as verified or safe", () => {
  const shown = browserLogic().credentialRowPresentation({ state: "unsupported", compliant: null }, 1_000);
  assert.equal(shown.tone, "unsupported");
  assert.match(shown.text, /^Unsupported/);
  assert.doesNotMatch(shown.text, /^Verified|safe/i);
  assert.match(css, /\.credential-state-unsupported/);
});

test("acceptance 3 UI: a verified noncompliant withdrawal is a warning without flattening other rows", () => {
  const present = browserLogic().credentialRowPresentation;
  assert.equal(present({ state: "verified", compliant: false }, 0).tone, "warning");
  assert.equal(present({ state: "verified", compliant: true }, 0).tone, "verified");
  assert.match(jsCode, /withdrawalsDisabled/);
  assert.match(jsCode, /spotOnly/);
  assert.match(jsCode, /ipRestricted/);
});

test("acceptance 5 UI: stale is visually distinct and includes the snapshot age", () => {
  const shown = browserLogic().credentialRowPresentation({ state: "stale", compliant: null }, 14 * 3_600_000);
  assert.equal(shown.tone, "stale");
  assert.match(shown.text, /^Stale/);
  assert.match(shown.text, /14h ago/);
  assert.match(css, /\.credential-state-stale/);
});

test("the key-safety card is read-only and contains no key-material input", () => {
  const start = html.indexOf('<section class="card config-keys-card"');
  const end = html.indexOf("</section>", start);
  const panel = html.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(!/<input\b/i.test(panel));
  assert.ok(!/<form\b/i.test(panel));
  assert.ok(!/<button\b/i.test(panel));
  assert.doesNotMatch(panel, /api key|secret|prefix|suffix|masked fragment/i);
  assert.match(panel, /\.env/);
  assert.match(panel, /key this process last checked/i);
  assert.match(panel, /same-mode key rotation/i);
});

test("no remote font or asset is pulled in from the stylesheet", () => {
  assert.ok(!/@import/i.test(css), "@import would fetch cross-origin");
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!);
  for (const u of urls) assert.ok(!/^["']?(https?:)?\/\//.test(u), `${u} is remote`);
});

// ---- the destructive-action flow the page implements ----

test("the page sends the CSRF header the server requires", () => {
  assert.ok(jsCode.includes("X-Requested-With"), "state-changing requests are rejected without it");
  assert.ok(jsCode.includes("sisyphus-web"), "and the value has to match");
  assert.ok(jsCode.includes('credentials: "same-origin"'));
});

test("destructive actions route through the server's confirmation, not a local dialog", () => {
  assert.ok(!jsCode.includes("window.confirm"), "a JS confirm() proves nothing to the server");
  assert.ok(!/\bconfirm\(\)/.test(jsCode), "same for the bare global");
  assert.ok(jsCode.includes("confirmToken"), "the server's token is what authorizes the action");
  assert.ok(jsCode.includes("409"), "the first request is expected to be refused pending confirmation");
});

test("the confirmation dialog shows the server's summary, not a local restatement", () => {
  // The summary must come off the response body; a hard-coded sentence here
  // could drift from what the server actually does.
  assert.match(jsCode, /body\.summary/, "the dialog renders what the server said it will do");
});

test("the Config panel sends only fields the operator filled in", () => {
  const start = html.indexOf('id="config-full-form"');
  const end = html.indexOf("</form>", start);
  const form = html.slice(start, end);
  assert.ok(start >= 0 && end > start, "the Config panel has its staging form");
  for (const name of [
    "lowerBound",
    "upperBound",
    "numGrids",
    "quotePerOrder",
    "totalQuoteCapital",
    "maxDailyLossQuote",
    "maxUnrealizedLossQuote",
  ]) {
    assert.match(form, new RegExp(`name="${name}"`), `${name} belongs to the Config panel form`);
  }
  assert.match(
    jsCode,
    /configPayload\(\$\("config-full-form"\), configFullBaseline\)/,
    "the Config panel form is passed explicitly with its staged-value baseline",
  );
  assert.match(jsCode, /if \(raw === ""\) continue/, "a blank box means leave it alone, not set it to zero");
  assert.match(
    jsCode,
    /baseline\?\.has\(name\).*baseline\.get\(name\) === value/,
    "unchanged staged values are omitted",
  );
});

// ---- accessibility and responsiveness floor ----

test("the page states a viewport, a language, and labels its controls", () => {
  assert.match(html, /<html lang="en">/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /aria-labelledby="confirm-title"/);
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /aria-modal="true"/);
  const labels = (html.match(/class="field-label"/g) ?? []).length;
  assert.ok(labels >= 8, `every input needs a visible label (found ${labels})`);
});

test("dynamic operational state is announced without duplicating the visible data", () => {
  assert.match(html, /id="operational-status" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(html, /id="feed-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="panel-error"[^>]*role="alert"[^>]*aria-atomic="true"/);
});

test("the confirmation dialog traps and restores focus", () => {
  assert.match(jsCode, /confirmReturnFocus/);
  assert.match(jsCode, /target\.focus\(\)/, "closing returns focus to the action trigger");
  assert.match(jsCode, /e\.key !== "Tab"/, "Tab is contained while the modal is open");
  assert.match(jsCode, /first\.focus\(\)/);
  assert.match(jsCode, /last\.focus\(\)/);
});

test("the ladder exposes its levels and empty streams expose their state", () => {
  assert.ok(!/id="ladder"[^>]*role="img"/.test(html), "the ladder is not one opaque image");
  assert.match(html, /id="rungs"[\s\S]*?role="list"/);
  assert.match(jsCode, /setAttribute\("role", "listitem"\)/);
  assert.match(jsCode, /setAttribute\(\s*"aria-label"/);
  assert.match(html, /id="events-empty"/);
});

test("the marker uses normalized positioning that survives resize", () => {
  assert.ok(!jsCode.includes("getBoundingClientRect"));
  assert.match(jsCode, /\.style\.bottom\s*=/, "the marker position is applied through CSSOM");
  assert.match(jsCode, /clamped\s*\*\s*100/, "the marker position is a normalized percentage");
  assert.match(css, /\.marker-track[\s\S]*?position: absolute/);
});

test("the layout is responsive and respects reduced motion", () => {
  assert.match(css, /@media \(min-width/, "mobile-first with a wider-screen step");
  assert.match(css, /grid-template-areas:/, "desktop places whole sections with named areas");
  assert.match(css, /@media \(min-width: 64rem\) and \(min-height: 42rem\)/);
  assert.match(css, /grid-area: ladder/);
  assert.match(css, /grid-area: streams/);
  for (const area of ["settings", "controls", "candidates", "sizing", "report"]) {
    assert.match(css, new RegExp(`grid-area: ${area}`), `${area} has an explicit desktop area`);
  }
  assert.match(css, /\.rows \{[\s\S]*?max-height: 16rem;[\s\S]*?overflow-y: auto/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:focus-visible/, "keyboard focus stays visible");
  for (const match of css.matchAll(/transition:\s*([^;]+);/g)) {
    assert.match(match[1]!, /^none(?:\s*!important)?$/, "only the existing heartbeat may animate");
  }
  for (const match of css.matchAll(/animation:\s*([^;]+);/g)) {
    assert.match(match[1]!, /^(?:beat\b|none\b)/, "only the existing heartbeat may animate");
  }
});

// ---- measurable colour floor ---------------------------------------------

function token(name: string): string {
  const match = css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"));
  assert.ok(match, `missing --${name}`);
  return match[1]!;
}

function luminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/../g)!
    .map((part) => Number.parseInt(part, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(foreground: string, background: string): number {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
}

test("every token pair used for text reaches 4.5:1", () => {
  const pairs = [
    ["text", "void"],
    ["text", "slab"],
    ["text", "slab-hi"],
    ["text", "slab-hover"],
    ["text-dim", "void"],
    ["text-dim", "slab"],
    ["text-dim", "slab-hi"],
    ["text-faint", "void"],
    ["text-faint", "slab"],
    ["text-faint", "slab-hi"],
    ["buy", "slab"],
    ["sell", "slab"],
    ["alarm", "void"],
    ["alarm", "slab"],
    ["alarm", "slab-hi"],
    ["ok", "void"],
    ["ok", "slab"],
    ["gain", "void"],
    ["gain", "slab"],
    ["gain", "slab-hi"],
    ["loss", "void"],
    ["loss", "slab"],
    ["loss", "slab-hi"],
    ["warn", "void"],
    ["warn", "slab"],
    ["warn", "slab-hi"],
    ["live", "void"],
    ["void", "primary"],
    ["void", "primary-hover"],
    ["void", "warn"],
    ["void", "alarm"],
    ["void", "text"],
  ] as const;

  for (const [foreground, background] of pairs) {
    const ratio = contrast(token(foreground), token(background));
    assert.ok(ratio >= 4.5, `--${foreground} on --${background} is only ${ratio.toFixed(2)}:1`);
  }
});

test("the informative line and colour marks reach 3:1", () => {
  const pairs = [
    ["line", "void"],
    ["line", "slab"],
    ["line", "slab-hi"],
    ["line-soft", "void"],
    ["line-soft", "slab"],
    ["buy", "slab"],
    ["sell", "slab"],
    ["alarm", "slab"],
    ["gain", "slab"],
    ["loss", "slab"],
    ["warn", "slab"],
    ["live", "void"],
  ] as const;

  for (const [foreground, background] of pairs) {
    const ratio = contrast(token(foreground), token(background));
    assert.ok(ratio >= 3, `--${foreground} on --${background} is only ${ratio.toFixed(2)}:1`);
  }

  const pulseAlpha = Number(css.match(/\.pulse \{[\s\S]*?opacity:\s*([\d.]+)/)?.[1]);
  assert.ok(pulseAlpha >= 0 && pulseAlpha <= 1, "the heartbeat opacity is measurable");
  const pulse = token("ok")
    .slice(1)
    .match(/../g)!
    .map((part) => Number.parseInt(part, 16));
  const base = token("void")
    .slice(1)
    .match(/../g)!
    .map((part) => Number.parseInt(part, 16));
  const blended = `#${pulse
    .map((channel, index) => Math.round(channel * pulseAlpha + base[index]! * (1 - pulseAlpha)))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
  const pulseRatio = contrast(blended, token("void"));
  assert.ok(pulseRatio >= 3, `the heartbeat's resting mark is only ${pulseRatio.toFixed(2)}:1`);
});

function hueDegrees(hex: string): number {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((part) => Number.parseInt(part, 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

test("2026-09-17: money, state and order side never share a hue", () => {
  // Before this, gold meant profit AND healthy, red meant loss AND alarm, and
  // coral meant a resting sell AND a warning: sell and alarm sat 17 degrees
  // apart. Every pair of distinct roles must now be clearly apart. --loss and
  // --alarm are allowed to share red on purpose (both mean bad; alarm is
  // always a filled chip or button).
  const roles = ["gain", "loss", "ok", "warn", "buy", "sell"] as const;
  const MIN_DEGREES = 30;
  for (let i = 0; i < roles.length; i += 1) {
    for (let j = i + 1; j < roles.length; j += 1) {
      const a = roles[i]!;
      const b = roles[j]!;
      const raw = Math.abs(hueDegrees(token(a)) - hueDegrees(token(b)));
      const gap = Math.min(raw, 360 - raw);
      assert.ok(gap >= MIN_DEGREES, `--${a} and --${b} are only ${gap.toFixed(0)} degrees apart`);
    }
  }
  for (const role of ["warn", "sell"] as const) {
    const raw = Math.abs(hueDegrees(token("alarm")) - hueDegrees(token(role)));
    assert.ok(Math.min(raw, 360 - raw) >= MIN_DEGREES, `--alarm and --${role} must not share a hue`);
  }

  // Each axis uses only its own tokens.
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    assert.notEqual(at, -1, `${selector} exists`);
    return css.slice(at, css.indexOf("}", at));
  };
  assert.match(rule(".hero-money.money-up"), /var\(--gain\)/);
  assert.match(rule(".hero-money.money-down"), /var\(--loss\)/);
  assert.match(rule(".figure-up"), /var\(--gain\)/);
  assert.match(rule(".figure-down"), /var\(--loss\)/);
  assert.match(rule(".verdict-ok"), /var\(--ok\)/);
  assert.match(rule(".pulse-stale"), /var\(--warn\)/);
  assert.doesNotMatch(css, /\.verdict-warn \{[^}]*var\(--sell\)/, "a warning is never the sell colour");
  assert.doesNotMatch(rule(".button-primary"), /var\(--buy\)/, "the primary action is not a buy");
  assert.doesNotMatch(rule(".chart-equity"), /var\(--(ok|gain|loss)\)/, "the equity line is neutral");
});

test("the design record publishes the measured contrast and honest layout limitation", () => {
  assert.match(design, /3\.19:1/);
  assert.match(design, /5\.14:1/);
  assert.match(design, /1\.24:1/);
  assert.match(design, /3\.38:1/);
  assert.match(design, /one source order/i);
  assert.match(design, /cannot create a genuinely\s+different reading order/i);
});

// ---- deferred behavioural defects, closed 2026-08-07 ----

test("polling is single-flight and discards a superseded response", () => {
  // A 5s interval does not bound a request. Overlapping polls resolve in
  // whatever order the network decides, so a stalled response could repaint
  // the panel with a stale price and a grid that no longer exists.
  assert.match(jsCode, /let polling = false/);
  assert.match(jsCode, /if \(polling\) return/, "a second poll never starts while one is in flight");
  assert.match(jsCode, /seq !== pollSeq/, "a late response is dropped rather than rendered");
  assert.match(jsCode, /finally \{\s*polling = false/, "the guard clears even when a poll throws");
});

test("a slow poll drops queued ticks instead of immediately polling again", () => {
  const finallyBody = jsCode.match(/finally \{\s*polling = false;([\s\S]*?)\n {2}\}/)?.[1] ?? "";
  assert.match(jsCode, /function requestRefresh\(\) \{\s*if \(polling\) return/);
  assert.ok(!finallyBody.includes("requestRefresh"), "completion must wait for the next interval tick");
});

test("a lifecycle transition is shown, and gates the actions the server would refuse", () => {
  for (const phase of ["stopping", "halting", "rotating"]) {
    assert.match(jsCode, new RegExp(`status\\.phase === "${phase}"`), `${phase} is rendered`);
  }
  assert.match(jsCode, /function gateControls/);
  assert.match(
    jsCode,
    /\["stop", "rerange", "config-full-submit", "apply-settings"\]/,
    "the settings submit and stop are gated by the lifecycle phase",
  );
  // Restart is gated by the phase AND by unsaved edits, in one place.
  assert.match(jsCode, /lastSettled = settled;\s*applyRestartGate\(\)/);
  assert.match(jsCode, /restart\.disabled = !lastSettled \|\| unsaved/);
  assert.match(html, /id="config-full-submit"/);
  assert.match(html, /id="phase-note"[^>]*role="status"/);
  // The kill switch is a safety action the server never refuses; gating it
  // would remove the control exactly when something is already wrong.
  const gate = jsCode.slice(jsCode.indexOf("function gateControls"));
  assert.ok(!/"kill"/.test(gate.slice(0, gate.indexOf("\n}"))), "the kill switch is never disabled");
});

test("the halt switch and phase note remain outside every routed panel", () => {
  const overview = html.indexOf('id="overview-panel"');
  assert.ok(html.indexOf('id="kill"') < overview, "halt is global, before the routed panels");
  assert.ok(html.indexOf('id="phase-note"') < overview, "phase status is global, before the routed panels");
  assert.equal(html.match(/id="kill"/g)?.length, 1);
  assert.equal(html.match(/id="phase-note"/g)?.length, 1);
});

test("Amendment 2026-09-27c: grid settings live on the Settings page, and act only through the server", () => {
  // Operator decision 2026-09-27: watch on the Bot page, change in Settings.
  // The safety comes from the server, not the tab: staged changes, ceilings
  // that only tighten remotely, server confirmation.
  const start = html.indexOf('id="overview-panel"');
  const end = html.indexOf('id="config-panel"');
  const bot = html.slice(start, end);
  const settingsPage = html.slice(end, html.indexOf('id="logs-panel"'));
  assert.ok(start >= 0 && end > start, "the Bot panel is bounded before the Settings panel");
  assert.ok(!bot.includes('id="config-full-form"'), "no settings form on the Bot page");
  assert.match(settingsPage, /id="config-full-form"/);
  assert.match(settingsPage, /id="config-full-submit"/);
  assert.match(settingsPage, /id="grid-preview"/, "the effect of the settings is shown before saving");
  // Staging goes through control("config"), i.e. the server's confirmation.
  assert.match(jsCode, /await control\("config", payload\)/);
  // The Bot page still reads config: Restart is gated on unsaved edits.
  assert.match(jsCode, /route === "overview"\) \{[\s\S]*?api\("\/api\/config"\)/);
  // The engine card holds no inputs: stop is an action, not a setting.
  const engine = bot.slice(bot.indexOf('class="card controls overview-controls"'));
  assert.doesNotMatch(engine.slice(0, engine.indexOf("</section>")), /<input\b/);
});

test("follow mode advances from the newest loaded event with afterId", () => {
  assert.match(jsCode, /query\.set\("afterId", String\(newest\)\)/);
  assert.match(jsCode, /const newest = logEvents\.at\(0\)\?\.id/);
});

test("the staged banner starts hidden before the first config snapshot", () => {
  assert.match(html, /id="staged-banner"[^>]*hidden/);
});

test("a successful config action releases the Config panel from stale typed values", () => {
  const success =
    jsCode.match(
      /if \(action === "config" \|\| action === "apply" \|\| action === "restart" \|\| action === "rotate"\) \{([\s\S]*?)\n {2}\}/,
    )?.[1] ?? "";
  assert.match(success, /configFullTouched\.clear\(\)/);
});

test("Config panel fields are validated against config.ts's own rules, no stricter", () => {
  const listener = jsCode.slice(jsCode.indexOf('$("config-full-form").addEventListener("submit"'));
  assert.match(listener, /configPayload\(\$\("config-full-form"\), configFullBaseline\)/);
  assert.match(jsCode, /numGrids: \{ positive: true, integer: true, min: 2, max: 200 \}/);
  assert.match(jsCode, /must be greater than zero/);
  assert.match(jsCode, /must be a whole number/);
  assert.match(jsCode, /lowerBound must be below upperBound/);
  // Only checked when BOTH are supplied: staging one half of a range against
  // the running value is legitimate and the server judges that pair.
  assert.match(jsCode, /payload\.lowerBound !== undefined && payload\.upperBound !== undefined/);
});

test("Amendment 2026-09-27c: the Bot page holds the market, the grid and the engine; the rest lives in Settings", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  const tools = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));

  for (const id of ["candidates", "sizing-form", "report-toggle"]) {
    assert.ok(!bot.includes(`id="${id}"`), `${id} is a research tool and stays off the Bot page`);
    assert.ok(tools.includes(`id="${id}"`), `${id} belongs in Settings`);
  }
  for (const id of [
    "market-chart",
    "conditions",
    "ladder",
    "restart",
    "stop",
    "figures-title",
    "fills-title",
    "events-title",
  ]) {
    assert.ok(bot.includes(`id="${id}"`), `${id} is on the Bot page`);
  }
  assert.ok(tools.includes('id="config-full-form"'), "grid settings are in Settings");
  assert.match(html, /id="nav-config"[^>]*>Settings</);
  // The kill switch stays outside every panel, reachable from every route.
  const globalArea = html.slice(0, html.indexOf('id="overview-panel"'));
  assert.ok(globalArea.includes('id="kill"'), "the halt button is never behind a tab");
});

test("2026-09-17: the settings preview uses the engine's own geometry and a fee fraction", () => {
  const raw = browserLogic() as unknown as {
    gridPreview: (i: Record<string, number>) => Record<string, unknown>;
    settingCaption: (e: { running: unknown; staged?: unknown }) => string;
  };
  const p = JSON.parse(
    JSON.stringify(
      raw.gridPreview({
        lower: 100,
        upper: 110,
        grids: 10,
        perOrder: 12,
        budget: 100,
        price: 105,
        feeFraction: 0.00075,
      }),
    ),
  ) as Record<string, number | boolean | string>;
  assert.equal(p["ok"], true);
  assert.equal(p["step"], 1);
  // Best cycle buys at the floor: 1/100 = 1%, less 2 x 0.075% = 0.85%.
  assert.ok(Math.abs((p["netBestPct"] as number) - 0.85) < 1e-9);
  // Worst buys one step under the ceiling: 1/109, less fees.
  assert.ok(Math.abs((p["netWorstPct"] as number) - (1 / 109 - 0.0015) * 100) < 1e-9);
  assert.equal(p["maxCapital"], 120);
  assert.equal(p["overBudget"], true);
  assert.equal(p["priceState"], "inside");
  // One step of margin, exactly as rangeMarginViolation: 100.5 is inside [100,110] but not by a step.
  const edge = raw.gridPreview({ lower: 100, upper: 110, grids: 10, price: 100.5, feeFraction: 0.00075 });
  assert.equal(edge["priceState"], "outside");
  const thin = raw.gridPreview({ lower: 100, upper: 101, grids: 10, feeFraction: 0.00075 });
  assert.equal(thin["losesAfterFees"], true, "a step thinner than two fees is flagged");
  assert.equal(raw.gridPreview({ lower: 5, upper: 4, grids: 8 })["ok"], false);

  assert.equal(raw.settingCaption({ running: 8, staged: 8 }), "in use");
  assert.equal(raw.settingCaption({ running: 8, staged: 10 }), "running 8 now, 10 after restart");
  assert.equal(raw.settingCaption({ running: 8 }), "running 8; saved value unknown");
});

test("the screening button is a control, not a link that scans on render", () => {
  const config = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));
  assert.match(config, /<button id="screen"[^>]*type="button"/);
  assert.match(jsCode, /api\("\/api\/control\/screen", \{ method: "POST"/);
  // api() encodes the body; a pre-encoded string arrives as a JSON string and
  // the server rejects it. Every control call passes an object with payload.
  assert.doesNotMatch(jsCode, /api\("\/api\/control\/[a-z]+", \{[^}]*body: JSON\.stringify/);
  assert.match(jsCode, /api\("\/api\/control\/screen", \{ method: "POST", body: \{ payload: \{\} \} \}\)/);
  // Rendering the page must never trigger it: the only call site is the click.
  assert.equal(jsCode.split("/api/control/screen").length - 1, 1);
});

// ---- Section 23: decision data -------------------------------------------

interface Section23Logic {
  performancePresentation: (snapshot: unknown) => Record<string, string>;
  equityPresentation: (equity: unknown) => Record<string, unknown> | null;
  ratioText: (ratio: unknown, n: number) => string;
  seriesPath: (
    values: (number | null)[],
    width: number,
    height: number,
    pad?: number,
    range?: { min: number; max: number } | null,
  ) => { d: string; min: number; max: number; gaps: number[] };
  priceChartGeometry: (
    chart: unknown,
    width: number,
    height: number,
  ) => {
    path: string;
    levelYs: string[];
    lo: number;
    hi: number;
    outOfRangeDays: number;
    fills: { x: string; y: string; side: string }[];
  } | null;
  drawdownSpan: (
    points: { day: string }[],
    drawdown: { quote: number; peakDay: string | null; troughDay: string | null },
    width: number,
  ) => { x: string; width: string } | null;
}

function section23(): Section23Logic {
  return browserLogic() as unknown as Section23Logic;
}

test("23.1: the headline is Total PnL and nothing on the page is annualized or projected", () => {
  const p = section23().performancePresentation({
    totalQuoteCapital: 1000,
    runDays: 12.4,
    headline: {
      totalPnlQuote: -3.5,
      realizedNetQuote: 8,
      unrealizedQuote: -11.5,
      returnOnAllocationPct: -0.35,
      feesAllQuote: 1.2345,
      feesTodayQuote: 0.1,
      cyclesAll: 40,
      cyclesToday: 2,
      restingBuys: 5,
      restingSells: 1,
    },
    kpis: {
      captureRatio7d: 0.4,
      cycles7d: 4,
      reversals7d: 10,
      drawdownBudgetUsedPct: 61,
      worstDrawdownBudgetUsedPct7d: 70,
    },
  });
  assert.equal(p["totalPnl"], "-3.50");
  assert.equal(p["totalTone"], "down");
  assert.equal(p["returnOnAllocation"], "-0.35% of 1000 over the run");
  assert.equal(p["running"], "12.4d");
  assert.equal(p["capture7d"], "0.40 (4 of 10 offered)");
  assert.equal(p["drawdownTone"], "warn", "18.3: sustained readings above 60% argue for de-risking");
  for (const [name, source] of [
    ["index.html", htmlCode],
    ["app.js", jsCode],
    ["appLogic.js", code(logic)],
  ] as const) {
    assert.doesNotMatch(
      source,
      /\bAPR\b|annuali[sz]ed|projected|expected\s+(daily|monthly)|per\s+year/i,
      `${name} projects`,
    );
  }
});

test("23.6: a withheld ratio prints its refusal, a printed one carries n, and the disclaimer is in the same card", () => {
  const l = section23();
  assert.equal(
    l.ratioText({ value: null, note: "insufficient data (n=9, need 30)" }, 9),
    "insufficient data (n=9, need 30)",
  );
  assert.equal(l.ratioText({ value: 1.234, note: null }, 31), "1.23 (n=31)");
  assert.equal(l.ratioText(undefined, 0), "unavailable");
  const view = l.equityPresentation({
    ok: true,
    n: 31,
    totalReturnPct: 1.5,
    maxDrawdown: { quote: 4, pct: 0.4, peakDay: "2026-09-01", troughDay: "2026-09-05", daysToRecovery: null },
    sharpe: { value: 0.8, note: null },
    sortino: { value: null, note: "no downside observed in 31 daily observations" },
    disclaimer: "These are measurements … not a forecast",
    buyAndHold: { ok: true, totalReturnPct: 4, maxDrawdownPct: 9 },
  });
  assert.ok(view);
  assert.equal(view["sharpe"], "0.80 (n=31)");
  assert.equal(view["sortino"], "no downside observed in 31 daily observations");
  assert.match(String(view["headToHead"]), /bot -2\.50 points vs buy and hold\. Doing nothing paid better\./);
  assert.match(String(view["maxDrawdown"]), /not recovered/);
  // The DOM: the disclaimer element sits inside the equity card with the ratio list.
  const card = html.match(/<section class="perf-block equity-card"[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.match(card, /id="equity-figures"/);
  assert.match(card, /id="equity-disclaimer"/);
  assert.match(jsCode, /\$\("equity-disclaimer"\)\.textContent = view\.disclaimer/);
});

test("23.4: a NULL day breaks the equity line instead of being joined across", () => {
  const l = section23();
  const path = l.seriesPath([1, 2, null, 4, 5], 100, 50);
  assert.deepEqual([...path.gaps], [2]);
  assert.equal((path.d.match(/M/g) ?? []).length, 2, "two subpaths: the line restarts after the gap");
  assert.equal((path.d.match(/L/g) ?? []).length, 2);
  assert.equal(l.seriesPath([null, null], 100, 50).d, "");
  const flat = l.seriesPath([3, 3, 3], 100, 50);
  assert.ok(flat.d.length > 0, "a flat series still draws");
});

test("23.4: the price chart carries every grid level and counts closes outside the range", () => {
  const geo = section23().priceChartGeometry(
    {
      closes: [
        { day: "a", close: 95 },
        { day: "b", close: 130 },
        { day: "c", close: null },
        { day: "d", close: 85 },
      ],
      levels: [90, 100, 110],
      lowerBound: 90,
      upperBound: 110,
    },
    320,
    120,
  );
  assert.ok(geo);
  assert.equal(geo.levelYs.length, 3);
  assert.equal(geo.lo, 85);
  assert.equal(geo.hi, 130, "the y-range covers closes AND the whole ladder");
  assert.equal(geo.outOfRangeDays, 2);
  assert.equal(section23().priceChartGeometry({ closes: [], levels: [] }, 320, 120), null);
});

test("review finding 6: fills are marks on the price chart and the drawdown span is on the equity chart", () => {
  const l = section23();
  const dayB = Date.UTC(2026, 8, 2, 13);
  const geo = l.priceChartGeometry(
    {
      closes: [
        { day: "2026-09-01", close: 100 },
        { day: "2026-09-02", close: 105 },
        { day: "2026-09-03", close: 95 },
      ],
      levels: [90, 110],
      lowerBound: 90,
      upperBound: 110,
      fills: [
        { ts: dayB, side: "BUY", price: 101 },
        { ts: dayB + 1000, side: "SELL", price: 104 },
        { ts: Date.UTC(2026, 7, 1), side: "BUY", price: 100 }, // outside the window: not drawn
      ],
    },
    320,
    120,
  );
  assert.ok(geo);
  assert.equal(geo.fills.length, 2);
  assert.deepEqual([...geo.fills.map((f) => f.side)], ["BUY", "SELL"]);
  assert.equal(geo.fills[0]!.x, geo.fills[1]!.x, "both fills sit on day two's x");
  assert.match(jsCode, /svg\("circle", \{ cx: f\.x, cy: f\.y/);
  assert.match(css, /\.chart-fill-buy/);

  const span = l.drawdownSpan(
    [{ day: "a" }, { day: "b" }, { day: "c" }, { day: "d" }],
    { quote: 5, peakDay: "b", troughDay: "d" },
    320,
  );
  assert.ok(span);
  assert.ok(Number(span.width) > 0);
  assert.equal(l.drawdownSpan([{ day: "a" }], { quote: 0, peakDay: "a", troughDay: null }, 320), null);
  assert.match(jsCode, /"chart-drawdown"/);
  assert.match(jsCode, /\$\{d\.day\} \(partial\)/, "a partial past day says so in its row");
});

test("23.4: charts are built with the SVG namespace constructor and no markup sink", () => {
  assert.match(jsCode, /createElementNS\(SVG_NS, tag\)/);
  assert.match(jsCode, /const SVG_NS = "http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.ok(!jsCode.includes("innerHTML"));
  assert.match(html, /id="equity-chart"[^>]*role="img"[^>]*aria-labelledby="equity-summary"/);
  assert.match(html, /id="price-chart"[^>]*role="img"[^>]*aria-labelledby="price-summary"/);
  // Amendment 2026-09-27: the charts and the day table live in Activity tabs.
  for (const [panel, id] of [
    ["performance", "equity-chart"],
    ["performance", "price-chart"],
    ["days", "days-body"],
  ]) {
    const body = html.slice(html.indexOf(`id="panel-${panel}"`));
    assert.ok(
      body.indexOf(`id="${id}"`) > 0 && body.indexOf(`id="${id}"`) < body.indexOf('id="panel-log"'),
      `${id} in ${panel}`,
    );
  }
  assert.match(html, /id="days-body"/);
  assert.match(jsCode, /setAttribute\("scope", "row"\)/, "day cells are row headers");
});

test("23.5: a day whose mark is unknown prints 'unknown', never zero", () => {
  assert.match(
    jsCode,
    /typeof d\.inventoryMtmQuote === "number" \? money\(d\.inventoryMtmQuote\) : "unknown"/,
  );
});

test("23.7: the page reads the performance snapshot only on the Overview route and never computes it", () => {
  assert.match(jsCode, /await api\("\/api\/performance"\)/);
  const overview = jsCode.slice(
    jsCode.indexOf('if (route === "overview")'),
    jsCode.indexOf('} else if (route === "config")'),
  );
  assert.ok(overview.includes("/api/performance"), "fetched inside the overview branch");
  assert.doesNotMatch(
    jsCode,
    /\/api\/report[\s\S]*renderPerformance/,
    "not reconstructed from the text report",
  );
  assert.match(
    jsCode,
    /performance\.status === 200[\s\S]*?lastPerformance = null/,
    "a 503 clears the stale snapshot",
  );
});

test("amendment 2026-09-15: peer links are hidden until the server supplies an https URL", () => {
  assert.match(html, /id="nav-paper"[^>]*rel="noopener"[^>]*hidden/);
  assert.match(html, /id="nav-live"[^>]*rel="noopener"[^>]*hidden/);
  assert.match(
    jsCode,
    /links\[key\]\.startsWith\("https:\/\/"\)/,
    "the page re-checks the scheme before setting an href",
  );
  assert.match(
    jsCode,
    /node\.setAttribute\("href", "#"\)/,
    "a rejected link is reset, not left pointing anywhere",
  );
  assert.match(jsCode, /renderPeerLinks\(status\.links\)/);
});

test("2026-09-15 reshape: the masthead carries total PnL beside the price, and no label shouts", () => {
  assert.match(html, /id="hero-pnl"[^>]*class="hero-money"/);
  assert.match(jsCode, /renderHeroMoney\(snap\)/);
  assert.match(
    jsCode,
    /renderHeroMoney\(null\)/,
    "a missing snapshot clears the instrument instead of leaving a stale number",
  );
  assert.doesNotMatch(css, /text-transform:\s*uppercase/, "no uppercase labels anywhere");
  assert.doesNotMatch(code(logic), /·/, "no middle-dot joins in presentation strings");
  assert.doesNotMatch(jsCode, /·/, "no middle-dot joins in rendered strings");
  // Amendment 2026-09-27: a pinned ladder beside a taller column read as floating.
  assert.doesNotMatch(css, /position: sticky/, "nothing on the page is sticky");
  assert.match(css, /--radius-panel: 14px/);
});

// ---- 2026-09-17 layout, from the first real render --------------------------

test("2026-09-17: the halt switch sits in the masthead, not in a full-width card above Overview", () => {
  const masthead = html.slice(html.indexOf('<header class="masthead"'), html.indexOf("</header>"));
  assert.ok(masthead.includes('id="kill"'), "the kill switch is in the masthead");
  assert.match(masthead, /id="kill"[^>]*aria-describedby="kill-note"/, "its consequence is still announced");
  assert.ok(html.includes('id="kill-note"'));
  assert.doesNotMatch(html, /id="safety-title"/, "the full-width Safety card is gone");
});

test("2026-09-17: a risk figure's gain, loss or warning tone is never overridden to grey", () => {
  // The old `.figure-risk .figure-value` outranked `.figure-up/.figure-down/
  // .figure-warn`: a loss-budget warning could never appear.
  assert.doesNotMatch(css, /\.figure-risk \.figure-value \{/);
  assert.match(
    css,
    /\.figure-risk \.figure-value:not\(\.figure-up\):not\(\.figure-down\):not\(\.figure-warn\)/,
  );
});

test("2026-09-17: a lone chart value is drawn as a point instead of an invisible stroke", () => {
  const raw = browserLogic() as unknown as {
    isolatedPoints: (d: string) => { x: string; y: string }[];
  };
  // The logic runs in its own script context; compare plain data, not prototypes.
  const logic = {
    isolatedPoints: (d: string) => JSON.parse(JSON.stringify(raw.isolatedPoints(d))) as unknown,
  };
  assert.deepEqual(logic.isolatedPoints("M314.0 49.9"), [{ x: "314.0", y: "49.9" }]);
  assert.deepEqual(logic.isolatedPoints("M6.0 1.0L7.0 2.0"), []);
  assert.deepEqual(logic.isolatedPoints("M1.0 2.0L3.0 4.0M5.0 6.0"), [{ x: "5.0", y: "6.0" }]);
  assert.deepEqual(logic.isolatedPoints(""), []);
  assert.match(jsCode, /isolatedPoints\(bot\.d\)/);
  assert.match(jsCode, /isolatedPoints\(geo\.path\)/);
});

test("2026-09-17 review: the preview applies config.ts's fee-aware spacing rule, so it never says 'can start' on a grid Save refuses", () => {
  const raw = browserLogic() as unknown as {
    gridPreview: (i: Record<string, number>) => Record<string, unknown>;
  };
  const plainData = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, number | boolean | null>;
  // The reviewer's case: 100-101 in 3 grids at 0.075% per side. The gap is
  // 0.33% of the upper bound; the rule needs max(4 x 0.15%, 0.15%) = 0.6%.
  const tight = plainData(
    raw.gridPreview({
      lower: 100,
      upper: 101,
      grids: 3,
      price: 100.5,
      feeFraction: 0.00075,
      minSpacingFeeMultiple: 4,
      minStepAbsPct: 0.15,
    }),
  );
  assert.equal(tight["tooTight"], true);
  assert.ok(Math.abs((tight["requiredStepPct"] as number) - 0.6) < 1e-9);
  assert.ok(
    Math.abs((tight["stepPctAtTop"] as number) - (1 / 3 / 101) * 100) < 1e-9,
    "measured against the UPPER bound, as config.ts does",
  );
  // The canary's live grid clears it.
  const live = plainData(
    raw.gridPreview({
      lower: 73196.52,
      upper: 78663.48,
      grids: 8,
      feeFraction: 0.00075,
      minSpacingFeeMultiple: 4,
      minStepAbsPct: 0.15,
    }),
  );
  assert.equal(live["tooTight"], false);
  // At zero fees the absolute floor takes over, exactly as in config.ts.
  const zeroFee = plainData(
    raw.gridPreview({
      lower: 100,
      upper: 101,
      grids: 10,
      feeFraction: 0,
      minSpacingFeeMultiple: 4,
      minStepAbsPct: 0.15,
    }),
  );
  assert.equal(zeroFee["requiredStepPct"], 0.15);
  assert.equal(zeroFee["tooTight"], true);
  assert.match(jsCode, /if \(p\.tooTight\) \{\s*problems\.push/);
});

test("2026-09-17 review: Restart is blocked while the settings boxes hold unsaved edits", () => {
  const raw = browserLogic() as unknown as {
    hasUnsavedEdits: (current: Record<string, string>, loaded: Record<string, string>) => boolean;
  };
  assert.equal(
    raw.hasUnsavedEdits({ lowerBound: "100", numGrids: "8" }, { lowerBound: "100", numGrids: "8" }),
    false,
  );
  assert.equal(
    raw.hasUnsavedEdits({ lowerBound: "99", numGrids: "8" }, { lowerBound: "100", numGrids: "8" }),
    true,
  );
  assert.equal(
    raw.hasUnsavedEdits({ lowerBound: " 100 " }, { lowerBound: "100" }),
    false,
    "whitespace is not an edit",
  );
  assert.equal(
    raw.hasUnsavedEdits({ lowerBound: "" }, {}),
    false,
    "an empty box before config loads is not an edit",
  );
  assert.equal(raw.hasUnsavedEdits({ lowerBound: "5" }, {}), true);

  // Restart applies only what is saved. The phase gate and the unsaved gate
  // decide it together, every poll, so neither can re-enable it over the other.
  assert.match(jsCode, /restart\.disabled = !lastSettled \|\| unsaved/);
  assert.doesNotMatch(
    jsCode,
    /\[\s*"restart",\s*"stop",\s*"config-full-submit",?\s*\]/,
    "the phase gate no longer sets restart on its own",
  );
  assert.match(jsCode, /configFullLoaded\[entry\.key\] = input\.value/);
  // After a restart the boxes reload from the server instead of keeping typed values.
  assert.match(
    jsCode,
    /action === "config" \|\| action === "apply" \|\| action === "restart" \|\| action === "rotate"\) \{[\s\S]*?configFullTouched\.clear\(\)/,
  );
  assert.match(html, /id="restart-note"[^>]*hidden/);
});

// ---- Section 24 stage 1 ---------------------------------------------------------

interface Section24Logic {
  describeEvent: (
    e: { kind: string; message: string },
    symbol?: string,
  ) => { text: string; tone: string; raw: string };
  orderView: (o: Record<string, unknown>, mid: number, now: number) => Record<string, unknown>;
  healthItems: (
    s: Record<string, unknown>,
    beatAgeMs: number,
    pollMs: number,
  ) => { label: string; value: string; tone: string }[];
}
function section24(): Section24Logic {
  const raw = browserLogic() as unknown as Section24Logic;
  const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  return {
    describeEvent: (e, symbol) => plain(raw.describeEvent(e, symbol)),
    orderView: (o, m, n) => plain(raw.orderView(o, m, n)),
    healthItems: (s, a, p) => plain(raw.healthItems(s, a, p)),
  };
}

test("24.1: engine events read as plain sentences with a tone, and unknown text is never hidden", () => {
  const { describeEvent } = section24();
  const cases: [string, string, RegExp, string][] = [
    [
      "gate",
      "gate RED: spike cooldown: 12 min remaining",
      /Buying paused: a sharp price spike, 12 min/,
      "warn",
    ],
    ["gate", "gate GREEN: trading enabled", /buying is allowed/, "ok"],
    [
      "halt",
      "market data stale for 41s (> 30s) — never trade blind",
      /Bot halted: no market data for 41s/,
      "alarm",
    ],
    ["halt", "daily loss limit reached", /Bot halted: daily loss limit reached/, "alarm"],
    [
      "cycle",
      "cycle closed at L3: PnL 0.2051 (fees 0.0180)",
      /Grid 3 completed a buy and sell: \+0\.2051 after 0\.018/,
      "ok",
    ],
    ["cycle", "cycle closed at L3: PnL -0.0100 (fees 0.0180)", /−0\.01/, "warn"],
    ["stream", "user-data stream gap epoch 2: pausing new orders — closed", /new orders paused/, "alarm"],
    [
      "warn",
      "feePctPerSide 0.00075 assumes the BNB discount but fees are paid in USDT — discount NOT active",
      /BNB discount.*not active/,
      "warn",
    ],
    ["pair", "repricing SELL: level L4 -> L5 (price moved)", /from grid 4 to grid 5/, "neutral"],
  ];
  for (const [kind, message, expected, tone] of cases) {
    const said = describeEvent({ kind, message });
    assert.match(said.text, expected, `${kind}: ${message}`);
    assert.equal(said.tone, tone, `${kind} tone`);
    assert.equal(said.raw, message, "the raw text always travels with the sentence");
  }
  const unknown = describeEvent({ kind: "something-new", message: "an event nobody mapped" });
  assert.equal(unknown.text, "an event nobody mapped", "unmapped events show verbatim");
  // Halts and stream gaps are never softened below alarm.
  assert.equal(describeEvent({ kind: "halt", message: "anything" }).tone, "alarm");
  assert.equal(describeEvent({ kind: "quarantine", message: "anything" }).tone, "alarm");
});

test("2026-10-16: a cycle in the log names its money, like the Cycles tab beside it", () => {
  const { describeEvent } = section24();
  const closed = { kind: "cycle", message: "cycle closed at L3: PnL 0.2051 (fees 0.0180)" };
  assert.equal(
    describeEvent(closed, "BTCUSDT").text,
    "Grid 3 completed a buy and sell: +$0.2051 after $0.0180 in fees",
  );
  assert.equal(
    describeEvent(closed, "ETHBTC").text,
    "Grid 3 completed a buy and sell: +0.2051 BTC after 0.018 BTC in fees",
    "a coin-quoted pair never implies dollars",
  );
  // No symbol in hand (the first paint, before any status): a bare number, as before.
  assert.match(describeEvent(closed).text, /\+0\.2051 after 0\.018 in fees/);
  // The wiring: the log and the backtest rows are given the running symbol.
  assert.match(jsCode, /describeEvent\(event, lastStatus\?\.symbol\)/);
  assert.match(jsCode, /backtestPresentation\(b, Date\.now\(\), lastStatus\?\.symbol\)/);
});

test("24.1: a shutdown event says what happened, never 'stopped' for a request that was ignored or queued", () => {
  const { describeEvent } = section24();
  // Built from the producers' own text, so a reworded message fails here.
  const cases: [string, RegExp, string][] = [
    ["restart requested (web UI) ignored — a safety transition is already in flight", /ignored/, "warn"],
    [stopQueuedMessage("stop requested (web UI)"), /Stop queued/, "warn"],
    ["config applied and restart requested (web UI)", /Settings saved and the bot restarted/, "neutral"],
    ["restart requested (web UI)", /restarted from this page/, "neutral"],
    ["stop requested (web UI)", /stopped from this page/, "neutral"],
    ["SIGTERM", /stopped on the host/, "neutral"],
    ["quit requested (q)", /^The bot stopped: quit requested \(q\)$/, "neutral"],
  ];
  for (const [message, expected, tone] of cases) {
    const said = describeEvent({ kind: "shutdown", message });
    assert.match(said.text, expected, message);
    assert.equal(said.tone, tone, `${message} tone`);
    assert.equal(said.raw, message);
  }
});

test("24.1: an order row shows side, grid, distance from price and age", () => {
  const { orderView } = section24();
  const now = 10 * 3_600_000;
  const sell = orderView(
    {
      side: "SELL",
      level: 7,
      price: "102.00",
      origQty: "0.5",
      executedQty: "0",
      createdAt: now - 3 * 3_600_000,
    },
    100,
    now,
  );
  assert.equal(sell["side"], "SELL");
  assert.equal(sell["level"], "grid 7");
  assert.equal(sell["distance"], "+2.00%");
  assert.equal(sell["age"], "3h ago");
  assert.equal(sell["partial"], false);
  const buy = orderView(
    { side: "BUY", level: 1, price: "97.00", origQty: "0.5", executedQty: "0.1", createdAt: now },
    100,
    now,
  );
  assert.equal(buy["distance"], "−3.00%");
  assert.equal(buy["partial"], true);
  assert.equal(
    orderView({ side: "BUY", level: 1, price: "97", origQty: "1", executedQty: "0" }, 0, now)["distance"],
    "—",
  );
  // A previous generation's order is not labelled with a current grid level.
  const raw = browserLogic() as unknown as {
    orderView: (
      o: Record<string, unknown>,
      mid: number,
      now: number,
      gen: number | null,
    ) => Record<string, unknown>;
  };
  const old = {
    side: "SELL",
    level: 5,
    generation: 1,
    price: "102",
    origQty: "1",
    executedQty: "0",
    createdAt: now,
  };
  assert.equal(raw.orderView(old, 100, now, 2)["level"], "left from the previous grid");
  assert.equal(raw.orderView({ ...old, generation: 2 }, 100, now, 2)["level"], "grid 5");
  assert.equal(
    raw.orderView(old, 100, now, null)["level"],
    "grid 5",
    "unknown generation falls back to the level",
  );
});

test("24.1: the health strip judges freshness, engine state, stream, gate and loss budget, and never judges API weight", () => {
  const { healthItems } = section24();
  const ok = healthItems(
    { gate: { green: true }, perf: { unrealized: 0, unrealizedLimit: 30 }, apiWeight: 7 },
    1000,
    5000,
  );
  assert.deepEqual(
    ok.map((i) => i.tone),
    ["ok", "ok", "ok", "ok", "ok", "neutral"],
  );
  const bad = healthItems(
    {
      halted: true,
      userStreamGap: true,
      gate: { green: false },
      perf: { unrealized: -27, unrealizedLimit: 30 },
      apiWeight: 5000,
    },
    60_000,
    5000,
  );
  const byLabel = Object.fromEntries(bad.map((i) => [i.label, i]));
  assert.equal(byLabel["Data"]!.tone, "alarm");
  assert.equal(byLabel["Engine"]!.value, "halted");
  assert.equal(byLabel["Order updates"]!.tone, "alarm");
  assert.equal(byLabel["Market"]!.tone, "warn");
  assert.equal(byLabel["Loss budget"]!.value, "90% used");
  assert.equal(byLabel["Loss budget"]!.tone, "alarm");
  assert.equal(byLabel["API weight, last minute"]!.tone, "neutral", "no guessed limit");
  assert.equal(healthItems({}, NaN, 5000)[0]!.value, "waiting");
  // Paper has no order stream: never "live", never an alarm.
  for (const mode of ["SHADOW", "SHADOW-LIVE"]) {
    const paper = Object.fromEntries(
      healthItems({ mode, gate: { green: true } }, 1000, 5000).map((i) => [i.label, i]),
    );
    assert.deepEqual(paper["Order updates"], {
      label: "Order updates",
      value: "none (paper)",
      tone: "neutral",
    });
  }
  const testnet = Object.fromEntries(healthItems({ mode: "TESTNET" }, 1000, 5000).map((i) => [i.label, i]));
  assert.equal(testnet["Order updates"]!.value, "live");
});

test("24.1: the Bot page has one tabbed Activity card, fetches orders and cycles, and keeps the raw log route", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  for (const tab of ["orders", "cycles", "fills", "log"]) {
    assert.match(bot, new RegExp(`id="tab-${tab}"[^>]*role="tab"`), `${tab} is a tab`);
    assert.match(bot, new RegExp(`id="panel-${tab}"[^>]*role="tabpanel"`), `${tab} has a panel`);
  }
  assert.match(bot, /id="panel-orders"[^>]*role="tabpanel"(?![^>]*hidden)/, "Orders opens first");
  for (const tab of ["cycles", "fills", "log"]) assert.match(bot, new RegExp(`id="panel-${tab}"[^>]*hidden`));
  assert.match(
    jsCode,
    /e\.key === "ArrowRight" \? 1 : e\.key === "ArrowLeft" \? -1/,
    "arrow keys move between tabs",
  );
  assert.match(
    jsCode,
    /route === "overview"\) \{[\s\S]*?api\("\/api\/orders"\)[\s\S]*?api\("\/api\/cycles\?limit=50"\)/,
  );
  assert.match(jsCode, /const said = describeEvent\(event, lastStatus\?\.symbol\)/);
  assert.match(jsCode, /body\.setAttribute\("title", said\.raw\)/, "the raw engine text stays reachable");
  // The Logs route still renders raw kind and message, unmapped.
  const eventRow = jsCode.slice(
    jsCode.indexOf("function eventRow"),
    jsCode.indexOf("function updateLogMeta"),
  );
  assert.ok(!eventRow.includes("describeEvent"), "Logs is the raw record");
  assert.match(html, /<ul id="health" class="health-strip"/);
  const globalArea = html.slice(0, html.indexOf('id="overview-panel"'));
  assert.ok(globalArea.includes('id="health"'), "health is visible from every route");
});

test("24.2: suggested range comes only from a fresh saved scan's row for the running symbol, and never saves", () => {
  const raw = browserLogic() as unknown as {
    suggestedRange: (p: unknown, symbol: string) => Record<string, unknown>;
  };
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
  const row = {
    symbol: "BTCUSDT",
    role: "incumbent",
    eligible: true,
    lowerBound: 73765.36,
    upperBound: 79274.82,
    stepPctAtTop: 0.87,
  };
  const fresh = {
    scanTs: 1,
    ageMs: 20 * 60_000,
    stale: false,
    incumbent: "BTCUSDT",
    candidates: [row],
    rejected: [],
  };
  const ok = plain(raw.suggestedRange(fresh, "BTCUSDT"));
  assert.equal(ok["ok"], true);
  assert.equal(ok["lower"], 73765.36);
  assert.equal(ok["upper"], 79274.82);
  assert.equal(ok["age"], "20m ago");
  // The capped lists can omit a low-scoring incumbent; its own row is still used.
  const outranked = {
    ...fresh,
    candidates: [{ ...row, symbol: "HOTUSDT", role: "candidate" }],
    incumbentRow: row,
  };
  assert.equal(plain(raw.suggestedRange(outranked, "BTCUSDT"))["ok"], true);
  // An unhealthy incumbent lands in `rejected`; its derived range is still its own.
  assert.equal(
    plain(raw.suggestedRange({ ...fresh, candidates: [], rejected: [row] }, "BTCUSDT"))["ok"],
    true,
  );
  assert.match(String(plain(raw.suggestedRange({ ...fresh, stale: true }, "BTCUSDT"))["problem"]), /too old/);
  assert.match(String(plain(raw.suggestedRange({ scanTs: null }, "BTCUSDT"))["problem"]), /No scan/);
  assert.match(String(plain(raw.suggestedRange(fresh, "ETHUSDT"))["problem"]), /no row for ETHUSDT/);
  // A candidate row for the same symbol is not the incumbent's derived range.
  assert.equal(
    plain(raw.suggestedRange({ ...fresh, candidates: [{ ...row, role: "candidate" }] }, "BTCUSDT"))["ok"],
    false,
  );
  assert.match(
    String(
      plain(raw.suggestedRange({ ...fresh, candidates: [{ ...row, lowerBound: null }] }, "BTCUSDT"))[
        "problem"
      ],
    ),
    /could not derive/,
  );

  const handler = jsCode.slice(
    jsCode.indexOf('$("suggest-range").addEventListener'),
    jsCode.indexOf('$("config-full-form").addEventListener("submit"'),
  );
  assert.match(handler, /api\("\/api\/candidates"\)/, "reads the saved scan");
  assert.ok(!/control\(|\/api\/control\//.test(handler), "never scans and never saves");
  assert.match(
    handler,
    /configFullTouched\.add\(name\)/,
    "filled values count as edits, so Restart stays blocked until Save",
  );
});

test("24.2: the backtest result reads as a past window with its caveat, never a projection", () => {
  const raw = browserLogic() as unknown as {
    backtestPresentation: (b: unknown, now: number) => Record<string, unknown>;
  };
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
  assert.equal(plain(raw.backtestPresentation({ state: "idle" }, 0))["status"], "");
  const running = plain(
    raw.backtestPresentation({ state: "running", startedAtMs: 0, days: 7, overrides: {} }, 12_000),
  );
  assert.equal(running["running"], true);
  assert.match(String(running["status"]), /last 7 days.*12s/);
  const done = plain(
    raw.backtestPresentation(
      {
        state: "done",
        startedAtMs: 0,
        finishedAtMs: 3000,
        days: 7,
        overrides: { numGrids: 8 },
        summary: {
          days: 7,
          cycles: 12,
          netQuote: 1.17,
          feeQuote: 0.2,
          worstDrawdownQuote: -6.6,
          outOfRangePct: 0,
          gateRedPct: 6,
          halted: false,
          haltReason: null,
        },
      },
      3000,
    ),
  );
  assert.equal(done["showCaveat"], true, "the optimistic-fills caveat always accompanies a result");
  assert.match(
    String(done["status"]),
    /Over the last 7 days with grids 8\./,
    "the form's words, not key names",
  );
  const crossesMidnight = plain(
    raw.backtestPresentation(
      {
        state: "done",
        startedAtMs: 0,
        finishedAtMs: 1,
        days: 1,
        overrides: {},
        summary: {
          days: 2,
          cycles: 1,
          netQuote: 0,
          feeQuote: 0,
          worstDrawdownQuote: 0,
          outOfRangePct: 0,
          gateRedPct: 0,
          halted: false,
          haltReason: null,
        },
      },
      1,
    ),
  );
  assert.match(
    String(crossesMidnight["status"]),
    /Over the last 1 days/,
    "the requested window, not calendar days touched",
  );
  const text = JSON.stringify(done).toLowerCase();
  for (const forbidden of ["apr", "annual", "per year", "projected", "expected"]) {
    assert.ok(!text.includes(forbidden), `no ${forbidden} (23.8)`);
  }
  const halted = plain(
    raw.backtestPresentation(
      {
        state: "done",
        startedAtMs: 0,
        finishedAtMs: 1,
        days: 7,
        overrides: {},
        summary: {
          days: 7,
          cycles: 0,
          netQuote: -3,
          feeQuote: 0,
          worstDrawdownQuote: -30,
          outOfRangePct: 0,
          gateRedPct: 0,
          halted: true,
          haltReason: "unrealized loss limit",
        },
      },
      1,
    ),
  );
  assert.match(String(halted["status"]), /would have halted: unrealized loss limit/);
  assert.match(html, /id="backtest-caveat"[^>]*hidden[\s\S]*?not a forecast[\s\S]*?optimistic/);
  // The page sends an object body with payload, never a pre-encoded string.
  assert.match(jsCode, /api\("\/api\/control\/backtest", \{ method: "POST", body: \{ payload \} \}\)/);
});

test("24.2: the engine runs the backtest on a worker with no inherited flags and the effective testnet flag", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const wiring = index.slice(
    index.indexOf("const startBacktest = ("),
    index.indexOf("controlServer = createControlServer({"),
  );
  assert.match(wiring, /new Worker\(new URL\("\.\/backtestWorker\.js", import\.meta\.url\)/);
  assert.match(wiring, /execArgv: \[\]/, "npm run bot's --env-file flag must not reach the worker");
  assert.match(wiring, /worker\.unref\(\)/, "a replay never holds the engine process open at shutdown");
  assert.match(
    wiring,
    /baseRaw: \{ \.\.\.readRawConfig\(\), useTestnet: config\.useTestnet \}/,
    "deployment pins live in the env",
  );
  assert.match(wiring, /state === "running"\)\s*return \{ started: false/, "one at a time");
  // Process scope, not session scope: a rotation starts a new session in the
  // same process while an old worker may still be replaying.
  assert.match(index, /const backtestSnapshot = backtestJob;/);
  assert.match(index, /^const backtestJob: \{ current:/m);
  // A worker that never starts is reported as not started (no 202, no cooldown).
  assert.match(wiring, /return \{ started: false, reason: `the backtest could not start:/);
  // Logging from a worker that outlived its session can never throw.
  assert.match(wiring, /const note = \(message: string\): void => \{\s*try \{\s*onEvent\("web", message\);/);
  assert.ok(!/\bonEvent\(\s*"web",\s*`backtest/.test(wiring), "all backtest logging goes through note()");
  assert.ok(!/await\s+new Promise|await worker/.test(wiring), "never awaited on the request path");
  const worker = readFileSync(join(import.meta.dirname, "..", "src", "backtestWorker.ts"), "utf8");
  assert.match(worker, /apiKey: "",\s*apiSecret: ""/, "public market data only");
  assert.match(worker, /keepDbs: false/, "the artifact database is removed");
  assert.ok(!/alert|telegram/i.test(worker.replace(/\/\*[\s\S]*?\*\//g, "")), "a backtest never alerts");
});

test("24.1 review: the log mapping matches the engine's real halt and partial-cycle text", () => {
  const raw = browserLogic() as unknown as {
    describeEvent: (e: { kind: string; message: string }, symbol?: string) => { text: string; tone: string };
  };
  const d = (kind: string, message: string, symbol = "BTCUSDT") =>
    JSON.parse(JSON.stringify(raw.describeEvent({ kind, message }, symbol))) as {
      text: string;
      tone: string;
    };
  // index.ts formats the stale-data halt with one decimal.
  assert.match(
    d("halt", "market data stale for 12.5s (> 30s) — never trade blind").text,
    /no market data for 12\.5s/,
  );
  // engine.ts can close part of a cycle.
  const partial = d("cycle", "cycle partially closed at L4: PnL 0.1200 (fees 0.0100)");
  assert.match(partial.text, /Grid 4 partly completed a buy and sell: \+\$0\.1200 after \$0\.0100/);
  assert.equal(partial.tone, "ok");
});

test("24.3a: Re-range sits in the Engine card, is gated by the lifecycle, and goes through the server's plan confirmation", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  const engine = bot.slice(bot.indexOf('class="card controls overview-controls"'));
  assert.match(engine.slice(0, engine.indexOf("</section>")), /<button id="rerange"[^>]*type="button"/);
  assert.match(jsCode, /control\("rotate", \{ kind: "rerange" \}\)/);
  assert.match(jsCode, /Re-range not started: \$\{result\.message\}/, "a pre-confirmation refusal is shown");
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const preview = index.slice(
    index.indexOf("previewRerange: (bounds) => {"),
    index.indexOf("requestRotation: (req): RotationRequestResult"),
  );
  assert.match(preview, /transitions\.phase !== "running"/);
  assert.match(preview, /rotationInventoryRefusal\(cost, cap\)/, "the same cap check the request runs");
  assert.match(preview, /prepareManualRotation\(\s*\{ kind: "rerange"/, "the same plan the request builds");
  assert.match(
    preview,
    /chosenRangeErrors\(raw, bounds, \(lastBid \+ lastAsk\) \/ 2\)/,
    "24.3b: a chosen range is validated at preview",
  );
  const request = index.slice(index.indexOf("requestRotation: (req): RotationRequestResult"));
  assert.match(
    request.slice(0, 1500),
    /chosenRangeErrors\(/,
    "24.3b: and again when the confirmed request executes",
  );
  // A scan plan is bound to its scan; a chosen range to its bounds.
  assert.match(preview, /`\$\{plan\.lowerBound\}\|\$\{plan\.upperBound\}\|\$\{plan\.scanTs\}`/);
  assert.match(preview, /`\$\{plan\.lowerBound\}\|\$\{plan\.upperBound\}\|chosen`/);
  assert.match(preview, /is not sold/, "the summary says held coin is kept");
});

test("review: prices keep their precision below $1, in the Orders tab and the grid gap", () => {
  const raw = browserLogic() as unknown as {
    priceText: (v: unknown) => string;
    orderView: (o: Record<string, unknown>, mid: number, now: number) => Record<string, unknown>;
  };
  const view = (price: string) =>
    (
      JSON.parse(
        JSON.stringify(
          raw.orderView(
            { side: "BUY", level: 1, price, origQty: "100", executedQty: "0", createdAt: 0 },
            0.125,
            0,
          ),
        ),
      ) as Record<string, unknown>
    )["price"];
  assert.notEqual(view("0.12340"), view("0.12410"), "neighbouring levels on a sub-dollar pair stay distinct");
  assert.equal(view("0.12340"), "0.12340", "the exchange's tick precision is kept");
  assert.equal(raw.priceText(683.37), "683.37");
  assert.equal(raw.priceText(0.0007), "0.0007", "a small gap is not shown as 0.00");
  assert.equal(raw.priceText(1.23456789), "1.23457");
  assert.equal(raw.priceText("x"), "\u2014");
  assert.match(jsCode, /kv\(list, "Gap between grids", priceText\(p\.step\)\)/);
});

test("24.3b: Apply this range now sends the typed range through the plan confirmation, gated like the lifecycle actions", () => {
  const settingsPage = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));
  assert.match(
    settingsPage,
    /<button id="apply-range"[^>]*type="button"[^>]*disabled/,
    "starts disabled until the typed range differs",
  );
  assert.match(jsCode, /control\("rotate", \{ kind: "rerange", lowerBound, upperBound \}\)/);
  assert.match(
    jsCode,
    /button\.disabled = !lastSettled \|\| !differs/,
    "no range change during a transition or with nothing to change",
  );
  assert.match(
    jsCode,
    /moves only the range\. Grids, amount per order and budget still need Save and Restart/,
  );
  // A confirmed re-range releases the typed boxes so they reload from the new running config.
  assert.match(jsCode, /action === "rotate"\) \{[\s\S]{0,200}?configFullTouched\.clear\(\)/);
});

test("24.3c: Save and restart is the primary settings action; Restart itself lives in the Engine card", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  const settingsPage = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));
  const settings = settingsPage.slice(settingsPage.indexOf('class="card controls config-settings-card"'));
  const engine = bot.slice(bot.indexOf('class="card controls overview-controls"'));
  assert.match(
    settings,
    /<button id="apply-settings" class="button button-primary"[^>]*>\s*Save and restart\s*</,
  );
  assert.match(settings, /id="config-full-submit"[^>]*>\s*Save only\s*</);
  assert.ok(
    !settings.includes('id="restart"'),
    "Restart is not beside the form it could be mistaken to apply",
  );
  assert.match(engine.slice(0, engine.indexOf("</section>")), /<button id="restart"/);
  const handler = jsCode.slice(
    jsCode.indexOf('$("apply-settings").addEventListener'),
    jsCode.indexOf('$("screen").addEventListener'),
  );
  assert.match(
    handler,
    /configPayload\(\$\("config-full-form"\), configFullBaseline\)/,
    "only changed boxes are sent",
  );
  assert.match(handler, /control\("apply", payload\)/);
});

test("24.3d: stopping offers keep-orders or cancel-and-halt; the cancel choice is the ungated kill switch", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  const choice = bot.slice(bot.indexOf('<fieldset class="stop-choice">'), bot.indexOf("</fieldset>"));
  assert.match(choice, /id="stop"[^>]*>\s*Stop, leave orders resting\s*</);
  assert.match(choice, /id="stop-cancel"[^>]*>\s*Cancel all orders and halt\s*</);
  assert.match(
    choice,
    /Selling held coin at stop is not offered yet/,
    "the missing third choice is stated, not implied",
  );
  assert.match(
    jsCode,
    /\$\("stop-cancel"\)\.addEventListener\("click", \(\) => \{\s*void control\("kill"\);/,
  );
  const gate = jsCode.slice(jsCode.indexOf("function gateControls"));
  assert.ok(
    !/"stop-cancel"/.test(gate.slice(0, gate.indexOf("\n}"))),
    "a way to cancel everything is never disabled",
  );
  const globalArea = html.slice(0, html.indexOf('id="overview-panel"'));
  assert.ok(globalArea.includes('id="kill"'), "the masthead Halt stays");
});

test("review: a re-range plan states a halted resume and pending saved settings; the page note names them", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const preview = index.slice(
    index.indexOf("previewRerange: (bounds) => {"),
    index.indexOf("requestRotation: (req): RotationRequestResult"),
  );
  assert.match(
    preview,
    /if \(engine\.halted\) lines\.push\("the bot is HALTED now, and this re-range restarts it trading"\)/,
  );
  assert.match(preview, /pendingSavedChanges\(config, saved, \["lowerBound", "upperBound"\]\)/);
  // Review 2026-09-22: from the file the restart loads, not the heartbeat snapshot.
  assert.match(preview, /config: buildConfig\(raw\)/);
  assert.doesNotMatch(preview, /stagedConfigSnapshot/);
  assert.match(
    preview,
    /rerangeRestartConsequences\(\{\s*\.\.\.raw,\s*lowerBound: plan\.lowerBound,\s*upperBound: plan\.upperBound,\s*\}\)/,
    "judged with the bounds the restart will load",
  );
  assert.match(preview, /also takes effect, because it is saved but not running yet/);
  assert.match(preview, /\.\.\.consequences,/, "the lines reach the summary");
  assert.match(
    preview,
    /\+ `\|\$\{consequences\.join\("\|"\)\}`/,
    "and bind the token, so a save or halt before confirm invalidates it",
  );
  assert.match(jsCode, /Saved changes that are not running yet also take effect when this range is applied/);
  assert.match(jsCode, /pendingOtherSaved = \(\s*Array\.isArray\(payload\.staged\?\.differentKeys\)/);
});

// ---- batch review 2026-09-22 --------------------------------------------------

test("review: a scan's re-range range gets the typed range's checks, at preview and at execution", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const preview = index.slice(
    index.indexOf("previewRerange: (bounds) => {"),
    index.indexOf("requestRotation: (req): RotationRequestResult"),
  );
  assert.match(
    preview,
    /if \(bounds === undefined\) \{[\s\S]*?chosenRangeErrors\(raw, plan, \(lastBid \+ lastAsk\) \/ 2\)/,
  );
  assert.match(preview, /the latest scan's range would not start now: /);
  assert.match(
    preview,
    /catch \{\s*return \{\s*ok: false,\s*reason: "the saved config could not be read/,
    "an unreadable file refuses, never throws",
  );
  const request = index.slice(index.indexOf("requestRotation: (req): RotationRequestResult"));
  const body = request.slice(0, request.indexOf("handoff: () =>"));
  assert.match(
    body,
    /req\.kind === "rerange" && req\.lowerBound === undefined[\s\S]*?chosenRangeErrors\(readRawConfig\(\), prepared\.plan/,
  );
  assert.match(body, /reason: "the latest scan's range would not start now"/);
});

test("review: an Apply this range now refusal survives the poll while the same range is typed", () => {
  const gate = jsCode.slice(jsCode.indexOf("function applyRangeGate()"), jsCode.indexOf("let lastSettled"));
  assert.match(gate, /refusal\.lower === lower &&\s*refusal\.upper === upper/);
  assert.match(
    gate,
    /Date\.now\(\) - refusal\.atMs < APPLY_RANGE_REFUSAL_MS/,
    "a passing reason does not stick forever",
  );
  assert.match(gate, /refusal\.runningLower === runningRange\.lower/);
  assert.match(
    gate,
    /notice\(note, `Range not applied: \$\{refusal\.message\}`\);\s*note\.className = "control-note grid-preview-problem";\s*return;/,
  );
  assert.match(
    gate,
    /applyRangeRefusal = null;\s*note\.className = "control-note";/,
    "a different range clears it",
  );
  assert.match(jsCode, /applyRangeRefusal =\s*result && !result\.ok && runningRange !== null/);
});

test("review: a Stage B re-range gets the manual re-range's range checks before stopping anything", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const stageB = index.slice(index.indexOf("autopilot = new AutopilotScheduler({"));
  const cb = stageB.slice(
    stageB.indexOf("requestRotation: (req) => {"),
    stageB.indexOf("const plan: RotationPlan"),
  );
  assert.match(cb, /if \(req\.kind === "rerange"\)/);
  assert.match(cb, /chosenRangeErrors\(readRawConfig\(\), req, \(lastBid \+ lastAsk\) \/ 2\)/);
  assert.match(
    cb,
    /if \(errors\.length > 0\) return errors\.join\("; "\);/,
    "refused before the transition is requested",
  );
});

test("24.3a: the re-range plan warns that the flatten cancels every order on the symbol, not only the bot's", () => {
  // runFlatten cancels by symbol on the exchange (one API key, one bot); the
  // count above it is only this ledger's orders.
  const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  const plan = index.slice(
    index.indexOf("previewRerange: (bounds) =>"),
    index.indexOf("requestRotation: (req): RotationRequestResult"),
  );
  assert.match(
    plan,
    /cancels EVERY other open \$\{config\.symbol\} order on this account, including any this bot did not place/,
  );
});

test("24.2 review: a backtest running before a reload is picked up again, and polling stops at sign-out", () => {
  const fn = (name: string): string => {
    const start = jsCode.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    return jsCode.slice(start, jsCode.indexOf("\n}\n", start));
  };
  assert.match(fn("toPanel"), /void pollBacktest\(\);/, "the panel asks once for the job's state");
  assert.match(
    fn("renderBacktest"),
    /if \(view\.running\) startBacktestPolling\(\);\s*else stopBacktestPolling\(\);/,
  );
  assert.match(fn("toGate"), /stopBacktestPolling\(\);/);
  assert.match(fn("pollBacktest"), /res\.status === 401\) stopBacktestPolling\(\)/);
});

test("Amendment 2026-09-27: Bot page tidy: tabs hold the history, notes sit behind an info toggle", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  assert.match(
    jsCode,
    /const ACTIVITY_TABS = \["orders", "cycles", "fills", "days", "performance", "log"\];/,
  );
  for (const tab of ["orders", "cycles", "fills", "days", "performance", "log"]) {
    assert.match(bot, new RegExp(`id="tab-${tab}"[^>]*aria-controls="panel-${tab}"`));
    assert.match(bot, new RegExp(`id="panel-${tab}"[^>]*role="tabpanel"`));
  }
  assert.ok(!bot.includes("card-eyebrow"), "no caption line above Bot page card titles");
  assert.ok(!bot.includes("how-it-works"), "no numbered how-to");
  // The notes an operator must be able to read are one tap away, closed.
  const infos = bot.match(/<details class="info">[\s\S]*?<\/details>/g) ?? [];
  assert.ok(infos.length >= 2, "Re-range and Stop each carry one");
  for (const info of infos)
    assert.match(info, /<summary aria-label="[^"]+">\s*ⓘ\s*<\/summary>/, "each toggle is labelled");
  assert.ok(infos.some((i) => /Re-range\s+cancels\s+the\s+resting\s+orders/.test(i)));
  assert.match(
    html,
    /<details class="info">\s*<summary[^>]*>\s*ⓘ\s*<\/summary>\s*<p id="geometry-restart-summary"><\/p>/,
  );
  // The desktop grid (Amendment 2026-09-27c): market across the top, the
  // grid over the engine on the left, the activity tabs beside them.
  assert.match(
    css,
    /"market[^"]*"\s*"ladder ladder ladder ladder ladder streams[^"]*"\s*"controls controls controls controls controls streams[^"]*"/,
  );
  // The geometry refusal is shown only while a geometry box differs.
  const gate = jsCode.slice(jsCode.indexOf("function applyGeometryRefusal"));
  const suggest = jsCode.slice(jsCode.indexOf('$("suggest-range").addEventListener'));
  assert.match(
    suggest.slice(0, suggest.indexOf("\n});")),
    /applyGeometryRefusal\(\);/,
    "a filled range is an edit too",
  );
  assert.match(
    gate.slice(0, gate.indexOf("\n}")),
    /\["lowerBound", "upperBound", "numGrids"\]\.some\([\s\S]*?notice\(\$\("geometry-refusal"\), editing \? geometryRefusal : null\)/,
  );
});

// ---- Amendment 2026-09-27b: light theme ----------------------------------------

function lightToken(name: string): string {
  const block = css.slice(css.indexOf(':root[data-theme="light"] {'));
  const body = block.slice(0, block.indexOf("}"));
  const match = body.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"));
  assert.ok(match, `the light theme defines --${name}`);
  return match[1]!;
}

test("Amendment 2026-09-27b: the light palette meets the same contrast and hue rules as the dark one", () => {
  const text = [
    ["text", "void"],
    ["text", "slab"],
    ["text", "slab-hi"],
    ["text", "slab-hover"],
    ["text-dim", "void"],
    ["text-dim", "slab"],
    ["text-dim", "slab-hi"],
    ["text-faint", "void"],
    ["text-faint", "slab"],
    ["text-faint", "slab-hi"],
    ["buy", "slab"],
    ["sell", "slab"],
    ["alarm", "void"],
    ["alarm", "slab"],
    ["alarm", "slab-hi"],
    ["ok", "void"],
    ["ok", "slab"],
    ["gain", "void"],
    ["gain", "slab"],
    ["gain", "slab-hi"],
    ["loss", "void"],
    ["loss", "slab"],
    ["loss", "slab-hi"],
    ["warn", "void"],
    ["warn", "slab"],
    ["warn", "slab-hi"],
    ["live", "void"],
    ["on-primary", "primary"],
    ["on-primary", "primary-hover"],
    ["on-warn", "warn"],
    ["on-alarm", "alarm"],
    ["on-text", "text"],
    ["on-live", "live"],
  ] as const;
  for (const [fg, bg] of text) {
    const ratio = contrast(lightToken(fg), lightToken(bg));
    assert.ok(ratio >= 4.5, `light: --${fg} on --${bg} is only ${ratio.toFixed(2)}:1`);
  }
  for (const [fg, bg] of [
    ["line", "void"],
    ["line", "slab"],
    ["line", "slab-hi"],
    ["line-soft", "void"],
    ["line-soft", "slab"],
  ] as const) {
    const ratio = contrast(lightToken(fg), lightToken(bg));
    assert.ok(ratio >= 3, `light: --${fg} on --${bg} is only ${ratio.toFixed(2)}:1`);
  }
  const roles = ["gain", "loss", "ok", "warn", "buy", "sell"] as const;
  for (let i = 0; i < roles.length; i += 1) {
    for (let j = i + 1; j < roles.length; j += 1) {
      const raw = Math.abs(hueDegrees(lightToken(roles[i]!)) - hueDegrees(lightToken(roles[j]!)));
      assert.ok(Math.min(raw, 360 - raw) >= 30, `light: --${roles[i]} and --${roles[j]} share a hue`);
    }
  }
  for (const role of ["warn", "sell"] as const) {
    const raw = Math.abs(hueDegrees(lightToken("alarm")) - hueDegrees(lightToken(role)));
    assert.ok(Math.min(raw, 360 - raw) >= 30, `light: --alarm and --${role} must not share a hue`);
  }
  // Every colour token the dark theme defines, the light theme redefines.
  const dark = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  for (const [, name] of dark.matchAll(/--([a-z-]+):\s*(?:#|rgba)/g)) {
    assert.match(
      css.slice(css.indexOf(':root[data-theme="light"] {')),
      new RegExp(`--${name}:`),
      `light --${name}`,
    );
  }
});

test("Amendment 2026-09-27b: text on a filled chip uses its own token in both themes", () => {
  for (const [fg, bg] of [
    ["on-primary", "primary"],
    ["on-warn", "warn"],
    ["on-alarm", "alarm"],
    ["on-text", "text"],
    ["on-live", "live"],
  ] as const) {
    const ratio = contrast(token(fg), token(bg));
    assert.ok(ratio >= 4.5, `dark: --${fg} on --${bg} is only ${ratio.toFixed(2)}:1`);
  }
  assert.doesNotMatch(
    css,
    /color: var\(--void\)/,
    "no text is drawn in the page colour, which the light theme makes light",
  );
  assert.doesNotMatch(
    css.slice(css.indexOf("* {")),
    /rgba\(8, 10, 14/,
    "the scrim is a token, not a dark-only literal",
  );
});

test("Amendment 2026-09-27b: the theme is applied before paint, follows the system, and is only a local convenience", () => {
  const theme = code(read("theme.js"));
  const head = html.slice(0, html.indexOf("</head>"));
  assert.ok(head.indexOf('<script src="/theme.js"></script>') >= 0, "theme.js is a file, in the head");
  assert.ok(head.indexOf("/theme.js") < head.indexOf("/app.css"), "it runs before the stylesheet applies");
  assert.match(head, /<meta name="color-scheme" content="dark light" \/>/);
  assert.match(theme, /matchMedia\("\(prefers-color-scheme: light\)"\)/);
  assert.match(theme, /if \(choice === "system"\) apply\(choice\)/, "system follows live changes");
  // Storage may be missing (private window, blocked); both accesses are guarded.
  assert.equal((theme.match(/localStorage/g) ?? []).length, 2);
  assert.equal((theme.match(/try \{/g) ?? []).length, 2);
  assert.match(html, /<select id="theme"[\s\S]*?value="system"[\s\S]*?value="light"[\s\S]*?value="dark"/);
  assert.match(jsCode, /pick\.addEventListener\("change", \(\) => theme\.set\(pick\.value\)\)/);
});

// ---- Amendment 2026-09-27c: the Market card and Bot setup ----------------------

test("Amendment 2026-09-27c: market readings are the gate's own numbers against its limits, in words", () => {
  const raw = browserLogic() as unknown as {
    marketConditions: (s: unknown) => { label: string; value: string; limit: string; tone: string }[];
  };
  const read = (status: unknown) =>
    JSON.parse(JSON.stringify(raw.marketConditions(status))) as {
      label: string;
      value: string;
      limit: string;
      tone: string;
    }[];
  const metrics = {
    volRatio: 1.1,
    volRatioMax: 3,
    trendPctPerHour: 0.04,
    trendMaxPctPerHour: 0.8,
    spreadRatio: 3.4,
    spreadMaxRatio: 3,
    spikeCooldownMin: 7.2,
    warmup: null,
  };
  const items = read({
    gate: { metrics },
    bid: 84900,
    ask: 84910,
    lowerBound: 81927,
    upperBound: 86163,
    autopilot: "next scan 19:33Z \u00b7 last: stay on BTCUSDT",
  });
  const by = Object.fromEntries(items.map((i) => [i.label, i]));
  assert.deepEqual(by["Choppiness"], {
    label: "Choppiness",
    value: "1.1\u00d7 its usual",
    limit: "buying pauses above 3\u00d7",
    tone: "ok",
  });
  assert.equal(by["Trend"]!.value, "flat, +0.04% an hour");
  assert.equal(by["Spread"]!.tone, "alarm", "over the limit reads as the red it caused");
  assert.equal(by["Big candle"]!.value, "cooling down, 8 min left");
  assert.equal(by["Price in range"]!.value, "70% of the way up");
  assert.equal(by["Auto-recenter"]!.value, "next scan 19:33Z");
  assert.equal(by["Auto-recenter"]!.limit, "stay on BTCUSDT");
  const above = read({
    gate: { metrics },
    bid: 87000,
    ask: 87010,
    lowerBound: 81927,
    upperBound: 86163,
    autopilot: null,
  });
  const outside = above.find((i) => i.label === "Price in range")!;
  assert.match(outside.value, /^above the range by /);
  assert.equal(outside.tone, "alarm");
  assert.equal(above.find((i) => i.label === "Auto-recenter")!.value, "off");
  const warming = read({
    gate: { metrics: { ...metrics, volRatio: null, trendPctPerHour: null, warmup: { have: 12, need: 361 } } },
  });
  assert.equal(warming[0]!.value, "warming up, 12 of 361 minutes seen");
  assert.ok(!warming.some((i) => i.label === "Choppiness"), "no reading is invented while warming up");
});

test("Amendment 2026-09-27c: the market chart keeps the whole grid in view and colours each line by what rests there", () => {
  const raw = browserLogic() as unknown as {
    marketChartGeometry: (...a: unknown[]) => Record<string, any> | null;
  };
  const geo = JSON.parse(
    JSON.stringify(
      raw.marketChartGeometry(
        [
          [0, 100],
          [60_000, 101],
          [120_000, 102],
        ],
        [
          { price: "95", side: "BUY" },
          { price: "100", side: null },
          { price: "110", side: "SELL" },
        ],
        95,
        110,
        102,
        640,
        220,
        14,
      ),
    ),
  );
  assert.equal(geo.lo, 95, "the grid bottom is in view though no close reached it");
  assert.equal(geo.hi, 110);
  assert.deepEqual(
    geo.levels.map((l: { side: string | null }) => l.side),
    ["BUY", null, "SELL"],
  );
  assert.ok(Number(geo.levels[0].y) > Number(geo.levels[2].y), "buys draw below sells");
  assert.equal(geo.toMs, 180_000, "the chart ends where the last candle closed");
  assert.equal(raw.marketChartGeometry([], [], 95, 110, 102, 640, 220), null, "no history, no chart");
  // Wiring: the chart reads the in-memory ring, throttled; prices are tags placed by CSSOM.
  assert.match(jsCode, /await api\("\/api\/market"\)/);
  assert.match(jsCode, /Date\.now\(\) - marketFetchedAt >= MARKET_REFRESH_MS/);
  assert.match(jsCode, /tag\.style\.top = /);
});

test("Amendment 2026-09-27c: Bot setup says each setting in words, and the fee fraction as a percent", () => {
  const raw = browserLogic() as unknown as {
    setupRows: (k: unknown) => { key: string; label: string; value: string }[];
  };
  const rows = JSON.parse(
    JSON.stringify(
      raw.setupRows([
        { key: "useTestnet", running: true, staged: true },
        { key: "shadowMode", running: false, staged: false },
        { key: "feePctPerSide", running: 0.00075, staged: 0.00075 },
        { key: "maxRotationsPer30d", running: 0, staged: 0 },
        { key: "autopilotEnabled", running: false, staged: true },
        { key: "someInternalKnob", running: 7 },
      ]),
    ),
  ) as { key: string; label: string; value: string }[];
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(by["useTestnet"]!.value, "Binance testnet (practice money)");
  assert.equal(by["shadowMode"]!.value, "off: places real orders");
  assert.equal(by["feePctPerSide"]!.value, "0.075%", "a FRACTION, shown times 100");
  assert.equal(by["maxRotationsPer30d"]!.value, "never");
  assert.equal(by["autopilotEnabled"]!.value, "off (saved as on, applies at the next restart)");
  assert.ok(!("someInternalKnob" in by), "only operator-facing settings; the rest stay in All settings");
  const settingsPage = html.slice(html.indexOf('id="config-panel"'), html.indexOf('id="logs-panel"'));
  assert.match(
    settingsPage,
    /<details class="all-settings">[\s\S]*?id="refused-config"[\s\S]*?id="readonly-config"[\s\S]*?<\/details>/,
  );
  assert.match(settingsPage, /<h1 id="config-title" class="section-title">Settings<\/h1>/);
  assert.ok(!settingsPage.includes("card-eyebrow"), "no caption lines in Settings");
});

test("Amendment 2026-09-27c: a Restart held back by unsaved Settings says why, on the Bot page", () => {
  const bot = html.slice(html.indexOf('id="overview-panel"'), html.indexOf('id="config-panel"'));
  const engine = bot.slice(bot.indexOf('class="card controls overview-controls"'));
  assert.match(engine.slice(0, engine.indexOf("</section>")), /id="engine-restart-note"[^>]*hidden/);
  const gate = jsCode.slice(jsCode.indexOf("function applyRestartGate"));
  assert.match(gate.slice(0, gate.indexOf("\n}")), /notice\(\s*\$\("engine-restart-note"\),\s*unsaved \?/);
});

test("2026-09-29: coin amounts carry their money value; $ only for a dollar-stablecoin quote", () => {
  const raw = browserLogic() as unknown as {
    amountText: (q: unknown, p: unknown, s: unknown) => string;
    moneyText: (q: unknown, s: unknown) => string;
    pairAssets: (s: unknown) => { base: string | null; quote: string | null; usd: boolean };
    setupRows: (k: unknown) => { key: string; label: string; value: string }[];
  };
  assert.equal(raw.amountText("0.00014000", "85103.86", "BTCUSDT"), "0.00014 BTC ($11.91)");
  assert.equal(raw.amountText("0.00014", null, "BTCUSDT"), "0.00014 BTC", "no price, no value invented");
  assert.equal(raw.amountText("—", "1", "BTCUSDT"), "—");
  assert.equal(raw.moneyText(11.8364, "BTCUSDT"), "$11.84");
  assert.equal(raw.moneyText(0.25, "DOGEUSDC"), "$0.2500", "small sums keep their cents' worth");
  assert.deepEqual(
    { ...raw.pairAssets("ETHFDUSD") },
    { base: "ETH", quote: "FDUSD", usd: true },
    "FDUSD, not USD",
  );
  assert.equal(raw.moneyText(2, "ETHBTC"), "2 BTC", "a non-dollar quote shows its code, never $");
  assert.equal(raw.amountText("0.5", "0.036", "ETHBTC"), "0.5 ETH (0.018 BTC)");
  assert.equal(
    raw.moneyText(0.0000312, "ETHBTC"),
    "0.0000312 BTC",
    "a small coin profit is not rounded to zero",
  );
  assert.equal(raw.moneyText(0.000123456, "ETHBTC"), "0.0001235 BTC");
  assert.deepEqual({ ...raw.pairAssets("BTCFDUSD") }, { base: "BTC", quote: "FDUSD", usd: true });
  const setup = JSON.parse(
    JSON.stringify(raw.setupRows([{ key: "symbol", running: "BTCUSDT", staged: "BTCUSDT" }])),
  );
  assert.deepEqual(
    setup.map((r: { label: string }) => r.label),
    ["Pair", "Money is kept in"],
  );
  assert.match(setup[1].value, /USDT, which tracks the US dollar: every \$ on this page is USDT/);
  assert.match(html, /<span class="field-label">Amount per order \(\$\)<\/span>/);
  // Wiring: ladder, orders and fills all show the pair's amount with its value.
  assert.match(jsCode, /amountText\(level\.qty, level\.price, status\.symbol\)/);
  assert.match(jsCode, /amountText\(v\.size, v\.price, status\?\.symbol\)/);
  assert.match(jsCode, /amountText\(fill\.qty, fill\.avgPrice, status\.symbol\)/);
  // The cycle's result reads in the same money as the costs beside it.
  assert.match(jsCode, /\$\{moneyText\(Math\.abs\(net\), sym\)\}/);
  assert.match(jsCode, /after \$\{moneyText\(c\.feeQuote, sym\)\} fees/);
  assert.doesNotMatch(jsCode, /Math\.abs\(net\)\.toFixed\(4\)/, "no bare, unnamed money in a cycle row");
  // The live-price chip has a gutter of its own, so it covers no rung's amount.
  // Review 2026-10-16: the bars keep a floor so the gutter is not paid for by
  // collapsing them at phone width, and the amount gives way first (it has
  // overflow/ellipsis of its own, and the Orders tab repeats it).
  assert.match(
    css,
    /grid-template-columns: minmax\(3\.75rem, 5rem\) minmax\(1\.5rem, 1fr\) minmax\(1\.5rem, 1fr\) minmax\(0, 9rem\) 5\.5rem;/,
  );
  // The chip can never outgrow that gutter, whatever it is asked to say.
  const chip = css.slice(css.indexOf(".marker-price {"));
  const chipRule = chip.slice(0, chip.indexOf("}"));
  assert.match(chipRule, /max-width: 5\.5rem;/);
  assert.match(chipRule, /text-overflow: ellipsis;/);
  // ...which is why it says the price and nothing else: "out of range" was
  // three times the gutter wide. The state is said by the chip's alarm colour
  // and by the Market card's own row.
  assert.doesNotMatch(jsCode, /\$\{plain\(mid\)\} out of range/);
  assert.match(jsCode, /price\.title = outside \?/);
  assert.match(css, /\.marker-out \.marker-price \{/);
});
