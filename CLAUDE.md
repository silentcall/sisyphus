# Sisyphus — session rules

- BUILD_SPEC.md is the authoritative spec. Implement it phase by phase
  (Section 10 build order). Never skip ahead without asking me.
- The strategy in Section 2 is LOCKED. Never add martingale/double-down logic.
- useTestnet stays true. Never switch to live without me saying so.
- Never read, print, or commit .env contents.
- Only these runtime dependencies: better-sqlite3, ink, react, ws.

## Self-review — standing, never wait to be asked

A green suite has hidden inventory-destroying bugs on this repo more than once.
Passing tests are not evidence. Before reporting anything as done:

1. Run the gates yourself and read the exit status: `npm test`, `npx tsc
   --noEmit`, `npx eslint .`. Do not report a subagent's claim about them.
2. Read the whole diff, not the summary of it.
3. Run an independent adversarial pass over the change AND its seams —
   `codex exec "<brief>" -s read-only`. Per-change reviews miss seam bugs; the
   worst defect found so far lived between two separately-reviewed phases.
4. Say what the pass found, including when it found nothing, and say what you
   did NOT verify (never run in a browser, never run against the live exchange,
   etc.).

Challenge your own result before presenting it: what would have to be true for
this to be wrong, and which of those did you actually check? Report residual
risk without being asked. Never write "done" on the strength of a passing suite.
