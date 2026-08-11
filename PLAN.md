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
only examines locally *open* rows, so the terminal SELL is never revisited.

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
ownership**. `engine.ts:719` calls `store.recordPendingNew(...)` *before*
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
leaves two copies of a money-path calculation that have *already diverged once*.
Extract one shared pure operation covering cumulative executed base, accumulated
base commission, floor-to-step, dust recognition, and remainder representation.
Test that the normal path and reconciliation produce identical obligations from
identical order/trade data.

### 1.4 — Fee uncertainty must gate consequences, not just the report (high)

`reconcile.ts:293` is `report.ok = report.unresolved.length === 0`; `feeGaps` is
ignored.

**Correction from v1:** this is not merely a report-flag decision. The gate must
apply *before* durable consequences are created, and it must also govern the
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

## Sequencing

Reviewed batches, in order. Phase 1 lands first, with 1.1, 1.2 and 1.4 as
separate commits — they share reconciliation semantics but have different
failure modes.

Phase 1 → Phase 2 → live micro stabilises → Phase 3 → Phase 4.1/4.2 → 4.3 →
4.4 (after amendment approval) → 4.5 (standalone).

Merging all of Phase 4 as one batch would make the review gate ceremonial. The
money path reaches live and stabilises before authenticated Binance permission
probing or keyless engine architecture is added.
