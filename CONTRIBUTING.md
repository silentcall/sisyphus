# Contributing to Sisyphus

Thanks for taking a look. A few things that will make a contribution easy to review and merge.

## Before you write code

- **Read [BUILD_SPEC.md](BUILD_SPEC.md) first.** It's the authoritative design document — strategy, safety rules, and build order all live there. Section 2 (the strategy) and Section 3 (risk halts) are **locked**: no martingale, no double-down, no reducing an existing safety check to make a feature easier to build.
- For anything larger than a small fix, open an issue first describing what you want to change and why. Saves everyone a rewritten PR.
- Check [CODEBASE_REVIEW.md](CODEBASE_REVIEW.md) for known open issues — several are already scoped and would make good first contributions.

## Making a change

1. Fork, branch off `main`.
2. Write the failing test first if you're fixing a bug — the project's own commit history does this consistently, and it's the fastest way to prove a fix actually fixes something (and keeps fixing it later).
3. Match existing code style: no comments explaining _what_ code does (only _why_, when it's non-obvious), small focused functions, everything that can be pure stays pure and gets unit-tested without a live exchange connection.
4. Run the full check before opening a PR:
   ```sh
   npm run typecheck
   npm test
   ```
5. Open the PR against `main`. CI runs the same two commands automatically.

## Scope boundaries

- No new runtime dependencies beyond `better-sqlite3`, `ink`, `react`, `ws` without discussion first — this is a deliberate constraint (see BUILD_SPEC.md).
- No live-trading changes, prediction/ML/LLM-driven decisions, or anything that weakens a Layer-2/Layer-3 halt. These aren't up for debate in a PR; they're project-level decisions.
- Bug fixes and test coverage for the open findings in CODEBASE_REVIEW.md are very welcome.

## Reporting a bug

Open an issue with: what you expected, what happened, and — if it's a trading-logic bug — the relevant rows from `gridbot.log` or the `orders`/`cycles` tables (strip any API keys first; there shouldn't be any in there, but check).

Never post real API keys, secrets, or `.env` contents anywhere, including in issues or PRs.
