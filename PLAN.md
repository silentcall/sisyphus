# PLAN v2 — pre-live hardening, then the control plane

Branch: `pre-live-hardening`. Revised after Codex's adversarial critique of v1
(2026-08-11), which returned a verdict of **not safe to build as written**.
Every change below is a correction v1 got wrong, not an elaboration.

## The invariant this whole plan serves

> Every base unit the bot acquires is represented exactly once — as sold
> quantity, resting SELL quantity, pending SELL obligation, or explicitly
> tracked dust awaiting manual resolution.

v1 lacked this. Without it the Phase 1 fixes move missing inventory into a
different edge case instead of removing it. Every Phase 1 acceptance test is
written against this invariant.

## Standing constraints

- Runtime dependencies stay at exactly four. `web/` has none and gains none.
- Section 2 LOCKED. No martingale, no double-down, no new indicators.
- `useTestnet` stays `true` in the repo config.
- Never read, print, log or commit `.env` or anything in `env/`.
- 21.3a floor: no `innerHTML`, no inline script/style, no remote asset,
  server-side double-confirm, no CORS header ever.
- **Serve persisted snapshots; never compute on request.** The web server shares
  an event loop and a database with the engine placing live orders.
- Each phase ends green: `npm test`, `npx tsc --noEmit`, `npx eslint .`, each run
  as its own command with its exit status read.

## Phase 0 — prepare

1. Branch `pre-live-hardening`, merged to `main` per reviewed batch.
2. Commit the verified security pass already in the tree (item 8).
3. Flatten the canary before any order-ID change. **Necessary but not
   sufficient** — v1 treated this as the whole migration story. It is not; see
   1.2.

## Phase 1 — the four audit blockers

Failing test written first for each, confirmed red, then green.

### 1.1 — Terminal SELL consequence must be durable (critical)

`engine.ts:396` uses `applyOrderStateWithPendingPair` only for `side === "BUY"`.
Terminal SELLs fall through to plain `applyOrderState`, and `reconcile.ts:210`
only examines locally _open_ rows, so the terminal SELL is never revisited.

**Correction from v1:** a SQLite transaction cannot include placing an order on
Binance. v1's "cycle record, and the replacement SELL or PENDING_PAIR" was
ambiguous and dangerous. The transaction contains **local facts and obligations
only**:

- apply terminal SELL state;
- insert the cycle idempotently for executed quantity;
- persist an explicit unsold-inventory obligation for any remainder;
- commit all three together.

Only after commit may the engine attempt REST placement, still using the
existing write-ahead `PENDING_NEW → REST → ack` sequence. The obligation clears
only once placement is durably linked.

**Dust is in scope.** `engine.ts:555-566` currently logs an unplaceable
remainder as "stranded, resolve manually" and records nothing — the same
accounting hole at smaller quantity. The economic remainder must stay
represented even when it floors to zero steps or fails min-notional.

**Idempotency must be database-enforced**, not check-then-insert.
`pending_pairs` has no uniqueness constraint on `originClientOrderId`, and cycle
idempotency is a `cycleExistsForSell()` check followed by a later insert. Replay
of the same execution report or reconciliation result must be safe.

Kill-window tests required at: before the transaction; after commit before REST;
after `PENDING_NEW` before REST; after exchange acceptance before local ack;
after linking before clearing the obligation.

### 1.2 — Ownership comes from the database, not the ID (critical) — REDESIGNED

v1 proposed embedding an instance ID and treating it as authority. **That is
wrong**, and both reviewers reached the same conclusion independently: it changes
the grammar while leaving the unsafe trust model intact. A copied owner value,
cloned volume, config mistake or collision makes grammar-match mean
authorization again.

The real defect is that **grammar recognition is treated as proof of
ownership**. `engine.ts:719` calls `store.recordPendingNew(...)` _before_
`gateway.placeLimitMaker(...)`, so every legitimately placed order has a
write-ahead local row before it ever reaches Binance.

Therefore:

- **Local row exists** → manage and reconcile it, old or new grammar alike.
- **No local row** → foreign/unexplained. **Hard-halt. Never adopt.**
- Adoption becomes an explicit, operator-invoked recovery/import operation, not
  routine startup behaviour.

This deletes `reconcile.test.ts:47` ("adopts exchange orders matching our scheme
that the DB never saw") — that test encodes the defect.

An owner tag may still be added for diagnostics (budget confirmed: 16 chars of
fixed fields + 8-char owner + 1 + 10-char nonce = 35, inside Binance's 36), but
it **must not authorize adoption**, and the nonce must be fixed at its real
length rather than left nominally at 20.

**Foreign orders affect risk, not just adoption.** A correctly-classified
foreign order on the same symbol still consumes balance and can fill. Startup
halts on it rather than merely incrementing `ignoredForeign`.

**Migration needs a real protocol**, not a tag: stop old engine → verify no
engine process remains → consistent DB backup after shutdown → restore that
exact DB → reconcile against symbol-scoped exchange orders → refuse on any
exchange order absent from the restored DB → only then allow placement.

### 1.3 — One shared sellable-quantity calculation (high, live-only)

`reconcile.ts:271` omits the `floorToStep` that `engine.ts:401/486/555` apply.
Live-only: testnet charges no commission.

**Correction from v1:** adding a floor at the cited line closes the symptom but
leaves two copies of a money-path calculation that have _already diverged once_.
Extract one shared pure operation covering cumulative executed base, accumulated
base commission, floor-to-step, dust recognition, and remainder representation.
Test that the normal path and reconciliation produce identical obligations from
identical order/trade data.

### 1.4 — Fee uncertainty must gate consequences, not just the report (high)

`reconcile.ts:293` is `report.ok = report.unresolved.length === 0`; `feeGaps` is
ignored.

**Correction from v1:** this is not merely a report-flag decision. The gate must
apply _before_ durable consequences are created, and it must also govern the
runtime path — `engine.ts` currently warns and continues when a TRADE report
lacks a valid trade ID, so the same hole exists at runtime, not only at startup.

Fatal — owned base quantity is unknown:

- missing trade records for an executed BUY;
- unknown or inconsistent base-asset commission;
- any missing fee data that would let a realized-loss brake read as definitively
  below threshold.

Non-fatal, but must be durably recorded as unvalued:

- base quantity known exactly, fee in a third asset, only quote valuation
  unavailable. PnL is explicitly incomplete and may not weaken a brake or
  contaminate banking figures.

## Phase 2 — the guards

### 2.1 — Refuse autopilot on live

11.14 defers Stage B on live micro. Nothing enforces it. Startup refuses
`autopilotEnabled: true` with `useTestnet: false`, naming 11.14.

### 2.2 — Token rotation invalidates sessions

Persist a domain-separated hash of the active token in `meta`. Specify
explicitly: first start with no stored hash stores it without implying rotation;
changed hash revokes all sessions and updates the hash **in one transaction**;
token removed revokes all; concurrent starts against one database serialize.
Never emit the hash in events or diagnostics.

### 2.3 — Foreign-order refusal on rotate ONLY — REVERSED FROM v1

v1 said add it to `flatten` and `rotate`. **That was wrong.** `flatten` is
deliberately the emergency brake: cancel-all for the symbol, independent of
SQLite, so it still works when the engine or database is unavailable. Requiring
ownership validation would weaken the kill switch during exactly the corruption,
lost-volume and migration incidents it exists for.

- `npm run flatten` keeps cancel-all semantics; it additionally **prints and
  alerts** that unknown orders were cancelled.
- `rotate` gets the refusal, because it is an orderly state transition that must
  not disrupt another owner.

## Phase 3 — lift-and-shift

### 3.1 — Volume backup and restore

Documented procedure plus script, exercised end to end. Acceptance test:
old host stopped after placing orders → consistent export → new host restore →
legitimate open orders retained and reconciled → an injected unknown same-symbol
order causes refusal → cloned identity with a live old instance causes refusal →
no duplicate paired SELL or new BUY appears.

Restore refuses when: an exchange order for the symbol has no matching restored
row; a restored open row cannot be resolved on the exchange; the old engine may
still be active; the snapshot predates known placement activity. It does **not**
refuse categorically on open orders — exact-state recovery legitimately resumes
management of protective SELLs, and cancelling them would be worse.

### 3.2 — Tailscale runbook — REWRITTEN FROM v1

v1 asked for Caddy/nginx, `limit_req`, fail2ban and public-firewall docs.
**That contradicts the spec.** `BUILD_SPEC.md:1307` (Amendment 2026-08-02,
Tailscale-only web control) explicitly retires that runbook "because its
public-exposure premise no longer exists."

Document and verify instead: Tailscale Serve config; Funnel disabled; tailnet
ACL/identity policy; host port bound to `127.0.0.1`; the real Serve → Docker NAT
→ Node peer-address behaviour; `X-Forwarded-For` trust; Secure/SameSite cookie
and CSP behaviour through the actual VPS path. Plus the IP-allow-list
consequence: a live Binance key is pinned to an egress address, so migration
requires updating it.

## Phase 4 — the control plane

### 4.1 — Navigation shell

Profile menu, hash routing, today's cards into an Overview panel unchanged. No
new endpoints. Keyboard reachable, focus-visible, `textContent` only.

### 4.2 — Config panel

Full read of running config, the seven `CONFIG_EDITABLE_KEYS` editable in place,
the four `CONFIG_REFUSED_KEYS` shown with reasons inline, persistent banner when
staged differs from running.

### 4.3 — Logs panel — REDESIGNED

v1 proposed seeking the end of `gridbot.log` per request. **That violates the
standing snapshot rule** — it is request-time filesystem work inside the live
trading process. Serve the already-persisted `events` table, or a bounded log
snapshot written asynchronously. Filtering and search happen in the browser over
that bounded snapshot. Follow mode polls the snapshot on the existing
single-flight timer.

### 4.4 — Credentials panel — BLOCKED PENDING APPROVAL

Verification only: never displays, accepts or writes a key. Shows env file,
testnet/live, last successful auth, and from `/sapi/v1/account/apiRestrictions`
whether withdrawals are disabled, trading is spot-only, and the key is
IP-restricted.

**v1 said a default-off flag was sufficient. It is not.** The signed account call
conflicts with 20.2/20.6, and the amendment must be **reviewed and approved
before implementation**, not written alongside it. The call must be made by a
background job that persists a timestamped result; the endpoint serves only that
snapshot. "Spot-only" may need several permission flags interpreted — the UI
distinguishes verified / failed / stale / unsupported and never turns absence
into "safe".

### 4.5 — Keyless paper mode — SPLIT OUT

Not a control-plane feature. It changes startup, credential loading, user-stream
wiring, gateway selection, mode identity and database selection — the boundary
that prevents real order placement. Its own reviewed batch with its own threat
model. Acceptance must prove at the type and runtime boundary that no signed
REST client, authenticated user stream, flatten, rotate or live gateway can be
constructed in keyless mode.

---

# Build batch: 1.4 + 1.2 — decided spec (2026-08-13, rev 2)

Interview-closed decisions, revised after Codex's adversarial critique found the
first draft **not safe to build as written**. Where this section and the Phase 1
prose above differ, **this section wins**.

**Order reversed from the first draft: 1.4 lands first, then 1.2.** Import
brings already-executed orders through `backfillTrades`, which only appends
`feeGaps` while `report.ok` ignores them (`reconcile.ts:363`). Building import
before the fee gate would let recovery create 1.1 consequences on incomplete
fee data — the exact hole 1.1 closed. Two commits for review, but **one
deployment unit**: 1.2 is not separately deployable, and import must not be
reachable until 1.4's gate exists.

## Decisions taken

1. **No owner tag, no ID grammar change.** Ownership is the local row. No canary
   flatten needed for this batch; no order straddles two grammars.
2. **The import command is built now**, so a freeze has an exit that is not
   `flatten`. It lands in the 1.2 commit, behind 1.4's gate.
3. **Unexplained order → quarantine, not cancel-all.** Reversed from the first
   draft after Codex showed the hard halt is weaponizable: `haltNow`
   (`engine.ts:242`) cancels symbol-wide, so anyone able to place one tiny
   same-symbol order makes this bot strip every protective SELL — and doing so
   does not remove their ability to keep placing orders. Quarantine instead:
   stop all new placement and engine mutation, cancel our own risk-adding BUYs,
   **leave known protective SELLs resting**. Symbol-wide flatten stays an
   explicit operator action. If the key is suspected compromised, the answer is
   key revocation, not cancelling our own exits.
4. **Fee uncertainty pauses BUYs and defers consequences.** It does not halt and
   does not quarantine — a fee-accounting gap is not evidence of a second actor.

## 1.4 — fee uncertainty gates consequences (commit 1 of 2)

**Fatal — owned base quantity unknown.** Missing trade records for an executed
BUY; unknown or inconsistent base-asset commission; any missing fee data that
would let a realized-loss brake read as definitively below threshold. At
startup, `report.ok = false`. `feeGaps` stops being decorative.

The gate runs **before** durable consequences are created. A fatal gap must
prevent the 1.1 consequence transaction, not be discovered after it commits.

**Non-fatal — quote valuation unavailable.** Base quantity known exactly, fee in
a third asset. Recorded durably as unvalued: excluded from realized-PnL totals
and from the loss brake's realized figure, shown separately, never silently
summed as zero.

**Fee gaps are structured records, not a flag.** Keyed by order and trade
identity, persisted, surviving restart. A gap that clears on restart is a gap
that hides.

**Deferred consequences.** On a fill whose fee data is uncertain, persist the
raw execution and the updated exchange state, but **defer the quantity and PnL
consequence** rather than recording a cycle with assumed-zero fees. Resolution
is an atomic "resolve gap + apply deferred consequence" transaction. Specify
REST backfill, retry with backoff, and the manual resolution path.

**Runtime path** — `engine.ts:372-376` warns and continues on a TRADE report
with no valid trade ID:

- Pause BUYs. Do not call `haltNow`; resting SELLs keep guarding inventory.
- **Pause reasons must be composable.** `#buysPaused` is a single string that
  `engine.ts:346-350` clears unconditionally on "price back inside range". A
  fee-integrity pause parked there is wiped by an unrelated price recovery.
  Independent, separately-cleared reasons; a risk-range recovery must not clear
  a fee-integrity pause.
- Grid re-arming, banking, and any loss-brake "below threshold" conclusion are
  blocked while a relevant gap is open.

### 1.4 acceptance

- Executed BUY with no trade records → report not ok; no cycle, no obligation.
- Base commission in an unknown asset → fatal, same treatment.
- Fee in a third asset, base quantity exact → report ok, consequence created,
  cycle marked unvalued, excluded from banking totals and the brake's realized
  figure.
- TRADE report with no valid trade ID → BUYs paused, SELLs still resting, gap
  persisted, alert raised, state survives restart.
- Price returning inside range does **not** clear a fee-integrity pause.
- A SELL fill with uncertain fees produces a deferred consequence, not a
  zero-fee cycle; resolving the gap applies it atomically.
- The loss brake cannot read "below threshold" while any fatal gap is open.
- Tests exercise the actual `a14d55e` consequence transaction, not only
  `report.ok`.

## 1.2 — ownership is the local row (commit 2 of 2)

**Ownership means presence in any authorized order ledger — not just `orders`.**
Codex found the first draft would halt on legitimate rotation: `rotate.ts:275-290`
places disposal orders (`rotD…`) recorded in `disposal_orders`, and
`store.getOrder` returns nothing for them. They survive today only because they
fail `parseClientOrderId` and land in `ignoredForeign`. Define one lookup across
all authorized ledgers, with mutually exclusive lifecycle states, and test a
live disposal order through reconcile explicitly.

**Delete adoption from the reconcile path.** `reconcile.ts:182-199`: no
authorized row means unexplained. Do not call `store.adoptOrder`. Record it and
fail the report.

**`parseClientOrderId` stops being a gate.** At `reconcile.ts:170-174` a
non-parsing ID is pushed to `ignoredForeign` and skipped. Grammar decides
nothing; the only question is whether an authorized row exists. Retire
`ignoredForeign` or redefine it as `unexplained`, fatal either way.

**Validate scope before managing a row.** Matching `clientOrderId` alone is
insufficient under corruption or import. Check symbol, side, original quantity,
price, exchange order ID and status against the durable row.

**Mid-session parity is not what the first draft claimed.** Reconcile only runs
after a stream gap, and `engine.ts:363-368` _ignores_ execution reports for
unknown orders. An unexplained order placed and filled during a healthy stream
is silently discarded and never appears in a later `openOrders` snapshot.
Therefore:

- An unknown same-symbol execution report enters quarantine immediately.
- Persist the raw report before acting on it.
- Query the order and its trades even when the report is already terminal.
- `openOrders()` is a snapshot: an unknown order can fill and vanish between
  snapshot and action. Resolve unknown orders by ID with trade retrieval, never
  by snapshot membership alone.

**Quarantine transition** (per decision 3): stop new placement and engine
mutation, cancel our own known BUYs, leave known SELLs resting, alert, persist
the reason so it survives restart. Startup keeps refusing before it places
anything (`index.ts:622`); the post-reconnect path (`index.ts:645`) moves from
`haltNow` to quarantine.

**Reconcile must not leave partial durable mutations behind.** It mutates trades
and order state as it scans, before it knows whether a later unexplained order
or fee gap makes the report unsafe. Define explicitly which repairs may commit
on a failing report; make consequence-producing reconciliation staged or
transactional.

**`store.adoptOrder` survives with exactly one caller:** the import command.

**The import command** — `npm run import`, mirroring `flatten`/`rotate`
conventions:

- Lists every exchange order for the symbol with no authorized row: ID, side,
  price, quantity, executed quantity, status.
- Adopts **only** IDs named explicitly on the command line. Never "adopt all".
- Requires an **exclusive lock**, not a heartbeat freshness check. A stale
  heartbeat is not proof another process is dead.
- Requires explicit confirmation, consistent with the control plane's
  double-confirm posture.
- Backfills trades for any order with `executedQty > 0`, under 1.4's gate.
- For an imported SELL, requires an explicit inventory origin and cost basis.
  For an imported BUY, creates the acquired-base obligation before startup is
  permitted.
- Reconciles represented base against actual account base, with explicit
  treatment of pre-existing or manual inventory. Where complete reconstruction
  is impossible, persists an explicit manual inventory/dust adjustment so the
  invariant stays true rather than silently false.
- Refuses an ID that already exists locally.
- Must not claim that a following clean reconcile proves the ledger complete.

**Test `reconcile.test.ts:47` is deleted** — it encodes the defect. Replaced by:
same fixture, assert a failing report and that no row was created.

**Migration protocol documented here, scripted in 3.1.** Stop old engine →
verify no engine process remains → consistent DB backup after shutdown → restore
that exact DB → reconcile → refuse on any exchange order absent from the
restored DB → only then allow placement.

### 1.2 acceptance

- Exchange order with no authorized row → report not ok, no row created,
  startup refuses, mid-session quarantines with SELLs left resting.
- Non-parsing foreign ID → identical treatment. No silent ignore.
- **Live disposal order during rotation → recognized as authorized, not
  quarantined.**
- Order with an authorized row and an old-grammar ID → managed normally.
- `PENDING_NEW` row whose REST call never landed → still closes as REJECTED.
- Unknown execution report during a healthy stream → quarantine, raw report
  persisted, order and trades queried. Cover unexplained NEW, partial fill,
  fill-and-disappear, canceled, and terminal-only cases.
- A failing reconcile leaves no partial consequence behind.
- Import adopts a named order, backfills trades, reconciles base, and a
  following reconcile is clean; it refuses unnamed orders, a running engine,
  and duplicate IDs.

## Mechanisms (rev 3) — these are requirements, not implementation freedom

Codex's second round judged the policy sound but the mechanisms underspecified.
These six close that gap. Anything here that proves unbuildable comes back to
review; it is not the builder's call to substitute.

### M1 — the quarantine latch

Quarantine must **not** reuse `haltNow` or `#haltCleanup`: `engine.ts:243`
irrevocably calls symbol-wide `cancelAllOpen`, which is precisely what
quarantine exists to avoid.

- A `#quarantined` latch set **synchronously**, so work already executing cannot
  proceed into placement after the trigger.
- Admission closes at the same instant. Because `#enqueue` (`engine.ts:172-177`)
  silently discards work once `#acceptingWork` is false, cleanup cannot go
  through ordinary admission — append it to `#queue` directly via a privileged
  path, or the cancellation is dropped on the floor.
- Every placement site re-checks the latch immediately before its REST call.
- "Stop all engine mutation" means **stop ordinary strategy mutation**;
  privileged quarantine cleanup and evidence persistence still run.
- Cancel known BUYs individually. A cancel whose outcome is unknown is **not**
  marked cancelled locally by assumption — query it, and settle it under 1.4's
  fee gate before closing the row or producing an obligation. A local row can
  be stale, and cancellation races a fill.

### M2 — quarantine survives restart

Persisting the raw report is not enough. An unknown _terminal_ execution never
appears in a later `openOrders()` snapshot, so a clean snapshot proves nothing.

- A durable active-quarantine record; `lastHalt`/`lastStartAt` are liveness
  markers and reconstruct no safety latch.
- Startup reads it and refuses to call `engine.start()` while it is active.
- Clearing is an operator-controlled resolve/import-and-clear transaction.
- **Never** cleared automatically because a later snapshot looks clean.

### M3 — fee gaps and deferred consequences

Two durable record kinds, with identity, state and payload:

- A `fee_gap` keyed by order and trade identity. Trade ID alone cannot be the
  key — the reports that trigger this are exactly the ones lacking a valid trade
  ID. Unknown-report evidence needs its own deduplication identity.
- A `deferred_consequence` holding enough **immutable** input to reproduce the
  consequence exactly later: order identity, consequence kind, terminal exchange
  state, executed and quote quantities, buy linkage and cost snapshot, the gap
  identities it waits on, and status.

Hook points — after raw report and trade persistence and gap classification,
**before** the consequence calls: `engine.ts:410`
(`applyOrderStateWithPendingPair`), `engine.ts:425`
(`#applyTerminalSellConsequence`), `reconcile.ts:282` and `reconcile.ts:314`.
Nothing is written to `cycles` or `pending_pairs` until resolution.

Resolution is one transaction that verifies every required gap is resolved,
verifies no consequence already exists, applies terminal order state and the
consequence, creates the obligation or cycle, and marks the deferral applied.

### M4 — an ignored insert is not proof of successful replay

`recordCycle` (`state.ts:796-819`) returns whether it inserted, and
`applyTerminalSellConsequence` (`state.ts:532`) **discards that boolean and
returns success regardless**. With `INSERT OR IGNORE` plus the unique indexes
from `a14d55e`, a pre-existing wrong cycle — a zero-fee one written before this
gate existed — is silently left in place and reported as applied. The same holds
for `addPendingPair` against `uq_pending_pairs_source`.

Resolution must compare any existing consequence for **exact equivalence** and
fail loudly on mismatch. `INSERT OR IGNORE` may not be read as "idempotent
replay succeeded". Fix `applyTerminalSellConsequence` to propagate the result.

### M5 — reconcile staging boundary

Reconcile mutates as it scans, before it knows the report will fail. State
explicitly which repairs may commit on a failing report — evidence-only writes
(raw reports, trades, fee gaps, quarantine records) may; consequence-producing
writes may not. Make the consequence-producing part staged or transactional.

### M6 — authorized-ledger lookup

The lookup returns a **ledger kind**, not a boolean. "Owned" alone is
insufficient: a disposal order routed into the grid-order handler lacks the
fields and consequence semantics that handler assumes. Dispatch per ledger kind,
define collision behaviour across ledgers, and specify the schema and accounting
semantics of manual inventory/dust adjustments so the invariant stays literally
true rather than true-by-assertion.

### M7 — one deployment unit, enforceably

The intermediate 1.4 commit must not expose `import`. Startup refuses where a
required migration is incomplete.

### Acceptance wording fix

"A SELL fill with uncertain fees produces a deferred consequence" means **fatal
quantity/PnL uncertainty**. The non-fatal third-asset unvalued case still
creates its consequence immediately, marked unvalued.

## Recorded, deliberately NOT in this batch — CLOSED by Batch A

**A `PARTIALLY_FILLED` open BUY has acquired base with no representation.**
The consequence is gated on `terminal &&`, so base acquired by a still-open
partial BUY was neither resting SELL, nor obligation, nor dust — a genuine
violation of the invariant, and 1.1 residue rather than 1.2/1.4 scope.

Batch A closed it: `PARTIAL_BUY_MAX_REST_MS` (engine.ts) bounds how long a
partial BUY may rest, then `#cancelStalePartialBuys` cancels the remainder so
reconciliation makes the acquired base terminal and creates the obligation.
The bound is policy, not config. Nothing here is outstanding.

## Standing gates for both commits

`npm test`, `npx tsc --noEmit`, `npx eslint .`, each run separately with its
exit status read. Four runtime dependencies. `useTestnet` stays true.
---

## Sequencing

Reviewed batches, in order. Phase 1 lands first, with 1.1, 1.2 and 1.4 as
separate commits — they share reconciliation semantics but have different
failure modes.

Phase 1 → Phase 2 → live micro stabilises → Phase 3 → Phase 4.1/4.2 → 4.3 →
4.4 (after amendment approval) → 4.5 (standalone).

Merging all of Phase 4 as one batch would make the review gate ceremonial. The
money path reaches live and stabilises before authenticated Binance permission
probing or keyless engine architecture is added.

---

# Build batch: 4.5 — keyless paper mode — DRAFT threat model (2026-08-21)

**Status: proposal, NOT approved, NOT started.** PLAN 4.5 requires "its own
reviewed batch with its own threat model" and Sequencing puts 4.5 after the
money path reaches live and stabilises. This section exists so the review can
happen on paper before any code moves. Nothing below has been implemented.

## What the code actually does today (verified, not assumed)

**Shadow mode is not keyless, and was never meant to be.** `loadCredentials`
(config.ts:575) requires `BINANCE_API_KEY` and `BINANCE_API_SECRET`
unconditionally — mode is not one of its inputs — and `BinanceRest` is built
with them at index.ts:604, _before_ any mode branch. Startup steps 3-5
(exchangeInfo, bookTicker, klines) then run through that authenticated client
in every mode. The comment at index.ts:676 is exact: the gateway "is the ONLY
difference between shadow and real mode". Shadow mode withholds order
placement; it does not withhold credentials.

Consequences that shape this batch:

- The signing boundary lives _inside_ `BinanceRest`, not at its call sites:
  `publicGet` (binanceRest.ts:112) requests auth `"none"`, and the
  `X-MBX-APIKEY` header is attached whenever auth is not `"none"`
  (binanceRest.ts:160). Key material is per-client. So a keyless client is
  architecturally reachable — but **29 `.signed(` call sites across 7 modules**
  (index 9, rotate 8, migration 5, import 3, flatten 2, credentials 1,
  chaosDrill 1) must become provably unreachable, not merely unused. There is a
  third auth level, `keyed` (binanceRest.ts:117) — API-key header, unsigned, for
  the listenKey lifecycle. It currently has **no production call site**: Binance
  returned 410 for those endpoints and index.ts:839 records that fills now
  arrive without one. It still carries the key, so the split must place it on
  the signed side, or delete it if it stays dead.
- `FeeConverter` is constructed from `rest` for every non-shadow mode
  (index.ts:673); `UserDataStream` only in the non-shadow branch (index.ts:837).
- The database path keys off `shadowMode` alone (index.ts:635) — the hazard this
  plan already records. Paper mode needs its own identity, or
  `assertStartupLedgerReady` (index.ts:637) will let paper rows and testnet rows
  share one file.

## Requirements (not implementation freedom)

1. **Mode becomes one discriminated value.** `useTestnet` × `shadowMode` is four
   combinations, of which some are nonsense and one is now load-bearing for the
   DB path. Derive `mode: "paper" | "shadow" | "testnet" | "live"` once, at
   config load. The two booleans stay as derived, read-only accessors so
   existing config files and the 62fe7a4 tighten-only rule keep working.
2. **Absence, not refusal, at the type boundary.** Split the client: a
   `PublicRest` with no credential fields at all, and a signed client that
   _requires_ credentials in its constructor. Paper mode receives `PublicRest`.
   A signed method that throws is the wrong shape — the acceptance PLAN 4.5 asks
   for is that no signed REST client, authenticated user stream, flatten, rotate
   or live gateway can be _constructed_, so `PublicRest.signed` must not exist
   and all 29 call sites must fail `tsc` when handed one.
3. **A runtime assertion as well as the type one**, because `tsc` is not the
   deployed artifact: in paper mode `creds` is `null`, and the API-key env vars
   were never read. Assert on "not read", never by comparing values — CLAUDE.md
   forbids reading or printing `.env` contents, and this batch must not become
   the exception.
4. **`loadCredentials` takes the mode** and returns `null` for paper without
   touching the API variables. Telegram credentials are orthogonal and stay.
5. **The other CLIs are the real exposure.** `flatten`, `rotate`, `import`,
   `migration` and `chaosDrill` each call `loadCredentials` themselves and each
   will still find real keys in `.env` on a box configured for paper. They must
   refuse against a paper database, keyed on the **ledger environment stamp, not
   the config flag** — the flag is what the operator just changed.
6. **DB identity:** `gridbot.paper.db`, environment stamp `paper`, existing
   startup mismatch refusal unchanged.
7. **Market data stays real.** klines, bookTicker and the WS trade stream are
   all keyless, so paper mode is a live-market simulation. Fills come only from
   `ShadowGateway`; there is no user data stream to reconnect, so the
   `#userStreamGap` machinery must be inert rather than merely unused.
8. **Paper is labelled everywhere it surfaces** — alerts already prefix `mode`
   (index.ts:700); reports, digests and the web UI must too.

## Threats

- **T1 — keys reach the exchange anyway** via a shared client constructed before
  the mode branch. This is exactly today's shape. Closed by req 2 + 3.
- **T2 — paper rows contaminate the real ledger.** Closed by req 6, using
  machinery that already exists.
- **T3 — an operator runs `flatten`/`rotate` on a paper box.** The keys are
  present regardless of mode, so nothing in the _bot's_ mode protects them. This
  is the highest-severity threat in the batch and the one a flag cannot close;
  see req 5, and [[one-api-key-one-bot]]: flatten cancels every order on the
  symbol for that key.
- **T4 — paper PnL read as real.** Closed by req 8.
- **T5 — promotion reuses the paper DB.** Closed by the existing stamp refusal.
- **T6 — the 4.4 credentials panel in paper mode.** It is a signed call; it must
  report "unsupported in paper", never "safe".

## Acceptance

Type-level: a compile-fail fixture per signed entrypoint. Runtime: startup in
paper mode makes zero authenticated requests (assert on a request recorder, not
on env values); each CLI refuses a paper-stamped DB; a paper DB cannot be opened
by a testnet/live start and vice versa.

## Non-goals

Paper mode is **not** a backtester and is **not** evidence for any Section 9
phase gate. It buys operator rehearsal and a keyless demo, nothing about
strategy validity.

## Open for the operator

- Is paper mode wanted before live at all? Sequencing currently puts it after.
- Should `mode` be a config-file field (a fifth value the web UI must never be
  able to widen) or CLI-only, so it cannot be set remotely at all?

## Answered by the operator (2026-08-22)

- **Paper mode is NOT wanted before live.** 4.5 stays a reviewed paper
  proposal; sequencing is unchanged — it comes after the money path reaches
  live and stabilises. Nothing in 4.5 is started.
- **`mode` will be a config-file field**, not CLI-only, when 4.5 is eventually
  built. It therefore joins `useTestnet` and `shadowMode` in
  `CONFIG_REFUSED_KEYS` on day one: the web control plane may never set it, in
  either direction. The 62fe7a4 tighten-only rule does not help here — "paper"
  is not orderable against the other modes on a risk scale, so the answer is
  refusal, not comparison.

---

# Go-live readiness: 17.4 walked step by step (2026-08-22)

17.4 is operations, not code, so this section records only what the code has to
say about each step, and what it got wrong.

## (c) — one week of shadow mode on LIVE data: FIXED, was broken

`ledgerEnvironment` mapped BOTH shadow-on-testnet and shadow-on-live to
`"shadow"`, and the database path keyed off `shadowMode` alone, so both wrote
`gridbot.shadow.db`. Step (c) would therefore have opened the same ledger as
every prior testnet shadow run, with the stamp refusal unable to tell them
apart, and mixed testnet-priced cycles into the Phase 2 evidence week — the
capture ratio and gate-red observations that (c) exists to produce would have
been measured across two different markets.

Now: `shadow-live` is its own environment with its own ledger file
(`gridbot.shadow.live.db`), and the existing stamp refusal separates the two in
both directions. `"shadow"` keeps its legacy meaning — shadow on testnet — so
ledgers written before the split still open with no migration. Every CLI now
resolves the path through one `ledgerDatabasePath`, and the mode label through
one `modeLabel`, instead of eleven copies of the same ternary.

## (c) vs (e) — an ordering conflict in the sequence itself

(c) runs shadow against LIVE data, but shadow mode is **not keyless**:
`loadCredentials` is unconditional and `BinanceRest` is constructed before the
mode branch, so a live-data run needs a live API key. (e) — "create the live
API key" — comes two steps later. Either (e) moves before (c), or (c) runs on a
deliberately read-only live key created early. This is the operator's call; no
code change is proposed for it. Note that a shadow-live run places no orders, so
the key it needs is strictly weaker than the trading key (e) describes.

## (d) — verifying the fee rate cannot complete before (f)

(d) asks to enable the BNB discount on the account and verify
`feePctPerSide: 0.00075` "against the first live fill's commission asset". There
is no live fill until Phase 3 micro, which is (f). Enabling the discount is a
(d) action; verifying it is an early-(f) reading, and `feeAudit` is the thing
that reads it. Recorded so the sequence is not read as blocked.

## (b) — the drills are ready

`npm run chaos-drill` refuses anything but testnet with `shadowMode` off, which
is what Phase 1 asks for. No code gap.

---

# Validation harness — spec amendment (drafted 2026-08-25, APPROVED 2026-09-15)

**Status: APPROVED by the operator 2026-09-15 and merged into BUILD_SPEC.md as
Section 22 (steps 47–51).** This was the argue-first half of the 18.4
change-control workflow; the four open questions below were answered and the
answers are recorded at the bottom of this section. BUILD_SPEC Section 22 is
now authoritative — where it and this draft disagree, Section 22 wins.

## Why this is not already in the spec

Section 12 measures **operations**: capture ratio, cycles, fees, out-of-range,
inventory drawdown. Every one of those answers "is the machine doing its job".
None of them answers the two questions an outside reader asks first:

1. **Was the return worth the risk taken to get it?** (risk-adjusted return)
2. **Would doing nothing have beaten it?** (buy-and-hold benchmark)

And the backtester (12.3) can sweep a parameter matrix but has no defence
against the sweep itself: pick the best of 12 variants over one 60-day window
and you have selected for luck. Nothing in the spec currently makes that
mistake visible, and 12.2's decision rule (≥14 days AND ≥30 cycles) governs
adopting a LAB variant on live data — it does not govern ranking a backtest.

## What the ledger can and cannot support today (verified, not assumed)

- `computeDailyStats` (dailyStats.ts:115) already builds an `inventoryTimeline`
  from the fill stream with average-cost accounting, and already marks it to
  market against each kline low for `inventoryDrawdownQuote`.
- **`DailyStats` records no end-of-day inventory mark-to-market.** It has
  `inventoryPctTW` (cost basis, time-weighted) and the worst intraday MtM. There
  is no field from which an equity curve can be reconstructed.
- `daily_stats` (state.ts:667) is `PRIMARY KEY (day, generation, source)` with
  `source` already `live|shadow|backtest`. Adding a column is precedented and
  cheap — `#migrate()` has ~12 additive `ALTER TABLE ... DEFAULT` migrations.
- `runBacktest` (backtest.ts:119) already returns per-variant `rows` of exactly
  these stats plus `netQuote`/`cycles`/`halted`, and `advise.ts` already reuses
  it. A harness has a caller-shaped seam to attach to; nothing needs rewriting.

## Requirement 0 — the equity curve, and why every other metric depends on it

This is the whole amendment. Get it wrong and the rest is decoration.

A grid bot's realized PnL series is **almost always positive**: it books a
profit on every completed cycle and books nothing at all on the inventory it is
underwater on. Computing Sharpe from `netQuote` per day would produce a
spectacular and entirely fictional number — the drawdown lives in the unsold
inventory, which that series never touches. A published Sharpe built that way
is not a flattering metric, it is a false one.

So: **the return series is the change in total equity, not realized PnL.**

    equity(day d) = cumulative realized net PnL through d
                  + (base held at d's close × d's close price − its cost basis)

The second term is signed and usually negative during exactly the periods the
first term looks best. Requires one new `DailyStats` field,
`inventoryMtmQuote` (end-of-day unrealized, may be either sign), computed from
the timeline that already exists — `heldAt(timeline, lastKline.openTime)` and
the day's closing price. One new nullable `REAL` column on `daily_stats`.

Existing rows migrate as `NULL`, and **`NULL` must propagate to "cannot
compute", never to zero.** A pre-migration row is not a row with no inventory;
treating it as flat would silently fabricate a clean equity curve out of the
one period we have no data for.

Denominator for returns: `totalQuoteCapital` (config, constant, operator-set).
Not deployed capital — a bot that deploys 10% of its capital and earns 1% of it
has not earned 10%, and the operator's risk is the whole allocation.

## Requirement 1 — the four metrics

All computed from the daily equity series above, in one pure module
(`validation.ts`), no I/O:

- **Max drawdown**: worst peak-to-trough decline of the equity curve, as quote
  and as % of `totalQuoteCapital`, plus the trough date and days-to-recovery
  (`null` if never recovered in-window). This is a **different metric from the
  existing `inventoryDrawdownQuote`**, which is one day's worst intraday
  inventory mark. Different name, different unit, and the report must never
  print them adjacent without labels that distinguish them.
- **Sharpe**: `mean(r) / stdev(r) × √365`, sample stdev (n−1), risk-free 0 by
  default and printed as an assumption. 365 not 252 — crypto has no weekends.
- **Sortino**: same numerator, denominator = downside deviation about a target
  of 0, computed over **all n observations** (not just the losing ones — the
  common divide-by-count-of-negatives error inflates it). `null`, never
  `Infinity`, when there are no losing days: "no downside observed in n days"
  is the honest output, and a bot that has never had a losing day has told you
  the sample is too short, not that the risk is zero.
- **Buy-and-hold benchmark**: same `totalQuoteCapital` deployed at the first
  replay candle's open, held to the last candle's close, charged one entry fee
  at `feePctPerSide`. Reported as its own equity curve so it gets the same
  Sharpe/Sortino/max-drawdown treatment, plus the head-to-head difference. This
  is the number that will most often be unflattering, which is precisely why it
  belongs in the output and not in a footnote.

## Requirement 2 — walk-forward, the anti-curve-fit gate

`npm run validate -- --matrix lab.config.json --days 180 --folds 4`

Split the window into K contiguous folds. For each fold: rank variants on the
in-sample first half, then report the winner's **out-of-sample** second-half
metrics. Print in-sample vs out-of-sample side by side.

The output that matters is not the winning variant. It is the **IS/OOS decay**
and whether the same variant wins across folds. A matrix where the winner
changes every fold has told you the sweep is fitting noise, and the harness must
say so in words, not leave it to be inferred from a table.

Explicitly: this harness **ranks and disqualifies. It never adopts.** No
parameter change reaches a running bot through it. 12.2's decision rule stays
the only adoption path, and 13.x's tuning bounds still apply on top.

## Requirement 3 — sample-size honesty, enforced in code

An annualized Sharpe from 20 daily observations is noise with a decimal point.
The harness must:

- refuse to print Sharpe or Sortino below `MIN_OBS = 30` daily observations,
  emitting `insufficient data (n=…, need 30)` instead of a number;
- print `n` next to every risk-adjusted figure it does print;
- carry a fixed disclaimer in the same output, on the 20.3 precedent — and the
  same rule applies: **any future change that prints these figures without the
  disclaimer in the same output has crossed a line and must be reverted, not
  iterated on.** Backtest fills are already documented as optimistic
  (backtest.ts:12); a Sharpe computed on optimistic fills inherits that and must
  say so on the same screen.

## Where it plugs in

- `validation.ts` — pure metrics. No DB, no REST, no clock.
- `dailyStats.ts` — one new computed field.
- `state.ts` — one additive column + migration.
- `validate.ts` — CLI, composing `runBacktest` (unchanged) for the backtest
  path and reading persisted `daily_stats` for the live/shadow path.
- `report.ts` — the metrics join `npm run report` for real ledgers, subject to
  the same `MIN_OBS` refusal.

No new runtime dependency. All four metrics are ~40 lines of arithmetic; pulling
in a stats library would break the dependency lock for no benefit.

## Non-goals

No forecasting or extrapolation (18.5 — 20.3's disclaimed line is the single
sanctioned exception and this amendment does not widen it). No auto-adoption of
parameters. No optimizer, no search beyond the operator's own matrix. No
Sharpe/Sortino **target** anywhere in config, UI, or alerts — these are readings,
and a threshold on a reading becomes a goal to game. No change to Section 2, to
scanner scoring, or to any live decision path: the harness is offline and
read-only, and nothing in a running bot may ever import it.

## Honest limitations to state in the output

- Backtest fills are optimistic (no queue, no spread, zero slippage). Every
  metric derived from them inherits that bias, and the bias is not uniform:
  it flatters cycle-dense variants — exactly the ones a sweep selects for.
- Testnet charges no commission ([[fee-assumption-unverifiable-on-testnet]]),
  so a testnet-sourced Sharpe is computed on a fee assumption, not a fee.
- The buy-and-hold benchmark ignores the operator's actual tax and custody
  situation. It is a market-exposure comparison, not investment advice.
- Daily granularity: a max drawdown computed on daily closes understates an
  intraday one. `inventoryDrawdownQuote` remains the finer-grained reading.

## Open for the operator — ANSWERED 2026-09-15

1. **Section 22**, not 12.4 — Section 12 is "build first, everything depends on
   it" and this depends on 12 rather than the reverse.
2. **`MIN_OBS = 30`.** Conventional floor; `n` printed beside every figure.
3. **Offline command only.** `npm run report` does NOT print these — 18.3
   deliberately did not make them a live KPI.
4. **Both paths.** The live/shadow ledger gets the benchmark too, via a
   recorded generation-start entry price (BUILD_SPEC 22.3): best-effort write
   on first arming, never throws into the money path, missing row = "not
   computable", never back-filled by guessing.

The original questions, as asked:

1. **Does this need to be Section 22, or does it belong inside Section 12** as
   12.4? It is measurement, which is Section 12's charter — but 12 is described
   as "build first, everything depends on it", and this depends on 12 rather
   than the reverse.
2. **`MIN_OBS = 30` — right number?** 30 daily observations is the conventional
   floor and still a wide confidence interval. Higher is more honest and makes
   the harness silent on most windows we can currently produce.
3. **Should `npm run report` show these at all**, or is the harness strictly a
   separate offline command? Putting Sharpe on the daily operational report
   risks it being read as a live KPI, which 18.3 deliberately did not make it.
4. **Is the buy-and-hold benchmark in scope for the live ledger too**, or
   backtest-only? Live requires storing the entry price at generation start;
   the backtest path has the klines in hand already.

---

# Interface and decision data — re-review, market survey, DRAFT amendment (2026-09-15)

**Status: PROPOSAL. Not approved, not started.** Argue-first half of 18.4. The
operator asked for three things on 2026-09-15: re-review the Section 22 work,
a better interface with more data to decide on, and a check against what the
market ships in 2026. The stated aim is to make money. This section answers
all three, then says exactly what it proposes and what it refuses.

## A. Re-review of `ddc4b90` (second pass, fresh eyes)

Read again end to end, harness and CLI. Findings beyond the five already
recorded in the commit:

1. **`totalReturnPct` is last-minus-first, so it excludes the first day's own
   PnL.** The window's first equity point already contains that day's net and
   mark; there is no "equity before the window" to difference against unless
   the window starts at the generation's birth. For a 30-day window that is a
   1/30 truncation; for a 5-day one it is material. Fix when built into the
   UI: define the baseline as the previous day's persisted equity when it
   exists and as 0 only at generation start. Recorded, not yet fixed.
2. **`npm run validate` writes `daily_stats` as it computes** (it reuses
   `buildDailyStats`, which persists). Same as `npm run report`, so
   precedented and safe alongside a running bot, but the `--source` default is
   `live` even on a shadow ledger — again identical to `report`. Harmless
   (shadow ledgers are separate files) but worth a shared default derived from
   the ledger environment. Recorded.
3. **Nothing in Section 22 has run against a populated ledger or a real
   backtest sweep.** Unit-level only. The first real run is itself a test.
4. Nothing else. The equity-not-realized rule, NULL propagation, the restart
   guard on `generation_starts`, day alignment, and the walk-forward ranking
   all re-read correctly. The disclaimer is asserted by test.

## B. What the market ships in 2026 (verified 2026-09-15)

Sources: Altrady's 2026 grid-bot comparison, 3Commas' grid monitoring help
page, Binance's Spot Grid "Trailing Up" announcement, Bybit/Bitunix P&L
definitions, Hummingbot dashboard docs, Neutralis market-making research.

| Capability                                      | Pionex            | 3Commas                                               | Bitsgap   | Binance          | OKX     | Altrady | Hummingbot / Gainium | **Sisyphus**                                                                 |
| ----------------------------------------------- | ----------------- | ----------------------------------------------------- | --------- | ---------------- | ------- | ------- | -------------------- | ---------------------------------------------------------------------------- |
| Trailing range (up)                             | no                | yes                                                   | paid tier | yes (spot)       | yes     | yes     | n/a                  | **no** — RERANGE (13.3) is manual, operator-triggered                        |
| Geometric spacing                               | yes               | yes                                                   | yes       | yes              | yes     | yes     | yes                  | **no** — Section 2 says evenly spaced                                        |
| AI / auto parameters                            | recommender       | yes                                                   | yes       | AI modes         | yes     | wizard  | no                   | scanner + `optimalStep` + `deriveRange` + `advise` (deterministic, not "AI") |
| Backtest                                        | none              | yes                                                   | 365d      | none             | AI only | yes     | yes (HB)             | yes, + walk-forward (22) — **ahead**                                         |
| Stop-loss / take-profit                         | yes               | yes                                                   | paid      | yes              | yes     | yes     | yes                  | loss brakes + daily-loss halt; no take-profit (bank sweep instead)           |
| Maker-only, fee-aware spacing                   | no                | no                                                    | no        | no               | no      | no      | partial              | **yes** — unique                                                             |
| Regime gate that pauses buys                    | no                | no                                                    | COMBO/DCA | no               | no      | no      | no                   | **yes** (Section 3) — unique                                                 |
| Headline metric                                 | grid profit + APR | Profit = realized + unrealized − fees, ROI, avg daily | same      | grid profit, APR | same    | same    | PnL                  | **net today / net all time (realized) + unrealized, separately**             |
| Equity / PnL chart                              | yes               | yes (TradingView)                                     | yes       | yes              | yes     | yes     | yes                  | **none** — ladder only                                                       |
| Fees paid, run duration, ROI on investment      | yes               | yes                                                   | yes       | yes              | yes     | yes     | yes                  | **none** in UI (fees in `npm run report` only)                               |
| Buy-and-hold comparison                         | no                | no                                                    | no        | no               | no      | no      | HB backtest          | yes (22, CLI only) — **ahead**, not surfaced                                 |
| Drawdown / risk-adjusted                        | no                | no                                                    | no        | no               | no      | no      | HB backtest          | yes (22, CLI only) — **ahead**, not surfaced                                 |
| Remote control                                  | app               | app                                                   | app       | app              | app     | app     | dashboard            | web, tightening-only config — **unique**                                     |
| Shadow mode, chaos drills, reconcile strictness | no                | no                                                    | no        | no               | no      | no      | paper mode           | **yes**                                                                      |

Two things the survey settles:

- **The industry headline is the number Section 22 calls a fiction.** "Grid
  profit" and "Grid APR" are realized-only. Bybit and Bitunix both document
  that Total PnL = grid profit + unrealized and that a bot can show +150 grid
  profit and −50 total. 3Commas is the exception: its headline "Profit" is
  realized + unrealized − fees. Sisyphus already refuses the fiction; it just
  does not yet show the honest number as one figure.
- **Where competitors are genuinely ahead is presentation and range
  management, not risk control.** Every product shows a PnL curve, a price
  chart with the grid drawn on it, fees, duration, and a return on the
  investment. Most trail the range upward automatically. None of them has a
  regime gate, maker-only economics, fee-aware spacing, or a reconcile layer.

On "we have the best strategy to make money": the research is not on the side
of any plain grid. Neutralis (2026) finds a plain grid with no trend detection
has near-zero expected return before fees, that the edge is regime awareness,
and that market making outperformed a passive hold in roughly 27 of 44 months
between 2021 and mid-2024 — the flat and falling ones. That is exactly the
bet Sections 2+3 make. It is a sound bet with a real edge in the right regime
and a known cost in the wrong one. It is not a guarantee, and 18.5 forbids
this project from ever presenting it as one. The measured evidence that the
edge exists on THIS bot is still zero live days, which is why 17.4 exists.

## C. What is proposed — Section 23, "Decision data in the interface"

Measured results only (18.5). Nothing here changes a live decision path.

### C.1 One honest headline

Replace the Result card's two separate figures with a single **Total PnL =
realized net − fees already netted + unrealized mark**, sign-colored, with
realized and unrealized shown beneath it as components (3Commas' "composite /
split" view, but composite by default). "Grid profit" never becomes the
headline here. **Return on allocation** beneath it: Total PnL ÷
`totalQuoteCapital`, as a plain % over the run, no annualization (18.3's
"net yield per 30 days" is the sanctioned form; an APR extrapolated from 9
days is 18.5's forbidden forecast in disguise).

### C.2 The figures every competitor shows and we do not

Fees paid (run total and today, from the fills ledger); run duration
(`firstOrderTsForGeneration`); active orders (buys / sells resting);
completed cycles (already shown); capture ratio, last 7 days (18.3's skill
KPI, already persisted in `daily_stats`); drawdown budget used (18.3's
survival KPI: worst inventory mark ÷ Layer-2 limit, as a %).

### C.3 Two charts, inline SVG, no dependency

1. **Equity curve** from `daily_stats` (22.1's `inventoryMtmQuote` makes
   this possible for the first time), with the buy-and-hold line beside it
   when `generation_starts` has an entry price, and the equity max-drawdown
   band shaded. Days with a NULL mark break the line and are labelled, never
   interpolated.
2. **Price with the grid on it**: last N days of daily closes, the ladder's
   levels as horizontal rules, `lowerBound`/`upperBound` shaded, fills as
   dots. This is the chart every product has and the one that makes
   out-of-range and re-range decisions obvious at a glance.

### C.4 Daily table

Last 14 rows of `daily_stats`: day, cycles, net, capture ratio, offered
reversals, out-of-range %, gate-red %, end-of-day mark. This is the data
18.4's "weekly: read the daily ledger" cadence needs and currently gets only
from `npm run report`.

### C.5 Section 22 in the UI, under Section 22's rules

Equity drawdown and buy-and-hold head-to-head appear (they are valid at any
n). Sharpe/Sortino appear **only** with `n` beside them, only at n ≥ 30, and
only with the disclaimer in the same card — 22.5's standing rule applies to
the UI exactly as to the CLI. Below `MIN_OBS` the card prints the refusal.

### C.6 Data path and constraints

- A new persisted **performance snapshot** built by the existing daily-stats
  background job (the same one that feeds `/api/report`), served at
  `/api/performance` by explicit allow-list. Rule 11 stands: endpoints serve
  persisted snapshots, never compute per request.
- 22.6 stands: the web server does not import `validation.ts`. The snapshot
  builder in `index.ts`'s job path may — it is offline work on persisted
  rows, not a decision path. Add this to the 22.6 import test.
- No new runtime dependency. Charts are inline SVG built in `app.js`; the
  CSP already forbids external scripts.
- Fix A.1 (equity baseline) as part of this, since the UI is the first
  consumer that will notice.
- Section 21's tests extend: snapshot allow-list, no-key-material, NULL day
  rendering, MIN_OBS refusal rendering, disclaimer presence asserted in the
  DOM.

### C.7 Non-goals

No APR, no projected yield, no "expected daily profit" (18.5). No
TradingView or any external chart library (dependency lock, CSP). No new
control actions — this is Overview = watch; Config = act, unchanged. No
per-request computation.

## D. Strategy amendments worth arguing (separately, not in this batch)

Each is a Section 2/16 question and needs its own draft, its own refusal
reasoning re-read, and the operator's explicit approval. Listed so they are
not lost, in the order of evidence for them:

1. **Automated trailing re-range (up).** The one feature every competitor
   has that we lack. RERANGE (13.3) already exists as the sanctioned
   mechanism; Section 16 forbids only grids that move orders _without_ the
   full stop-flatten-reconcile cycle. An automated trigger (out-of-range-up
   persistence beyond a threshold) that runs the existing full cycle is
   inside the rules. Cost: realizes inventory at the top on every trail;
   Binance's own version carries the same cost. Needs the 13.3 exit
   conditions re-read.
2. **Geometric spacing.** Universal elsewhere; Section 2 says "evenly
   spaced". Equal-percentage steps keep the fee-multiple invariant constant
   across the ladder, which arithmetic spacing does not (the bottom rungs
   are a larger % step than the top). Small change, but it is a Section 2
   amendment and must be argued as one.
3. **The already-unlocked Section 2 items** — downtrend exposure reduction,
   order-book depth gate, account-level exposure caps — remain queued.

Refused without further argument: DCA/COMBO modes (17.3, martingale by
another name), futures grids, leverage, and any "AI" parameter mode that
would replace the deterministic scanner with an opaque one.

## E. Sequencing

1. Operator decides C (build now or not) and which of D to argue first.
2. If C is approved: Section 23 into BUILD_SPEC.md, then build order steps
   52–56 (snapshot + endpoint, headline figures, equity chart, price chart,
   daily table + 22 card), each strict-clean and tested, each diff-read.
3. `/code-review` after, as always. This touches no order state, so it is
   a UI/data review, not a money-path one — still asked for.
4. Chaos drills (step 24) remain the unmet go-live blocker regardless.

### D.1 — corrected 2026-09-15 after reading `autopilot.ts`

**Automated re-range already exists.** Stage B evaluates the 13.3 checklist
every tick and issues `RERANGE` itself when H1 out-of-range persists, the
trend filter is green, RR5/RR6 pass, the 48h dwell has elapsed and the 30-day
budget (4) is not spent (`autopilot.ts:359`). The gap against Binance's
"Trailing Up" is therefore not the mechanism but (a) governance — ours waits
for oscillation and refuses to trail into a trend, by design — and (b) that
Stage B is testnet-only until 11.14 unlocks it on live. Neither is a build.
No amendment is drafted; the survey table's "no" for Sisyphus is corrected
to "yes, governed, Stage B". Geometric spacing (D.2) remains the only
strategy amendment with something to argue, and it is not argued here.

### /code-review round on `79fd36d` (2026-09-15) — 7 found, ALL FIXED

1. **Coverage guard froze a day's row after one dropped candle.** The guard
   compared a ratio (observed ÷ elapsed), which a single lost candle drives
   permanently below its previous value; the end-of-day row was then never
   written. Now compares the observed candle COUNT (`klineCount` column),
   which only grows for a continuously observing process. Reproduced by test.
2. **A past day the process died before the close of stood as complete.**
   Its mark was the crash-time price. `standsForDayEnd` (coverage ≥ 0.97 or
   no coverage recorded, today exempt) turns such a day into a gap in the
   equity curve, nulls its close for the benchmark, and flags it `partial`
   in the table.
3. **Per-pass cost grew with run length.** `buildDailyStats` looked up every
   cycle's BUY order for every day, and `computeDailyStats` walked the whole
   fill timeline per kline. Now: window cycles only, one lookup each, before
   the day loop; and a two-pointer sweep, O(klines + fills).
4. **First snapshot built before any book tick** marked inventory at price 0
   (the whole cost basis as a loss) for up to 30 s after every restart. The
   build is skipped without a mid; the route serves 503 or the last good one.
   _Not covered by a unit test — the wiring lives in `index.ts`._
5. **Source tag parity was claimed, not true**: the CLI report always wrote
   `live`. One rule (`dailyStatsSourceFor` in report.ts) now serves the CLI,
   the in-process ledger and `npm run validate` (closes A.2 above).
6. **Fill marks and the drawdown span were specified and not drawn.** Drawn.
7. **Equity ignored realized PnL from before the fetched rows.**
   `realizedBeforeRowsQuote` (one SQL sum) seeds the accumulation so the
   curve's level against zero is the run's; the row fetch is 62 to survive
   re-range days carrying two rows.

Still true: nothing has run in a browser or against a populated ledger.

### /code-review round on `ddc4b90` (Section 22, 2026-09-15) — 4 found, ALL FIXED

1. **The end-of-day mark ignored disposals and imports.** The inventory
   timeline read the grid `orders` table only, so after a re-range flatten
   the equity curve marked a position the ledger had already sold, and an
   imported lot never appeared. `store.inventoryFlow(symbol)` now feeds the
   timeline from the same population `ledgerInventory()` reconciles from:
   grid fills net of base fees, disposals as sells, manual imports as buys.
2. **The window's first day was silently excluded** from return, ratios and
   drawdown, even when the origin was known. `riskAdjusted` takes an origin;
   backtests and generation-first-day windows pass 0, the benchmark exposes
   its entry equity (minus the fee), the web snapshot uses the prior day's
   equity and close. A mid-run window without an origin now says so.
3. **Quiet days were stamped with the CURRENT generation**, so a pre-re-range
   day could be compared against the new generation's entry price. A quiet
   day now belongs to the latest generation that had placed an order by its
   end (`generationFirstOrderTimes`).
4. `generation_starts.startedAt` used the wall clock, not the engine's
   injected clock, so lab/backtest engines recorded times after their own
   orders. Fixed to `nowFn()`.

Every finding has a regression test. 855 tests.

## Known-latent, found 2026-09-15 while running the gates — RESOLVED (harness bug, not reconcile)

**Resolution, same day:** reproduced deterministically (scratch script, both
shapes of the kill window). A SELL cancelled out-of-band with base remaining
reconciles cleanly when it has a source BUY (obligation restored) and is
refused when it has none. The worker placed standalone SELLs with no pair —
a state the engine cannot produce (Section 2: never sell base the bot didn't
buy). Reconcile was right; the harness was unfaithful. `chaosWorker.ts` now
places only BUYs standalone (SELLs arise paired, as in the engine). Measured
0 of 15 runs failing afterwards, from 2 of 8 before. No production code
touched. The original note follows for the record.

**`chaos: kill at random points x10` was intermittent, and pre-dated this
session.** Measured: 2 of 8 runs fail at `74a0d2e` (the session's starting
commit), 1 of 5 at `371e897`. The kill point is `Math.random()` ms, so the
suite is timing-dependent by design. The failing run's reconcile report:

    INVENTORY DISCREPANCY: g1_S_L1_…: protective SELL disappeared with
    0.00008 base remaining and no source BUY identity; refusing to invent
    an obligation

That is reconcile choosing the SAFE branch (refuse, never invent), which is
correct behaviour — but the test asserts a clean reconcile at every kill
point, so either (a) there is a real kill window in which a protective
SELL's link to its BUY is lost before the obligation is durable (a money-path
seam bug in 1.1's spirit), or (b) the simulated exchange in `chaos.test.ts`
drops the pair link in a way the real exchange cannot. Not investigated:
touching reconcile needs its own diff, its own review, and a deterministic
reproduction (fix the seed AND the kill offset from the failing run) first.
Filed here so it is not mistaken for a regression from Sections 22/23.

---

# Go-live decisions (2026-09-15) — recorded, built, merged

Operator decisions, recorded in BUILD_SPEC.md "Amendment 2026-09-15 — Go-live
decisions": step 24 waived; 17.4(c) runs CONCURRENTLY with (f) as a permanent
`paper` Compose service; **full `totalQuoteCapital` from day one** (operator's
decision, recorded and not endorsed — Section 14's G2 micro was the spec's
answer). What was built for it: `SISYPHUS_FORCE_SHADOW` image pin
(`applyShadowOverride`, mirrors the canary pin); `paper` service on 8789 with
its own volume and `env/paper.env`; `npm run flatten` REFUSES under the paper
pin before loading a key (flatten cancels real orders even in shadow mode, so
the read-only key was the only guard); "Paper ↗ / Live ↗" nav links from
`WEB_LINK_PAPER` / `WEB_LINK_LIVE`, https-only, validated at startup and again
in the page. README carries the operator runbook. Branch merged to `main`.

**Never run:** no container has been built from this tree, no live key
exists in any file I have seen, and the paper service has never started.

### Ultrareview round on the whole session (`review-base-2026-09-15`..`e32727b`) — 4 found, ALL FIXED

1. **The buy-and-hold entry fee was 100× too small.** `feePctPerSide` is a
   FRACTION everywhere (0.00075 = 0.075%); `buyAndHoldCurve` divided it by
   100 again. On a 1000 allocation the benchmark paid 0.0075 instead of 0.75,
   flattering "doing nothing" in every head-to-head, CLI and web. The tests
   had used 0.1 meaning 0.1% and passed. Fixed; fixtures now use fractions.
2. **`rotate` bypassed the paper-pin flatten refusal** — it calls
   `runFlatten` directly, and the guard lived only in flatten's CLI main.
   The guard now lives inside `runFlatten`, so every entry point refuses.
3. The synthetic origin point's label `"start"` leaked into drawdown
   output as a "day". It is now `"window start"`, which reads as words.
4. The performance snapshot's fills and resting-order counts were not
   symbol-scoped, so a rotated ledger drew the old symbol's fills. Scoped.

Every finding has a regression test. 861 tests.
