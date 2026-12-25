# Sisyphus — session rules

- BUILD_SPEC.md is the authoritative spec. Implement it phase by phase
  (Section 10 build order). Never skip ahead without asking me.
- The strategy in Section 2 is LOCKED. Never add martingale/double-down logic.
  One exception, approved 2026-12-25 for the trend trader's bots only: a "dip buyer"
  with equal-sized buys, a fixed maximum, only in an uptrend and with a stop-loss
  (BUILD_SPEC.md Amendment 2026-12-25c). A buy is never bigger than the one before it.
- useTestnet stays true. Never switch to live without me saying so.
- Never read, print, or commit .env contents.
- Only these runtime dependencies: better-sqlite3, ink, react, ws.

## Self-review — standing, never wait to be asked

A green suite has hidden inventory-destroying bugs on this repo more than once.
Passing tests are not evidence. Before reporting anything as done:

1. Run the gates yourself and read the exit status: `npm test`, `npx tsc
--noEmit`, `npx eslint .`. Do not report a subagent's claim about them.
2. Read the whole diff, not the summary of it.
3. Adversarially review the change AND its seams yourself. Per-change reviews
   miss seam bugs; the worst defect found so far lived between two separately
   reviewed phases. Concretely, for each change ask: what would have to be true
   for this to be wrong, which of those did I actually check, and what does this
   code do on the paths nothing exercised (restart, reconnect, duplicate report,
   partial fill, halt, testnet-vs-live)?
4. Say what that review found, including when it found nothing, and say what you
   did NOT verify (never run in a browser, never run against the live exchange,
   etc.).
5. For anything touching money, credentials or order state, ASK the operator to
   run `/code-review` — Claude cannot invoke it, and it has caught defects that
   this file's own process did not. Ask ONCE PER BATCH, not per change: build a
   related set of changes back to back on testnet (with the gates, the diff read
   and the browser checks after each), then ask for one review covering the
   batch. Never promote anything to live without that review having run. Say in
   each report which unreviewed money-path changes are pending in the batch.
   If you are running as the `/code-review` itself, do not ask for another
   `/code-review`: your report is that review.

Do not spend Codex quota unless the operator asks for it (limit reached
2026-08-16). Implement and review directly instead.

Challenge your own result before presenting it: what would have to be true for
this to be wrong, and which of those did you actually check? Report residual
risk without being asked. Never write "done" on the strength of a passing suite.
