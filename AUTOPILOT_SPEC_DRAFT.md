# GridBot — Section 11: Autopilot (DRAFT — not yet part of BUILD_SPEC.md)

**Status**: proposal for review. On approval this becomes Section 11 of BUILD_SPEC.md verbatim.
Nothing in this section modifies Sections 1–10. In any conflict, the lower-numbered section wins.

---

## 11. Autopilot — pair selection and rotation

### 11.1 Intent and honest framing

Autopilot decides **where** the Section-2 strategy runs. It never decides **how** to trade —
Section 2 stays LOCKED. It is a deterministic analyst that (a) ranks pairs by *measured recent
oscillation*, (b) judges whether the pair currently traded has gone stale, and (c) executes the
symbol-switch procedure safely. It measures the recent past; it predicts nothing. Rotation cannot
make a bad market profitable — it reduces time spent deployed on a dead or trending pair, and
that is all it claims to do.

Two stages, promoted like everything else in this project:

- **Stage A — advisor**: `npm run scan` recommends; a human runs `npm run rotate` to act.
- **Stage B — automatic**: the same rules fire on a schedule. Config-gated, default off,
  and only reachable after Stage A's acceptance criteria pass (11.11).

**Do not put an LLM in the rotation decision loop** (same rule as Section 3, same reason:
every decision must be replayable from its persisted inputs).

### 11.2 Definitions (all metrics are computed from these, exactly)

| Term | Definition |
|---|---|
| `sMin` | Fee-viable minimum grid step, as a fraction: `minSpacingFeeMultiple × 2 × feePctPerSide` (today: 4 × 0.2% = 0.8%) |
| Scan window | The most recent 1440 closed 1m klines (24 h) from Binance REST, two calls of 720 |
| Liveness | Fraction of candles in the scan window whose close differs from the previous close. Detects dead testnet/illiquid books |
| Zigzag reversals `Z(s)` | Walk closes keeping an anchor and a direction. A move of ≥ `s` from the anchor against the current direction ends the leg: count one reversal if a prior leg existed, flip direction, re-anchor. A move extending the current direction re-anchors without counting. `Z(sMin)` over the window, scaled to per-24h |
| Opportunity score `O` | `Z(sMin) × liveness`. Higher = more fee-viable oscillation on a book that actually trades. Ties break by lower median spread, then higher 24h quote volume |
| Median spread | Median of (ask−bid)/mid over ≥ 60 bookTicker samples taken during the scan (or the single REST bookTicker reading ×1, flagged `lowConfidence`, when scanning many symbols) |

Every scan persists one row per symbol in a new `scans` table (ts, symbol, score, and every
input above as JSON). **Determinism requirement**: re-running the decision logic on a stored
snapshot MUST reproduce the decision byte-for-byte. Decisions reference their snapshot id.

### 11.3 Universe and eligibility (hard floors, not score inputs)

Screen in this order; a symbol failing any floor is excluded with a recorded reason:

1. Quote asset is the configured quote (USDT); status `TRADING`; spot trading permitted.
2. Base asset is not a stablecoin or wrapped/pegged asset (`USDC, TUSD, FDUSD, USDP, EUR*,
   AEUR, WBTC, WBETH, BNSOL, PAXG, XAUT` + configurable list) — pegged pairs have no range to trade.
3. Universe cap: only the top `universeTop` (default 40) symbols by 24h quote volume are
   scanned in depth (API weight budget: ≤ ~200 weight per scan, under 4% of the 6000/min limit).
4. Liquidity floor: 24h quote volume ≥ `minQuoteVolume24h` (default 20,000,000 USDT) on LIVE;
   on testnet, liveness ≥ 0.5 substitutes (testnet volume numbers are meaningless).
5. Filter compatibility: `quotePerOrder` ≥ 1.5 × the symbol's minNotional (Section 4 rule).
6. A valid range must derive (11.4). No valid range → ineligible, with the reason recorded.

### 11.4 Range derivation (deterministic; reuses the setup wizard's logic)

Given current mid `m` and the scan window's high `H` / low `L`:

1. `stepPct = max(sMin × 1.05, (H − L) / m / numGrids)` — at least 5% above the fee floor,
   at most the step that spans the last 24h of movement across the ladder.
2. `lower = m × (1 − stepPct × numGrids/2)`, `upper = m × (1 + stepPct × numGrids/2)`,
   both rounded to the symbol's tickSize (round lower down, upper up).
3. The result MUST pass every existing startup validation (fee spacing, range margin,
   capital cap, quote floor). One retry widening both bounds by one step is allowed for
   rounding artifacts; still failing → symbol ineligible.

Implementation SHOULD share code with `setup.ts`'s `suggestBounds` rather than duplicate it.

### 11.5 Incumbent health (when "stay" becomes the wrong answer)

The currently traded pair is **unhealthy** while ANY of these holds. Each is computed from
persisted data (DB + klines), so health is replayable too:

| # | Signal | Rule (defaults; all configurable) |
|---|---|---|
| H1 | Out of range | Price outside `[lowerBound, upperBound]` for > 33% of the last 24 h of 1m closes |
| H2 | Cycle starvation | < 0.5 cycles/day averaged over the trailing 72 h, AND the pair has ≥ 72 h tenure (fresh deployments are not judged) |
| H3 | Gate mostly red | Layer-1 gate red > 50% of the last 24 h (from gate transition events) |
| H4 | Chronic near-halt | Unrealized loss ≥ 60% of `maxUnrealizedLossQuote` sustained for 12 h |

Health is an *input to rotation*, never an order action. Layer-2 halts (Section 3) always
dominate: a halted bot never rotates, and rotation never restarts a halted bot — the
manual-restart-after-halt rule survives unchanged.

### 11.6 Rotation rule — hysteresis is the entire point

Rotate only when **ALL** of the following hold (evaluated on persisted state, logged individually):

- **R1 — persistence**: incumbent unhealthy continuously for ≥ `unhealthyPersistHours` (12 h).
- **R2 — clear improvement**: best eligible candidate's score ≥ `minScoreImprovement` (2.0×)
  the incumbent's current score. Ambiguous improvements don't move money.
- **R3 — dwell**: ≥ `dwellDays` (5) since the last rotation. A range needs time to pay for itself.
- **R4 — budget**: fewer than `maxRotationsPer30d` (2) rotations in the trailing 30 days.
- **R5 — cheap to leave**: bot-held inventory (base awaiting paired sells, valued at cost)
  ≤ `maxRotateInventoryQuote` (default 5 USDT). **The autopilot never sells inventory to
  free itself** — it waits for resting sells to fill, or escalates (below). This is the
  Section-2 "never market-sell to get flat" principle applied to rotation.
- **R6 — sane state**: no active halt, no `PENDING_PAIR` outstanding, reconcile-clean.

**Escalation instead of force**: if R1 has held for ≥ `escalateAfterHours` (72) but R2–R6
block rotation, send one Telegram alert per 24 h stating exactly which rule blocks and what
would unblock it (e.g. "inventory 9.98 USDT > 5 cap — resting sell at 6.44 must fill first,
or dispose manually"). Stage B never overrides its own rules; humans handle exceptions.

Manual disposal (Stage A only): `npm run rotate -- --dispose` may liquidate remaining
inventory **maker-only** (LIMIT_MAKER one tick above best bid, repriced on a timer, never
MARKET), after showing the estimated realized loss and requiring typed confirmation.

### 11.7 Rotation procedure — a crash-safe state machine

This encodes the manual procedure validated on 2026-07-12 (see git history). State is
persisted in `meta` (`rotationState`, `rotationPlanId`) before each step; every step is
idempotent; a crash resumes from the persisted state or halts loudly — never guesses.

```
IDLE → PLANNED        # decision + scan snapshot id + derived range persisted
     → ENGINE_STOPPED # engine not running (Stage A: verified via DB heartbeat;
                      #                     Stage B: engine stops itself)
     → FLATTENED      # cancel-all on the OLD symbol (flatten.ts, reused)
     → RECONCILED     # reconcile under the OLD symbol until clean; missed fills
                      # processed under the OLD config (they belong to it)
     → RECONFIGURED   # new symbol + derived bounds written to config; the existing
                      # fingerprint mechanism bumps the generation on next start
     → RESUMED → IDLE # engine starts on the new pair; rotation logged + alerted
```

A liveness heartbeat (`meta.heartbeatTs`, refreshed every 30 s by the running engine) lets
`rotate` refuse to run against a live engine (fresher than 90 s → abort with instructions).

### 11.8 Profit banking (the "stop when we earn" replacement)

When lifetime realized net PnL minus everything already banked ≥ `bankThresholdQuote`
(default 20), append a row to a `bank` ledger table and alert: "banked +20.00 — move it out
of the exchange account." Banking is an **accounting entry and a nudge**, deliberately not a
transfer: API keys have withdrawals disabled (Section 7) and always will. The dashboard and
report show cumulative banked separately from trading capital. The bot never trades banked money.

### 11.9 Stage A — advisor (built and validated first)

- `npm run scan` — read-only, safe while the bot runs: prints the ranked eligible table with
  scores and derived ranges, the incumbent's health with each H-rule's value vs threshold,
  the R1–R6 checklist, and one of: "stay", "rotation available → npm run rotate", or
  "rotation blocked by Rn: <reason>". Persists the snapshot. Places no orders, writes no config.
- `npm run rotate` — executes 11.7 with a typed confirmation showing: target pair, derived
  range, score comparison, inventory disposition, and estimated cost. Refuses on a fresh
  heartbeat. `--dispose` as in 11.6.

### 11.10 Stage B — automatic (config-gated, default off)

`autopilotEnabled: true` starts an in-process scheduler (no new process, no inbound surface):
scan every `scanIntervalHours` (6), evaluate 11.5–11.6, execute 11.7 when all rules pass.
Every decision — including every "stay" — is logged as an event with its snapshot id; every
rotation and escalation is Telegram-alerted. Stage B on LIVE additionally requires the
Section 9 Phase 3 gate to have passed for the base bot.

### 11.11 Config additions (defaults)

```ts
// Autopilot (Section 11). All windows in hours unless noted.
autopilotEnabled: false      // Stage B master switch; Stage A commands always available
scanIntervalHours: 6
universeTop: 40              // symbols scanned in depth, by 24h quote volume
minQuoteVolume24h: 20_000_000 // LIVE eligibility floor (USDT); testnet uses liveness ≥ 0.5
excludedBases: ["USDC","TUSD","FDUSD","USDP","EUR","AEUR","WBTC","WBETH","BNSOL","PAXG","XAUT"]
unhealthyOutOfRangePct: 33   // H1
starvationCyclesPerDay: 0.5  // H2, with 72 h tenure protection
unhealthyGateRedPct: 50      // H3
nearHaltUnrealizedPct: 60    // H4, % of maxUnrealizedLossQuote
unhealthyPersistHours: 12    // R1
minScoreImprovement: 2.0     // R2
dwellDays: 5                 // R3
maxRotationsPer30d: 2        // R4
maxRotateInventoryQuote: 5   // R5 (USDT at cost)
escalateAfterHours: 72       // alert cadence gate when blocked
bankThresholdQuote: 20       // 11.8
```

### 11.12 Security and scope guarantees (restating Section 7 where it bites here)

- No new runtime dependencies. No inbound network surface. Market data from Binance
  endpoints only — no third-party rankings, feeds, or signals. No LLM anywhere in scan,
  health, or rotation logic.
- The engine still reads config at startup only. Rotation writes config exclusively inside
  the 11.7 state machine, with the engine stopped. No other runtime config mutation.
- Sections 2 (strategy) and 3 (gate/halts) are unmodified. Autopilot sits above them and
  is subordinate to them: halt beats rotate, always.

### 11.13 Testing requirements (extends Section 8)

- **Determinism**: stored snapshot → decision replay is identical (golden-file test).
- **Zigzag**: synthetic close sequences with known reversal counts, including flat books,
  monotone trends (0 reversals), and gap opens.
- **Anti-churn**: synthetic flapping health (11 h unhealthy / 1 h healthy cycles) MUST
  never rotate; budget and dwell tests with clock control.
- **Range derivation property test**: for a matrix of price magnitudes (0.000003 … 100 000)
  and tick sizes, every derived range passes full config validation or is ineligible.
- **Rotation chaos test** (extends the Section 8 chaos harness — the most important one
  here too): kill the process at every state of 11.7; restart; assert it resumes or halts
  loudly, and that the old pair's orders are never orphaned open while config points at
  the new pair.
- Banking ledger: threshold crossings, idempotence across restarts.

### 11.14 Promotion gates (extends Section 9 — do not skip)

| Stage | Environment | Duration | Pass criteria |
|---|---|---|---|
| A | Testnet | 2+ weeks | ≥ 2 human-approved rotations execute cleanly, including ≥ 1 chaos-killed mid-rotation and resumed; every scan decision reproducible from its snapshot |
| A | Live micro (with base-bot Phase 3) | 4+ weeks | Scan advice reviewed by human against reality weekly; zero rotation-procedure faults |
| B | Testnet | 2+ weeks | Autopilot rotates ≤ budget with zero reconcile mismatches; every decision replayed from snapshots matches |
| B | Live micro | Separate discussion | Only after all of the above. Not part of this build |

### 11.15 Build order (extends Section 10)

11. `scanner.ts` — universe, eligibility, zigzag, score, range derivation (+ tests).
12. `health.ts` — H1–H4 from DB + klines (+ tests).
13. `scan` CLI wiring; `scans` table in `state.ts`; heartbeat in engine.
14. `rotate.ts` — 11.7 state machine reusing flatten/reconcile (+ rotation chaos test).
15. `bank` ledger + report/dashboard lines.
16. `autopilot.ts` — Stage B scheduler behind `autopilotEnabled` (+ anti-churn tests).

Each step compiles clean under `strict` and its tests pass before moving on. Stage B code
(step 16) is not started until Stage A's testnet gate (11.14) has passed.

### 11.16 Explicit non-goals

Concurrent multi-pair trading (a future section, not this one); any leverage, margin, or
futures; any taker orders; any price prediction, ML, or LLM decision-making; remote
control of rotation (Telegram stays outbound-only); reducing any Section 3 protection to
make rotation easier.
