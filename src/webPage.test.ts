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
  assert.ok(!/\sstyle="/i.test(htmlCode), "style attributes would be blocked too");
  assert.ok(!/\son[a-z]+=/i.test(htmlCode), "inline event handlers would be blocked");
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

test("the layout is responsive and respects reduced motion", () => {
  assert.match(css, /@media \(min-width/, "mobile-first with a wider-screen step");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:focus-visible/, "keyboard focus stays visible");
});
