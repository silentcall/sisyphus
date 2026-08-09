# PLAN — Advisories, and closing the web UI gap

Supersedes the control-panel design plan (built: `0368bb0`, `a15f33c`).
Nothing here changes Section 2, the replace-on-fill machine, or any rule that
decides an order.

## Part 1 — Advisories (knowledge, not judgement)

### Agreed shape

Facts with sources, shown next to the numbers. **The trading decision stays
with the human.** The advisory layer never mutates a score, never reorders or
filters candidates, never triggers or blocks anything.

### Why it exists

`src/scan.ts:192` already filters `status === "TRADING"`, so a symbol that has
ALREADY been halted or delisted is excluded from candidates. What nothing sees
is the **announcement**, which lands days before `status` flips to `BREAK`.

Verified 2026-08-09: Binance's CMS exposes `catalogId=161`, literally named
"Delisting", 421 articles, most recent "Notice of Removal of Spot Trading…".

**The highest-value use is the incumbent, not the candidates.** A delisting
notice for the pair you are trading right now matters more than a better
suggestion, and today nothing would tell you.

### Boundaries, by construction

- Every row is a fact with a source URL. The operator clicks through and judges.
- No advisory can change ranking, eligibility, sizing, or any rotation rule.
- Fetch failure yields zero advisories plus a "could not reach" note. Never an
  exception into the caller, never a halt, never a block.
- Persisted with timestamps so it is replayable and auditable, like every other
  input, and displayed with its age.

### Pieces

1. `src/advisories.ts` — pure: article JSON → `{asset, category, title, url,
   publishedAt}`, classified. Fixture-tested, no network.
2. A tolerant fetcher, isolated so its failure cannot reach the engine.
3. An `advisories` table (id, ts, category, title, url, assets).
4. Surfaced in `npm run scan` / `npm run advise` output first. Web later.

### Known fragility, accepted deliberately

`/bapi/composite/v1/public/cms/…` is **undocumented** and can change or vanish
without notice. Acceptable ONLY because this is advisory-only: it degrades to
silence, never to a wrong trade. If it were a veto in the trading path, an
undocumented endpoint would be an unacceptable dependency.

### Optional later: LLM extraction, never judgement

Article titles are prose, so mapping them to assets is fuzzy string work. The
only defensible AI role is **extraction** — turning a title into a list of
assets — never ranking or vetoing. BUILD_SPEC:502 ("no prediction/ML/LLM in any
decision loop") stays satisfied: there is no LLM in Part 1 at all, and nothing
here sits in a decision loop. Genuinely optional; the structured feed already
covers the high-value case deterministically.

### Spec amendment required

17.5 lists "no UI expansion" as a v2.1 non-goal. Record this the way 13.3's RR5
amendment was recorded, stating that advisories are read-only, sit outside
every decision loop, and cannot affect an order.

## Part 2 — What the web UI is missing

Thirteen operator-facing CLI commands exist. The web exposes five actions
(config, kill, stop, restart, rotate) and two reads (status, events).

### The technical constraint that shapes all of it

**The web server runs inside the trading process, on the same event loop.**
Anything expensive served on request competes with order handling. So the rule
is: **serve persisted snapshots, never compute on request.** A scan on click
would fetch `exchangeInfo`, 24h tickers and klines for every candidate, against
the same API weight budget the engine needs to place orders.

### Should be added — read-only, high value, low risk

| CLI | Why it belongs |
| --- | --- |
| `report` | The richest artifact we have: per-level attribution, capture ratio, fee reality, daily ledger, run rate. Pure read over existing tables. |
| `scan` (snapshot) | The candidates list, read from the persisted `scans` row with its age shown. Never scans on request. |
| `advise` | Sizing advice; already pure, no exchange calls. |
| advisories | Part 1, once it exists. |

### Should be added — write, but guarded

| CLI | Note |
| --- | --- |
| `backup` | Low risk, genuinely useful remotely. Rate-limited; writes to the backup volume only. |

### Should NOT be added, and why

- **`chaos-drill`** — deliberately SIGKILLs the bot in a loop. A web-triggered
  kill loop is an obvious foot-gun, and `855f253` exists precisely because the
  drill can reach into a position. Never expose this.
- **`lab`, `backtest`** — minutes of CPU and network on the event loop the
  engine runs on. Would need a job queue to be safe, which is real complexity
  for something run rarely and deliberately.
- **`flatten`** — already covered by the kill switch, which has the two-step
  server confirm. A second path to cancel-everything is more attack surface for
  no new capability.
- **`setup`** — the first-run chicken-and-egg problem, still unresolved (the UI
  is served by the process that will not start without a config). Deliberately
  deferred, not forgotten.

### Still undecided

**Balance.** `src/advisor.ts:6` records that `--balance` is manual input on
purpose because a signed `/api/v3/account` call is "authenticated surface this
build does not have and has not been approved to add" (20.2/20.6). Adding it
needs an explicit decision and a spec amendment. Open.

### The honest cost

Every endpoint added is more surface on a control plane that can move money,
and 21.3a treats that surface as the highest-risk part of the system. Read-only
endpoints over data already in the database are the cheap, safe half; that is
why everything above is sorted by whether it writes.

## Order of work

1. Part 1 phase 1: advisories in the CLI (`scan`/`advise`), incumbent warning
   first. See whether it earns its place before extending it.
2. Part 2 read-only endpoints: report, candidates, advise.
3. Backup action.
4. Balance, if approved.
5. First-run setup mode, as its own design.

## Constraints

- Section 2 LOCKED. No new strategy parameters, indicators, or dependencies —
  `fetch` is built in, so the four-package lock holds.
- 21.3a floor unchanged: no innerHTML, no inline script or style, no remote
  asset, server-side double-confirm on every destructive action.
- `useTestnet` stays true in the repo config.
