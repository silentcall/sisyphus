import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { safeStaticPath, SECURITY_HEADERS } from "./webServer.js";

const WEB_DIR = join(import.meta.dirname, "..", "web");
const read = (name: string): string => readFileSync(join(WEB_DIR, name), "utf8");

const html = read("index.html");
const js = read("app.js");
const css = read("app.css");
const design = read("DESIGN.md");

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
  const refs = [...htmlCode.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(refs.length >= 2, "the page should reference its stylesheet and script");
  for (const ref of refs) {
    assert.ok(
      !/^(https?:)?\/\//.test(ref),
      `${ref} is remote — the CSP is default-src 'self' and it would not load`,
    );
    assert.notEqual(safeStaticPath(WEB_DIR, ref), null, `${ref} is not servable by the static route`);
  }
  assert.ok(css.length > 0 && js.length > 0);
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

test("the config form sends only fields the operator filled in", () => {
  assert.match(jsCode, /if \(raw === ""\) continue/, "a blank box means leave it alone, not set it to zero");
  assert.match(html, /This is a patch, not a view of every current setting/);
  assert.match(html, /Blank fields stay unchanged/);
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
    ["live", "void"],
    ["void", "buy"],
    ["void", "buy-hover"],
    ["void", "sell"],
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

test("a lifecycle transition is shown, and gates the actions the server would refuse", () => {
  for (const phase of ["stopping", "halting", "rotating"]) {
    assert.match(jsCode, new RegExp(`status\\.phase === "${phase}"`), `${phase} is rendered`);
  }
  assert.match(jsCode, /function gateControls/);
  assert.match(jsCode, /\["restart", "stop", "config-submit"\]/, "the refusable actions are gated");
  assert.match(html, /id="config-submit"/);
  assert.match(html, /id="phase-note"[^>]*role="status"/);
  // The kill switch is a safety action the server never refuses; gating it
  // would remove the control exactly when something is already wrong.
  const gate = jsCode.slice(jsCode.indexOf("function gateControls"));
  assert.ok(!/"kill"/.test(gate.slice(0, gate.indexOf("\n}"))), "the kill switch is never disabled");
});

test("config fields are validated against config.ts's own rules, no stricter", () => {
  assert.match(jsCode, /numGrids: \{ positive: true, integer: true, min: 2, max: 200 \}/);
  assert.match(jsCode, /must be greater than zero/);
  assert.match(jsCode, /must be a whole number/);
  assert.match(jsCode, /lowerBound must be below upperBound/);
  // Only checked when BOTH are supplied: staging one half of a range against
  // the running value is legitimate and the server judges that pair.
  assert.match(jsCode, /payload\.lowerBound !== undefined && payload\.upperBound !== undefined/);
});
