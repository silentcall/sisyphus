# Sisyphus — Build Specification

**Purpose of this document**: This is the single source of truth for building Sisyphus. It is written to be executed by Claude Code phase by phase. Do not skip phases. Each phase has acceptance criteria that must pass before the next phase begins.

---

## 1. Project intent and honest framing

Sisyphus is a self-hosted automated grid trading bot for **Binance Spot**, running on the owner's PC.

- **Primary goal**: validation and learning — prove the engine is correct, safe, and survivable unattended.
- **Secondary goal**: capture small net-of-fee profits from price oscillation, at small configurable order sizes (~10 USDT per order).
- **Explicit non-goal**: this is NOT a guaranteed income system. Grid trading harvests volatility and loses in strong trends. All "intelligence" below is deterministic risk gating, not prediction. Never add martingale / double-down-on-loss logic under any circumstances.
- **Scaling rule**: capital is only increased after the validation gates in Section 9 pass. Never before.

## 2. Strategy specification (LOCKED — do not redesign)

**Fee-aware static-range grid, maker-only, with a two-layer regime gate.**

- Single symbol per bot instance. Default: `BTCUSDT`. Spot only. No margin, no futures, no leverage.
- A ladder of `numGrids + 1` price levels evenly spaced between `lowerBound` and `upperBound`.
- Cold start: place limit **buys** at every level strictly below current price. No sells at start (never sell base inventory the bot didn't buy).
- **Replace-on-fill state machine** (the entire engine):
  - BUY filled at level `i` → immediately place SELL of the same filled quantity at level `i+1`, linked as a pair.
  - SELL filled at level `i` → cycle complete: record realized PnL (using **actual fees from the fill report**, not assumed fees), then place a fresh BUY at level `i-1`.
- **Order type: `LIMIT_MAKER` only.** This guarantees maker-only economics and doubles as self-trade prevention (exchange rejects an order that would immediately match — including against our own resting orders). Never fall back to MARKET orders.
- Partial fills: pair the **cumulative filled quantity**, not order quantity. Only spawn the paired order when the order reaches `FILLED`; on `CANCELED` after partial fill, pair whatever quantity actually filled.
- Fee-aware spacing invariant (startup hard check): grid step % ≥ `minSpacingFeeMultiple` (default 4) × round-trip fee %. If violated, refuse to start with an explanatory error.
- Recommend BNB fee discount to the user in README (0.075%/side vs 0.10%).

## 3. The "brain" — deterministic regime gate

### Layer 1 — Trade permission gate (blocks NEW orders only; existing orders rest)

Evaluated continuously from live 1m klines + bookTicker. ALL must be green to place new orders. Each red carries a human-readable reason string.

| Check            | Rule (defaults, all configurable)                                                   |
| ---------------- | ----------------------------------------------------------------------------------- |
| Volatility ratio | stdev of 1m log returns over last 30 min vs last 6 h baseline; RED if ratio > 3.0   |
| Spike cooldown   | any single 1m candle range ≥ 1.5% → RED for 15 min                                  |
| Spread anomaly   | current bid-ask spread > 3.0× its rolling median (liquidity withdrawal tell) → RED  |
| Trend filter     | EMA(200, 1m) slope over last hour; RED if abs slope > 0.8%/h (grids lose in trends) |
| Warm-up          | RED until baseline window has enough candles                                        |

> **Scope note**: Layer 1 blocks _new_ order placement only. The pre-placed buy ladder still rests on the book and can fill during a downtrend — this is inherent to grid trading (canceling resting orders would defeat the strategy). The trend filter prevents _re-arming_ into a trend; it does not prevent the first leg down. The unrealized-loss halt in Layer 2 is the backstop for sustained adverse fills.

### Layer 2 — Hard halts (cancel-all + stop + alert; manual restart required)

| Trigger                                                                                                                                               | Action                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Realized daily loss ≥ `maxDailyLossQuote`                                                                                                             | halt                                                                                                                                                                                                                                                                                                                                                        |
| Unrealized loss on bot-held inventory ≥ `maxUnrealizedLossQuote` (mark-to-market of base quantity the bot bought and still holds, vs its actual cost) | halt — cancel-all + stop, but **never** market-sell inventory to "get flat"; disposal after a halt is a manual decision                                                                                                                                                                                                                                     |
| Price closes outside [lowerBound, upperBound]                                                                                                         | halt (pause-buys-only mode is a config option)                                                                                                                                                                                                                                                                                                              |
| Market connection unresponsive > 10 s                                                                                                                 | halt — never trade blind. A _quiet_ market is not stale (bookTicker only emits on best-bid/ask changes; testnet is often silent for long stretches): past half the window the watchdog probes with a WebSocket ping, and a pong proves the last price is still current. Only a connection that sends nothing and answers nothing for the full window halts. |
| Reconciliation mismatch that can't be mechanically repaired                                                                                           | halt — never guess and continue                                                                                                                                                                                                                                                                                                                             |
| HTTP 418 from Binance                                                                                                                                 | halt — do NOT retry (extends the ban)                                                                                                                                                                                                                                                                                                                       |
| WebSocket reconnect failures beyond retry budget                                                                                                      | halt                                                                                                                                                                                                                                                                                                                                                        |

Every gate transition (green→red, red→green) and every halt is logged and pushed to Telegram.

**Do not put an LLM in the trade decision loop.** Deterministic, auditable rules only. (One exception, simulated money only: Amendment 2026-12-23b.) (An LLM-generated daily plain-English summary report is an acceptable optional later feature — reporting layer, never decision layer.)

## 4. Architecture and repo structure

Stack: **TypeScript, Node ≥ 20, ESM.** Terminal dashboard with **Ink** (React for CLI). SQLite via `better-sqlite3`. WebSockets via `ws`. **No third-party Binance wrapper library** — signed REST implemented directly with `node:crypto` HMAC-SHA256 (supply-chain risk reduction is deliberate).

```
gridbot/
├── BUILD_SPEC.md            # this file
├── README.md                # setup, key-creation security steps, run instructions
├── package.json             # pinned exact versions, lockfile committed
├── tsconfig.json            # ES2022, NodeNext, strict, jsx: react
├── .env.example             # BINANCE_API_KEY, BINANCE_API_SECRET,
│                            # TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
├── .gitignore               # .env, *.db, dist/, node_modules/ from commit one
└── src/
    ├── config.ts            # typed config + validation + fingerprint logging
    ├── binanceRest.ts       # signed REST, weight tracking, 429 backoff, 418 halt
    ├── binanceWs.ts         # market stream (kline_1m + bookTicker) and
    │                        # user data stream (WebSocket API signature subscription —
    │                        # listenKey endpoints were REMOVED by Binance, HTTP 410;
    │                        # auto-reconnect with backoff, staleness watchdog)
    ├── exchangeFilters.ts   # NOTIONAL / LOT_SIZE / PRICE_FILTER parse, round, validate
    ├── grid.ts              # levels, spacing math, deterministic clientOrderIds
    ├── regime.ts            # Layer-1 gate (vol ratio, spike cooldown, spread, EMA trend)
    ├── risk.ts              # Layer-2 hard halts, daily loss tracking
    ├── state.ts             # SQLite: orders, cycles (PnL), meta; WAL mode
    ├── reconcile.ts         # startup diff local DB vs exchange; repair or halt
    ├── engine.ts            # replace-on-fill state machine, event wiring
    ├── alerts.ts            # Telegram, outbound-only, failure never crashes engine
    ├── ui.tsx               # Ink dashboard
    ├── flatten.ts           # standalone kill switch: cancel ALL open orders and exit
    └── index.ts             # startup sequence and wiring
```

### Key mechanics that MUST be implemented as specified

**Client order IDs are deterministic and self-describing**: `g<generation>_<B|S>_L<level>_<suffix>`. After a crash, any order found on the exchange is instantly attributable to a grid level — reconciliation never guesses ownership.

**LIMIT_MAKER rejection handling (paired orders)**: when a paired order is rejected because it would immediately match (price has already moved past the intended level — e.g. a BUY fills at level `i` and price spikes above `i+1` before the paired SELL is placed), apply this deterministic repricing rule:

1. Reprice to the **nearest unoccupied grid level in the favorable direction**: for a SELL, the nearest level strictly above the current best ask; for a BUY, the nearest level strictly below the current best bid. This preserves maker-only economics and never reduces the pair's profit (the sell moves up, the buy moves down — both strictly better than intended).
2. If that placement is also rejected (price raced again), retry step 1 with short backoff up to 5 attempts.
3. If no placeable level exists inside `[lowerBound, upperBound]`, or attempts are exhausted, hold the pairing in DB state `PENDING_PAIR` (quantity + cost basis preserved) and retry on each price tick; alert via Telegram if still unplaced after 5 minutes. Note that price outside the range triggers the Layer-2 range-exit halt independently.
4. **Never** fall back to a taker or MARKET order to force the pairing. Every reprice is logged with intended level, actual level, and reason.

**Write-ahead ordering**: record an order in SQLite with status `PENDING_NEW` _before_ the API call; update from the response and from executionReports. This makes crash windows detectable.

**Startup sequence (index.ts), in this exact order**:

1. Load credentials from env (never from files in repo; never log them).
2. Validate config; log config fingerprint hash; refuse to start on any validation error.
3. Fetch `exchangeInfo`; parse filters; verify `quotePerOrder` ≥ ~1.5× symbol minNotional.
4. Verify current price is inside the grid range with margin; refuse to start otherwise.
5. Seed regime gate with historical 1m klines (REST, one call).
6. **Reconcile** (see below). Halt on unrepairable mismatch.
7. Open WebSockets (market + user data). Start staleness watchdog.
8. Enter engine loop; place initial buys only when Layer-1 gate is green.

**Reconciliation (reconcile.ts)**:

- Pull open orders + recent trades from exchange; diff against local `PENDING_NEW/NEW/PARTIALLY_FILLED` rows.
- Orders on exchange not in DB but matching our clientOrderId scheme → adopt into DB.
- Orders in DB not on exchange → query final status via trades; close out rows; if a fill was missed, run the replace-on-fill logic retroactively.
- Anything that doesn't resolve mechanically → HARD HALT with a full diff report in the alert.

**Rate-limit compliance (ban avoidance)**:

- Architecture is WebSocket-first; REST is used only for startup, order placement/cancel, and reconciliation.
- Read `X-MBX-USED-WEIGHT-1M` on every REST response; expose on dashboard.
- 429 → exponential backoff honoring `Retry-After`, max 5 attempts. 418 → hard halt, never retry.
- User data stream: `userDataStream.subscribe.signature` on the WebSocket API
  (`wss://ws-api.../ws-api/v3`) — any key type incl. HMAC. The historical listenKey
  endpoints return HTTP 410 (removed by Binance). No keepalive exists; the server
  pings every 20 s (auto-ponged) and drops connections at 24 h (reconnect handles it).
  A rejected subscription is a hard halt — never trade blind on fills.

**Shadow mode** (`shadowMode: true`): full engine runs against LIVE market data but order placement is a no-op that logs the would-be order and simulates fills when price crosses the level. Used for Phase 2 validation. Must share ≥95% of code paths with real mode (only the final REST call is stubbed).

## 5. Configuration schema (defaults)

```ts
useTestnet: true          // live requires explicitly flipping this
shadowMode: false
symbol: "BTCUSDT"
lowerBound / upperBound   // set near current market at deploy time
numGrids: 10
quotePerOrder: 10         // USDT; hard-floored at 1.5x symbol minNotional
totalQuoteCapital: 120    // hard cap; startup fails if grids x size exceeds it
feePctPerSide: 0.001      // 0.00075 with BNB discount
minSpacingFeeMultiple: 4
volWindowMin: 30 / volBaselineMin: 360 / volRatioMax: 3.0
spikeCandlePct: 1.5 / spikeCooldownMin: 15
spreadMaxRatio: 3.0
emaPeriod: 200 / emaSlopeMaxPct: 0.8
pauseBuysOnRangeExit: false  // range exit: false = hard halt, true = pause new buys only
maxDailyLossQuote: 25
maxUnrealizedLossQuote: 30 // mark-to-market loss on bot-held inventory; Layer-2 halt
staleDataHaltSec: 10
telegramEnabled: true
```

Config is read at startup only. No runtime mutation of live-trading flags.

## 6. Dashboard (ui.tsx, Ink)

Panels, plain language, sentence case:

- **Status**: TESTNET/LIVE/SHADOW badge, symbol, current price, position inside range (simple bar), API weight used.
- **Gate**: GREEN "Trading" or RED "Paused" with the exact reason strings from the regime gate (e.g. "spike cooldown: 12.3 min remaining").
- **Grid**: table of levels with resting order side/status per level.
- **Performance**: cycles completed today, realized PnL today (net of actual fees), all-time cycles and PnL, **unrealized PnL on bot-held inventory (mark-to-market vs actual cost, with distance to `maxUnrealizedLossQuote`)**.
- **Events**: last ~10 events (fills, gate transitions, backoffs, alerts).
- **Keys**: `k` = kill switch (cancel all open orders, halt, confirm with a second `k` within 3 s). `q` = quit UI (engine keeps running is NOT allowed — quit means graceful shutdown leaving resting orders, clearly stated on screen).

`npm run flatten` must work standalone even if the main process is dead.

## 7. Security requirements (non-negotiable)

- API key: **spot trading only, withdrawals disabled, IP-whitelisted**. README must walk through this at key creation.
- Credentials only via environment variables. `.env` in `.gitignore` from the first commit. Never logged, never in the DB, never in error messages.
- Dependencies: exactly-pinned versions, lockfile committed, only the four runtime deps listed (`better-sqlite3`, `ink`, `react`, `ws`). Run `npm audit` in CI/locally. No Binance wrapper libraries — typosquatted crypto packages are a real, active threat.
- **No inbound network surface**: no web server, no open ports, no remote commands. Telegram is outbound-only notifications. Remote control is explicitly out of scope.
- Market data trusted ONLY from Binance's own authenticated endpoints/streams. No third-party feeds, no webhooks, no signal inputs.
- Accidental key commit = revoke and rotate immediately (not just history rewrite).

## 8. Testing requirements

- Unit tests (node:test is fine): filter rounding edge cases (qty rounding under minNotional), grid level math, fee-spacing validation, clientOrderId parse round-trip, regime gate transitions with synthetic candle sequences (calm → spike → cooldown → recovery), PnL math with partial fills, paired-order rejection repricing (synthetic price-jump scenarios: sell repriced up, buy repriced down, no placeable level → `PENDING_PAIR`), unrealized-loss halt trigger math.
- Chaos test script: kill the process at random points during simulated fills; restart; assert reconciliation restores a consistent state or halts loudly. This is the most important test in the project.

## 9. Validation phases — promotion gates (do not skip)

| Phase | Environment                                         | Duration  | Pass criteria                                                                                                                                                                                                                                   |
| ----- | --------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | **Binance Spot Testnet** (`testnet.binance.vision`) | 1–2 weeks | Full order lifecycle works; filters never rejected; ≥10 deliberate kill/restart cycles reconcile cleanly; kill switch and all halt paths fire and alert correctly. Note: testnet fills are fake-liquidity — this validates code, not economics. |
| 2     | **Shadow mode on LIVE data**                        | 1 week    | Realistic fill-frequency and gate statistics collected; gate goes red during at least one genuinely volatile period and reasons make sense.                                                                                                     |
| 3     | **Live micro** ($10 orders, ≤$120 total)            | 4+ weeks  | Zero reconciliation mismatches; halts behave during ≥1 volatile event; net PnL after actual fees tracked and honest (positive not required to pass — _correct accounting_ is what's being validated).                                           |
| 4     | Scaling discussion                                  | —         | Only after 1–3 pass. Separate decision, not part of this build.                                                                                                                                                                                 |

## 10. Build order for Claude Code

1. Scaffold: package.json (pinned), tsconfig, .gitignore, .env.example, README skeleton.
2. `config.ts` + validation tests.
3. `binanceRest.ts` (signing, weight, backoff/halt) + `exchangeFilters.ts` + tests.
4. `grid.ts` + `regime.ts` + tests (synthetic candles).
5. `state.ts` + `reconcile.ts` + chaos test.
6. `binanceWs.ts` (streams, keepalive, reconnect, staleness watchdog).
7. `engine.ts` (replace-on-fill) + `risk.ts` + `alerts.ts`.
8. `flatten.ts` kill switch.
9. `ui.tsx` dashboard.
10. `index.ts` wiring; end-to-end run on testnet.

Each step compiles clean under `strict` and its tests pass before moving on.

## 11. Autopilot — pair selection and rotation

### 11.1 Intent and honest framing

Autopilot decides **where** the Section-2 strategy runs. It never decides **how** to trade —
Section 2 stays LOCKED. It is a deterministic analyst that (a) ranks pairs by _measured recent
oscillation_, (b) judges whether the pair currently traded has gone stale, and (c) executes the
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

| Term                    | Definition                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sMin`                  | Fee-viable minimum grid step, as a fraction: `minSpacingFeeMultiple × 2 × feePctPerSide` (today: 4 × 0.2% = 0.8%)                                                                                                                                                                                                 |
| Scan window             | The most recent 1440 closed 1m klines (24 h) from Binance REST, two calls of 720                                                                                                                                                                                                                                  |
| Liveness                | Fraction of candles in the scan window whose close differs from the previous close. Detects dead testnet/illiquid books                                                                                                                                                                                           |
| Zigzag reversals `Z(s)` | Walk closes keeping an anchor and a direction. A move of ≥ `s` from the anchor against the current direction ends the leg: count one reversal if a prior leg existed, flip direction, re-anchor. A move extending the current direction re-anchors without counting. `Z(sMin)` over the window, scaled to per-24h |
| Opportunity score `O`   | `Z(sMin) × liveness`. Higher = more fee-viable oscillation on a book that actually trades. Ties break by lower median spread, then higher 24h quote volume                                                                                                                                                        |
| Median spread           | Median of (ask−bid)/mid over ≥ 60 bookTicker samples taken during the scan (or the single REST bookTicker reading ×1, flagged `lowConfidence`, when scanning many symbols)                                                                                                                                        |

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

| #   | Signal            | Rule (defaults; all configurable)                                                                                   |
| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| H1  | Out of range      | Price outside `[lowerBound, upperBound]` for > 33% of the last 24 h of 1m closes                                    |
| H2  | Cycle starvation  | < 0.5 cycles/day averaged over the trailing 72 h, AND the pair has ≥ 72 h tenure (fresh deployments are not judged) |
| H3  | Gate mostly red   | Layer-1 gate red > 50% of the last 24 h (from gate transition events)                                               |
| H4  | Chronic near-halt | Unrealized loss ≥ 60% of `maxUnrealizedLossQuote` sustained for 12 h                                                |

Health is an _input to rotation_, never an order action. Layer-2 halts (Section 3) always
dominate: a halted bot never rotates, and rotation never restarts a halted bot — the
manual-restart-after-halt rule survives unchanged.

### 11.6 Rotation rule — hysteresis is the entire point

Rotate only when **ALL** of the following hold (evaluated on persisted state, logged individually):

- **R1 — persistence**: incumbent unhealthy continuously for ≥ `unhealthyPersistHours` (24 h).
  The asymmetry is deliberate: waiting a day on a dead pair costs pennies; rotating into a
  12-hour whipsaw that mean-reverts costs a realized range plus dwell-lock on the new pair.
- **R2 — clear improvement**: best eligible candidate's score ≥ `minScoreImprovement` (2.0×)
  the incumbent's current score, **with the incumbent's score floored at 1.0 reversal/day
  for the ratio** — a fully dead incumbent (score 0) must still be beaten by a candidate
  showing real measured oscillation. Rotate toward evidence, never merely away from nothing.
- **R3 — dwell**: ≥ `dwellDays` (5) since the last rotation. A range needs time to pay for itself.
- **R4 — budget**: fewer than `maxRotationsPer30d` (2) rotations in the trailing 30 days.
  **Binds Stage B (automatic) only**: a manual `npm run rotate` is logged and counted but
  never blocked — the machine gets a leash, the human keeps judgment.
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
(default 10 — small on purpose, so the ritual fires often enough at micro capital to become
muscle memory before real money is at stake), append a row to a `bank` ledger table and
alert: "banked +10.00 — move it out of the exchange account." Banking is an **accounting entry and a nudge**, deliberately not a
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

**Precondition: Stage B requires `pauseBuysOnRangeExit: true`.** In hard-halt mode a range
exit halts the bot before H1 can ever accumulate evidence, and a halted bot never rotates —
autopilot degrades to advisor-only. In pause-buys mode the bot stays alive, resting sells
keep working, no new buys are placed, and H1 measures the exit honestly. The Layer-2 loss
halts protect identically in both modes.

`autopilotEnabled: true` starts an in-process scheduler (no new process, no inbound surface):
scan every `scanIntervalHours` (6), evaluate 11.5–11.6, execute 11.7 when all rules pass.
Every decision — including every "stay" — is logged as an event with its snapshot id; every
rotation and escalation is Telegram-alerted. Stage B on LIVE additionally requires the
Section 9 Phase 3 gate to have passed for the base bot.

### 11.11 Config additions (defaults)

```ts
// Autopilot (Section 11). All windows in hours unless noted.
autopilotEnabled: false; // Stage B master switch; Stage A commands always available
scanIntervalHours: 6;
universeTop: 40; // symbols scanned in depth, by 24h quote volume
minQuoteVolume24h: 20_000_000; // LIVE eligibility floor (USDT); testnet uses liveness ≥ 0.5
excludedBases: ["USDC", "TUSD", "FDUSD", "USDP", "EUR", "AEUR", "WBTC", "WBETH", "BNSOL", "PAXG", "XAUT"];
unhealthyOutOfRangePct: 33; // H1
starvationCyclesPerDay: 0.5; // H2, with 72 h tenure protection
unhealthyGateRedPct: 50; // H3
nearHaltUnrealizedPct: 60; // H4, % of maxUnrealizedLossQuote
unhealthyPersistHours: 24; // R1
minScoreImprovement: 2.0; // R2
dwellDays: 5; // R3
maxRotationsPer30d: 2; // R4
maxRotateInventoryQuote: 5; // R5 (USDT at cost)
escalateAfterHours: 72; // alert cadence gate when blocked
bankThresholdQuote: 10; // 11.8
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

| Stage | Environment                        | Duration            | Pass criteria                                                                                                                                         |
| ----- | ---------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | Testnet                            | 2+ weeks            | ≥ 2 human-approved rotations execute cleanly, including ≥ 1 chaos-killed mid-rotation and resumed; every scan decision reproducible from its snapshot |
| A     | Live micro (with base-bot Phase 3) | 4+ weeks            | Scan advice reviewed by human against reality weekly; zero rotation-procedure faults                                                                  |
| B     | Testnet                            | 2+ weeks            | Autopilot rotates ≤ budget with zero reconcile mismatches; every decision replayed from snapshots matches                                             |
| B     | Live micro                         | Separate discussion | Only after all of the above. Not part of this build                                                                                                   |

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

---

# GridBot v2 (Sections 12–16) — merged from UPGRADE_SPEC.md 2026-07-18

Approved and merged per the Section-11 workflow. Section 13.4 amends 11.16's
multi-pair non-goal (gated on G3); everything else in 11.16 stands.

## 12.0 Where we actually are (evidence, 2026-07-16)

Every claim below is queryable from `gridbot.db`:

| Fact                        | Value                                                             |
| --------------------------- | ----------------------------------------------------------------- |
| Completed cycles (all time) | 15 over ~3 days (2026-07-13 → 07-15)                              |
| Gross realized PnL          | +1.2697 USDT, avg 0.0846/cycle                                    |
| Cycle rate                  | ~5/day on AVAXUSDT, step ≈ 0.84%                                  |
| Fees paid                   | **0.0000 — testnet charges nothing**                              |
| Halts                       | 7 (all infrastructure: stale data, ws), zero reconcile mismatches |
| Rotations executed          | 1 (ETH→AVAX, 2026-07-12), procedure clean                         |
| Autopilot                   | Stage A live; Stage B gated behind the 2-week 11.14 gate          |

**The professional read**: the _engine_ is validated-in-progress; the _economics_ are
completely unvalidated. Extrapolating testnet numbers (0.32 USDT/day on 120 USDT ≈ 97%/yr)
is fantasy for three reasons: (1) zero fees — live fees take ~25% of gross at our 4×
spacing rule; (2) testnet fill liquidity is fake — live fill frequency will differ, usually
downward; (3) three calm days contain zero trend events, and trends are where grids lose.
**The highest-expected-value "strategy upgrade" available today is not a new strategy —
it is finishing Phases 2–3 of Section 9 so we get real fee-paid data.** Every section
below is sequenced after, or in parallel with, that.

### What a professional trader would say about this system

Grid trading has no predictive edge and never will. Its realistic income sources, in
order of controllability:

1. **Fee efficiency** — the only line item we control 100%. At 0.1%/side, fees are 25%
   of gross per cycle. BNB discount cuts that to ~19%. Zero-maker-fee pairs cut it to ~0
   and collapse `sMin`, multiplying viable cycle count. This is the biggest lever.
2. **Time-in-productive-regime** — Section 11 already attacks this (rotation). v2 extends
   it: re-ranging in place, and eventually 2–3 concurrent pairs to diversify regime risk.
3. **Spacing efficiency** — step size is currently derived from a 24h high-low heuristic.
   The optimal step maximizes `cycles(s) × (s − roundTripFee)`, and we already have the
   zigzag machinery to measure `cycles(s)` empirically. Pure math, no prediction.
4. **Not losing** — the strategy's whole downside is trend inventory. We do not fight it
   with prediction (LOCKED, and correctly so); we fight it with measurement, capped
   exposure, and honest accounting. No change to Section 2 or 3 is proposed.

What we will NOT do, restated: no martingale, no taker orders, no leverage, no
prediction/ML/LLM in any decision loop, no unlocking Section 2. All v2 features tune
**parameters** (step, range, symbol, capital split) via deterministic replayable rules;
the replace-on-fill machine itself is untouched.

---

## 12. Measurement and the paper lab (build first — everything else depends on it)

You cannot improve what you cannot compare. Two deliverables:

### 12.1 Performance ledger (extends report.ts + state.ts)

New derived metrics, computed from existing tables, shown in `npm run report` and
persisted daily to a `daily_stats` table (one row per day per generation):

- **Net-of-fee PnL** split: gross, fees, net (already per-cycle; aggregate daily).
- **Cycle economics**: cycles/day, median time-to-complete per cycle, median
  time-buy-resting-before-fill (fill latency tells us if our levels are competitive).
- **Regime accounting**: % of day gate-red by reason, % of day price out of range,
  % of capital deployed as inventory (time-weighted).
- **Capture ratio**: cycles completed ÷ zigzag reversals `Z(step)` actually available
  that day (from the scanner's own math on that day's klines). This is THE grid KPI:
  it separates "market gave nothing" from "market gave 12 reversals and we caught 4".
- **Inventory drawdown**: worst intraday mark-to-market on bot-held inventory.

### 12.2 Shadow lab — parallel parameter trials on live data

Shadow mode (Section 4) already runs the full engine against live data with stubbed
placement. The lab runs **N shadow instances with different configs simultaneously**
against the same live stream, each writing to its own SQLite file
(`gridbot.shadow.<label>.db`):

- `npm run lab -- --matrix lab.config.json` — array of config overrides
  (e.g. step multipliers 1.0×/1.5×/2.0× of `sMin`, different numGrids), one shadow
  engine per entry, one shared market WebSocket (fan-out internally; no extra
  connections, no API weight).
- Runs alongside the real bot; read-only wrt exchange. Daily report table compares
  net PnL, cycles, capture ratio per variant.
- **Decision rule, stated in advance** (no p-hacking): a variant must beat the
  incumbent config's net PnL over ≥ 14 days AND ≥ 30 completed cycles before its
  parameters are adopted, and adoption is a manual config change (Stage-A style).
- Honest caveat, documented in README: shadow fills are simulated by price-cross;
  they ignore queue position, so shadow slightly overstates fill rates uniformly
  across variants. Valid for _comparing_ variants, weak for absolute projection.

### 12.3 Backtester (offline replay)

Same engine-in-shadow, fed historical 1m klines from REST (or cached CSV) instead of
the live stream, at full speed. Purpose: sweep step sizes and range widths over months
of history per symbol, including trend periods testnet never showed us. Output: the
same daily_stats schema, tagged `backtest`. Zero new dependencies (klines via existing
`binanceRest.ts`). Explicitly labeled in every report: backtest fills are optimistic;
use for ranking parameters, never for projecting income.

## 13. Strategy-parameter upgrades (deterministic, replayable, Section 2 untouched)

### 13.1 Fee-tier attack (biggest lever, smallest code)

- README + startup check: warn loudly at startup if BNB fee discount is not active
  (detectable from the actual fee asset on the first live fill; until then, from
  config `feePctPerSide` vs 0.00075).
- **Zero-maker-fee pair support**: Binance periodically runs 0-fee maker promos
  (historically FDUSD-quoted pairs). Support a configurable quote asset (currently
  hardcoded USDT in scanner eligibility) and a per-symbol `feePctPerSide` override.
  When round-trip fee is 0, `sMin` from the Section-11 formula collapses to 0 — so add
  an **absolute spacing floor**: `stepPct ≥ max(feeFloor, minStepAbsPct)` with
  `minStepAbsPct` default 0.15% (below that, spread + tick noise eats the cycle;
  value to be re-derived from live spread data in the lab).
- Scanner scores fee-adjusted: `O = Z(sMin_symbol) × liveness` already uses `sMin`;
  make `sMin` per-symbol (fee-aware), so a 0-fee pair with modest oscillation can
  legitimately outrank a fee-paying pair with more.

### 13.2 Optimal step derivation (replaces the 24h high-low heuristic)

The scanner already computes zigzag reversals `Z(s)`. Extend it to evaluate a small
fixed grid of candidate steps `s ∈ {1.0, 1.25, 1.5, 2.0, 2.5, 3.0} × sMin` and pick
`s* = argmax Z(s) × (s − roundTripFeePct)` — expected net capture per unit capital,
measured, not predicted. Use `s*` in range derivation (11.4) instead of
`(H−L)/m/numGrids`. Deterministic, persisted in the scan snapshot, golden-file tested
like everything else. This is the single most professional quantitative upgrade
available: it converts our existing measurement into sizing.

### 13.3 Re-range in place ("rotation to yourself")

Observed problem class: symbol is fine, range went stale (price drifted but no trend).
Today that requires a full rotation decision. Add `RERANGE` as a rotation-plan type:
identical 11.7 state machine (stop → flatten → reconcile → reconfigure → resume), same
symbol, new bounds from 11.4/13.2. Governance mirrors Section 11 but cheaper thresholds
because we keep the symbol's economics knowledge:

- Trigger (advisor prints it; Stage B may execute it): H1 out-of-range signal ≥ its
  threshold AND trend filter green (we re-range into oscillation, never into a trend)
  AND R5/R6 (inventory ≤ cap, sane state) AND ≥ `rerangeDwellHours` (48) since last
  re-range. Counts against a separate budget `maxRerangesPer30d` (default 4).
- Never re-ranges while any Layer-2 halt condition is near (unrealized loss ≥ 40% of
  max): a drifted range with heavy inventory is a _trend_ symptom; re-ranging would
  crystallize the loss pattern martingale-style thinking pretends to fix. Wait or halt.

**Amendment 2026-08-01 — RR5 is an exitability test, not an inventory cap.**
As originally written, RR5 reused R5's `maxRotateInventoryQuote`. That was
wrong, and a real run proved it: with `quotePerOrder` 50 against the default
cap of 5, a single unsold buy blocked every re-range permanently, and a
drifted LINKUSDT grid sat stranded for four days with the escape hatch
mathematically unreachable. Rotation and re-ranging guard opposite risks —
rotating strands inventory in an asset you are walking away from, so a tight
cap belongs there; re-ranging KEEPS the asset, and re-centring the range is
precisely how held inventory becomes sellable again. RR5 therefore becomes:
the target range's upper bound must be at or above the held inventory's
average cost. A range topping out below cost cannot sell what is held, so
re-ranging into one locks the position in rather than freeing it. Holding
inventory is no longer disqualifying by itself; being unable to exit it is.
RR6's near-halt guard above is unchanged and still governs the trend case.

### 13.4 Concurrent multi-pair (2–3 grids) — last, and only after live Phase 3

Portfolio effect, not more edge: 2–3 uncorrelated grids smooth the cycle income stream
and cut single-regime risk. Explicitly out of 11.16's non-goals, so this _amends_ that
section when merged. Prerequisites: Section 9 Phase 3 passed on one pair, Stage B
passed on testnet, and the paper lab (12.2) proving the second pair's params first.

- One process, N engine instances, one market WS (multiplexed streams — already how
  Binance streams work), one user-data WS (fills route by symbol), per-symbol DB
  namespacing via a `symbol` column on orders/cycles/meta-per-instance (schema
  migration, chaos-tested like everything).
- **Capital is partitioned, never shared**: `totalQuoteCapital` split by explicit
  per-instance allocation; sum ≤ total; a halted instance's capital is NOT
  redeployed to survivors (that's drawdown-chasing — same family as martingale).
- Layer-2 halts stay per-instance, plus one **global kill**: aggregate realized daily
  loss across instances ≥ `maxDailyLossQuoteGlobal` halts everything.
- Correlation floor in the scanner: candidate's 24h 1m-return correlation with every
  running pair ≤ `maxPairCorrelation` (default 0.7) — two grids on BTC-beta clones is
  one grid with extra steps.

## 14. Capital and promotion plan (the money part, honestly)

Sequenced gates. Each gate is the existing Section 9/11.14 machinery — this section
only adds the capital schedule on top:

| Gate                | What must be true                                                                                       | Then                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1 (now → ~2 weeks) | Section 9 Phase 1 + 11.14 Stage A testnet pass                                                          | Start Phase 2 shadow-on-live **and the 12.2 lab at the same time** — same infrastructure, zero extra risk                                                                                   |
| G2                  | Phase 2 pass; lab has ≥ 14 days of variant data                                                         | Live micro (Phase 3): 120 USDT, params chosen by lab evidence, BNB discount on, fee-asset verified on first fill                                                                            |
| G3                  | Phase 3 pass (4+ wks, zero reconcile faults, ≥ 1 volatile event survived, honest net-of-fee accounting) | Scale to 500 USDT on the same single pair. Nothing else changes. Expectation set in writing: at realistic capture, single-digit USDT/month — we are buying _data and proof_, not income yet |
| G4                  | 8+ wks live, capture ratio ≥ 0.5, max drawdown within Layer-2 budget, banking ritual exercised ≥ 3×     | Multi-pair (13.4) with 2 pairs, 1000–2000 USDT total. This is the first configuration where the income is worth the electricity                                                             |
| G5                  | —                                                                                                       | Separate discussion, per Section 9 Phase 4. Not specified here on purpose                                                                                                                   |

Standing rules, unchanged and restated: bank ledger fires every +10 net; banked money
never re-enters `totalQuoteCapital`; scaling only ever moves one gate at a time; any
reconcile mismatch or unexplained accounting gap at any gate resets that gate's clock.

## 15. Build order (extends Section 10/11.15; each step strict-clean + tested)

17. `daily_stats` table + report metrics incl. capture ratio (12.1).
18. Shadow lab multiplexer + `npm run lab` + comparison report (12.2).
19. Backtester feed (historical klines → shadow engine) (12.3).
20. Per-symbol fee/quote support + absolute spacing floor + fee-aware scanner (13.1).
21. Optimal-step `s*` in scanner + range derivation (13.2), golden-file tests.
22. `RERANGE` plan type in rotate.ts + advisor wiring + chaos tests (13.3).
23. Multi-instance engine + schema migration + global kill (13.4) — **gated on G3;
    do not start earlier.**

Steps 17–19 are safe to build during the current testnet soak (read-only / shadow).
Steps 20–21 land before G2 so the live-micro deployment uses them. Step 22 after
Stage B testnet. Step 23 is deliberately last.

## 16. Non-goals (v2)

Everything in 11.16 that isn't explicitly amended here, plus: no dynamic grids that
move orders without the full stop-flatten-reconcile cycle (order state must never
drift from DB state); no cross-instance capital rebalancing; no "recovery mode" after
losses of any kind; no fee-promo chasing that violates the liquidity floors (a 0-fee
pair still needs real volume); no reduction of any existing gate, halt, or budget to
make any v2 feature fire more often.

---

# v2.1 — Hardening and go-live (Section 17, added 2026-07-19)

## 17.0 Where we actually are

Everything buildable is built: base engine (steps 1–10), autopilot Stages A+B
(11–16), and the entire v2 measurement/parameter layer (17–22: daily ledger,
shadow lab, backtester, fee lever, optimal step s*, RERANGE). Step 23
(multi-pair) stays gated on G3 and is NOT part of this section. A 6-finding
critical/high correctness review is fixed and verified; four medium findings
remain open as GitHub issues #1, #2, #3, #5.

**The honest read**: there are no more strategy features worth building before
real-money validation. Every remaining item below exists to make going live
_safe and measurable_, not to add capability. The temptation to keep adding
features instead of finishing validation is itself a risk — this section is
deliberately short and closable.

## 17.1 Go-live blockers (must land before Phase 3 live micro)

24. **Chaos-test harness** (`npm run chaos-drill`): scripted deliberate
    kill/restart drills against the running testnet bot — SIGKILL mid-order,
    mid-reconcile, mid-rotation, mid-rerange — each followed by an automatic
    restart + reconcile assertion, results appended to the events table as
    auditable evidence. Exists to satisfy Phase 1's "≥10 deliberate
    kill/restart cycles reconcile cleanly" with a repeatable procedure instead
    of ad-hoc terminal kills. Acceptance: 10 green drills across all four kill
    windows on testnet.
25. **Fee idempotency + BNB commission conversion** (issue #1 + the README
    known-limitation, merged into one step because both touch the same fee
    path): persist Binance trade IDs, key processed fills by
    (symbol, orderId, tradeId), apply quantity/fee deltas only for unseen
    fills; convert BNB-denominated commissions to quote using the
    executionReport's own price context so PnL stops being overstated the
    moment the BNB discount goes live. Acceptance: duplicate-fill tests
    asserting fee totals; a BNB-commission fill test showing correct net PnL.
    This step is a hard blocker: Phase 3's pass criterion is _honest
    accounting_, and both defects corrupt exactly that.
26. **Reconcile strictness for unknown statuses** (issue #2): an unrecognized
    exchange order status goes to `report.unresolved` and refuses startup —
    never silently mapped to EXPIRED. Small, cheap, closes a
    guess-under-uncertainty hole in the one place the spec forbids guessing.

## 17.2 Should land before Stage B runs unattended for weeks (not Phase-3 blockers)

27. **Sparse-scan gap tolerance for R1** (issue #3): break the
    continuous-unhealthy streak when consecutive incumbent scans are more than
    `1.5 × scanIntervalHours` apart — downtime must never masquerade as
    persistence evidence.
28. **Scanner networking hardening** (issue #5): timeouts, bounded retries
    with jitter, 429 handling, reuse of the shared REST client's weight
    tracking, cache the incumbent kline fetch. Matters more on LIVE endpoints
    (real rate-limit consequences) than it ever did on testnet.

## 17.3 Design notes recorded for later (no build now)

- **13.4 multi-pair, when G3 unlocks it**: use ONE multiplexed market
  WebSocket carrying all symbols' streams with live pair add/remove, not N
  connections (finding from the 2026-07-19 OctoBot architecture study;
  connection count and API weight both argue for it).
- **Martingale/DCA, permanently**: re-proposed and re-refused 2026-07-19 with
  the full risk-of-ruin argument on record. RERANGE (13.3) is this project's
  answer to "idle capital in a drawdown". Any future "DCA mode" proposal is
  Section-2-locked regardless of framing. (One exception, for the trend trader's
  bots only: item 5 of Amendment 2026-12-25c.)

## 17.4 The go-live sequence itself (operations, not code)

In order, no skipping, per Section 9: (a) restart the bot onto the recentered
range; (b) run step 24's drills to close Phase 1; (c) one full week of shadow
mode on LIVE data (Phase 2) with the gate observed going red at least once for
sensible reasons; (d) enable the BNB fee discount ON THE ACCOUNT and verify
`feePctPerSide: 0.00075` against the first live fill's commission asset;
(e) create the live API key exactly per README (spot-only, withdrawals
disabled, IP-whitelisted); (f) Phase 3 live micro at $10 orders / ≤$120 total
for 4+ weeks — the money is buying data and proof, not income. Scaling past
that is Section 14's G3 discussion and nothing in this section prejudges it.

## 17.5 Non-goals (v2.1)

Everything in 11.16 and 16. Plus: no new strategy parameters, no new
indicators, no UI expansion, no dependency additions. This section closes; it
does not sprawl.

---

# Maturity model and long-horizon roadmap (Section 18, added 2026-07-19)

## 18.0 What maturity means here

A mature Sisyphus is **boring**: measured, verified, survivable, and sized
correctly. Maturity is not more features or a cleverer strategy — Section 2
stays locked forever. It is the progressive replacement of _assumptions_ with
_evidence_, and of _attention_ with _procedure_. The end state is a small,
diversified, fully-instrumented volatility harvester whose operator checks a
report, not a screen.

**The trader's honest ceiling, stated up front so no phase pretends
otherwise**: this design harvests oscillation with capped downside. Its
realistic mature yield is single-digit percent per month on deployed capital
in favorable regimes, with drawdowns of comparable size in hostile ones.
Anyone needing more than that needs a different instrument, not a hotter
Sisyphus. "High risk, high return" is available here through exactly two
levers — more capital and more concurrent pairs on a PROVEN process — and
never through weaker brakes, tighter-than-fee-viable steps, or added leverage.

## 18.1 The maturity ladder

Each level has entry criteria that are MEASURABLE from the bot's own tables.
Moving up is a deliberate decision reviewed against them; moving down
(de-risking) is always allowed without ceremony.

| Level | Name          | Entry criteria (all required)                                                                                                                                                                                      | Capital envelope                                                                     |
| ----- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| M0    | Code-complete | Where we are: steps 1–22 built, 270 tests, testnet                                                                                                                                                                 | testnet only                                                                         |
| M1    | Validated     | Section 9 Phases 1–3 passed: 10 green chaos drills; shadow week with ≥1 sensible gate-red; 4+ weeks live micro, ZERO reconcile faults, honest net-of-fee accounting through ≥1 volatile event                      | $120                                                                                 |
| M2    | Operational   | 8+ weeks live total; capture ratio ≥ 0.5 sustained over 4 weeks; max drawdown stayed within the Layer-2 budget; banking ritual exercised ≥ 3×; ≥ 1 trend survived (halted or paused correctly, resumed profitably) | $500, one pair                                                                       |
| M3    | Portfolio     | Step 23 built AND M2 held for 8 more weeks; 2–3 pairs with correlation ≤ 0.7, partitioned capital, global kill tested; per-pair capture ≥ 0.4                                                                      | $1,000–2,000 total                                                                   |
| M4    | Steady state  | M3 held two full quarters incl. ≥ 1 broad-market drawdown; quarterly review cadence in place; all parameter changes evidence-gated for 6+ months                                                                   | Reviewed quarterly; growth only from banked profits ("the house's money" rule below) |

**The house's-money rule (M4)**: past M3, capital additions come only from the
banked-profit ledger, never fresh deposits. The system earns its own growth or
it doesn't grow. This is the balance point between "high return" ambition and
survivability: exposure compounds only on proof.

## 18.2 The risk dial — what may vary, what never does

Risk posture is a legitimate choice. It is expressed ONLY through these
levers, in descending order of effect:

1. **Capital deployed** (`totalQuoteCapital`) — the primary dial. Hard rule:
   never more than the operator can lose entirely; suggested ceiling 5% of
   liquid net worth even at M4.
2. **Pair count and volatility tolerance** — more pairs (M3+) and admitting
   higher-oscillation candidates (scanner score floors) raise both cycle
   income and inventory drawdown proportionally.
3. **Step tightness** — bounded below by the fee floor and `minStepAbsPct`,
   chosen by measured s*, never by appetite.
4. **Re-range/rotation aggressiveness** — dwell times and budgets may be tuned
   ±50% from defaults WITH lab evidence (12.2 decision rule), no further.

**Invariant, at every level**: per-dollar protections scale WITH capital, never
against it. `maxDailyLossQuote` and `maxUnrealizedLossQuote` stay a constant
fraction of deployed capital (defaults: ~20% and ~25% of `totalQuoteCapital`)
as capital grows. Raising capital 4× raises the halt thresholds 4× — and
nothing else. A "bold" posture with weakened brakes is not bold; it is
mislabeled martingale-adjacent thinking and is Section-2-locked out.

## 18.3 KPIs that gate maturity decisions (all already measured)

- **Capture ratio** (daily ledger): cycles ÷ reversals offered. The skill KPI.
- **Net yield on deployed capital**, net of real fees, per 30 days. The money KPI.
- **Drawdown budget utilization**: worst inventory mark-to-market ÷ Layer-2
  limit. The survival KPI — sustained readings > 60% argue for de-risking one
  level regardless of yield.
- **Reconcile faults**: always zero. Any nonzero reading freezes maturity
  progression until root-caused (Section 14's "resets that gate's clock").
- **Halt count by cause** per 30 days: infra halts argue for ops work; risk
  halts argue the regime filter is earning its keep; zero halts across a
  volatile month argues the thresholds are too loose to be tested.

## 18.4 Cadence and change control at maturity

- **Weekly** (M1–M2): read the daily ledger; act only via existing procedures.
- **Monthly**: compare lab variants; adopt parameter changes only through the
  12.2 decision rule (≥14 days AND ≥30 cycles of superiority).
- **Quarterly** (M3+): full review — KPIs vs this section's criteria,
  dependency/security audit, one deliberate chaos drill to keep the recovery
  path honest, banking sweep.
- **Spec changes**: same workflow that built this document — draft, argue,
  merge. Locked sections (2, 3) require the standing refusal reasoning in
  17.3 to be re-read and rebutted in writing first. It has not been rebutted.

## 18.5 Non-goals, permanently

Everything in 11.16, 16, and 17.5, plus: no leverage, margin, futures, or
options — ever, at any maturity level; no yield targets or income promises in
any document or UI (measured results only); no capital additions to chase a
drawdown back to breakeven (that is martingale at the portfolio level); no
"mature enough to skip the review" — the cadence IS the maturity.

---

# Operational hardening and go-live execution (Section 19, added 2026-07-26)

## 19.0 Where we actually are

Steps 1–28 are built and committed (base engine, autopilot Stages A+B, the v2
measurement layer, fee/step upgrades, RERANGE, and the go-live blockers from
17.1–17.2). Per Section 18.1 this is **M0 code-complete**. None of Section 9's
three promotion phases (chaos drills, shadow-on-live week, live micro) has
actually run — the code exists, the evidence doesn't. `CODEBASE_REVIEW.md`'s
"optional improvements" (no SQLite `busy_timeout`, non-atomic config writes,
float monetary math, no CI lint/audit) are promoted to real build steps below.
Two gaps not previously flagged anywhere are added: DB backup/restore, and
process-level reboot recovery.

## 19.1 Land the shadow-live-on-mainnet-data work

Finish and commit the in-progress `--live-data` shadow-lab flag (`lab.ts`):
real mainnet market data feeding shadow simulations, fills still 100%
simulated, separate `.live.db` files, a guard against mixing testnet/live
history in one DB. Hard prerequisite for 17.4(c) — Phase 2 _is_ this feature
running for a week. Ordinary review, no dependency, touches no locked section.

## 19.2 Infra hardening (CODEBASE_REVIEW.md's deferred items, promoted)

- **SQLite `busy_timeout`**: add the pragma alongside the existing
  WAL/`synchronous=FULL` pragmas in `state.ts` so concurrent
  `report`/`scan`/`lab --report` processes back off instead of failing
  immediately on lock contention.
- **Atomic config writes**: `setup.ts` and `rotate.ts` write config files
  directly in place; replace both with a shared write-temp-then-rename
  helper (Node stdlib only) so a crash mid-write never leaves a corrupt config.
- **CI lint/format/audit**: add ESLint + Prettier as **devDependencies
  only** — this does not touch the four-runtime-dependency allowlist (Section
  7), which governs what ships and runs in the trading process, not what
  lints it. Wire `npm run lint`/`format:check` into CI, and CI-wire the
  existing (currently unused-in-CI) `npm run audit` script.
- **Fixed-point monetary math — deferred, not a go-live blocker.**
  `exchangeFilters.ts` already does correct BigInt fixed-point rounding for
  price/qty; `engine.ts`/`risk.ts`/`report.ts`/`dailyStats.ts` still
  accumulate PnL/fees as plain floats. At $10 orders / $120 total cap,
  IEEE-754 rounding error is orders of magnitude below a cent — this is a
  representational-purity fix, not a correctness fix, at this capital scale.
  It also edits `engine.ts`'s fill-processing path, the site of every
  previously-critical fund-safety finding in `CODEBASE_REVIEW.md`. Doing
  that for cosmetic accuracy immediately before real capital is the wrong
  risk trade. **Do not schedule before or during Phase 3.** Revisit post-M1,
  with its own dedicated review pass and tests-first discipline, once capital
  scale actually makes float error material.

## 19.3 Backup/DR for the state database

`gridbot.db` has no backup story. Add a scheduled snapshot using
`better-sqlite3`'s native online `.backup()` API (no new dependency) to
timestamped files, a retention policy (e.g. 14 daily + 4 weekly, plain `fs`
cleanup), and a documented restore runbook in README (stop bot → copy backup
over `gridbot.db` → verify via `npm run report` → restart). Schedule via OS
cron calling `npm run backup`, not an in-process timer — keep the trading
process's failure domain separate from backup failures. Must land before
live-key creation (17.4e).

## 19.4 Weekly KPI digest

`report.ts`/`dailyStats.ts` already compute every metric Section 18.3's KPI
list needs. Add a `buildWeeklyDigest()` aggregator mapped 1:1 to those five
KPIs (capture ratio, net yield, drawdown-budget utilization, reconcile
faults, halt count by cause), sent via the existing outbound-only
`alerts.ts` Telegram channel on a weekly cadence. No dashboard, no new UI, no
inbound surface. This is what makes Section 18.4's "weekly: read the daily
ledger" cadence actually happen without manually running `npm run report`.
Should be in place by Phase 3 start.

## 19.5 Process-level reboot recovery

`scripts/run-forever.sh` only restarts the bot while its own shell stays
alive — nothing brings the process back after a host power-loss or reboot. A
dead process after a power cut means no reconciliation, no alerts, and open
exchange orders unmonitored indefinitely. Add a documented systemd unit
(preferred where available) or a cron `@reboot` line invoking
`npm run bot:supervised`, written up in README next to the backup-cron note.
Docs and a unit-file template only — no change to the bot's own code. Must
land before live-key creation (17.4e), same as 19.3.

## 19.6 Build order (extends Section 10/11.15/15)

29. Land the `--live-data` shadow-lab work (19.1).
30. SQLite `busy_timeout` pragma + concurrent-handle contention test (19.2).
31. Atomic config-write helper + crash-recovery test (19.2).
32. Fixed-point monetary math — **deferred past Phase 3**; do not build until
    post-M1 (19.2).
33. ESLint/Prettier devDependencies + CI lint/format/audit wiring (19.2).
34. `backup.ts` + retention + restore runbook + test (19.3).
35. Weekly KPI digest + Telegram call site + tests (19.4).
36. Documented systemd unit / cron `@reboot` template (19.5).

Sequencing: 29 before Phase 2. 30/31/33/36 mutually independent, land any
time. 34 and 36 before live-key creation (17.4e). 35 before Phase 3 start.
32 is explicitly out of this sequence — do not pull it forward.

## 19.7 Explicitly accepted gaps (not fixed, documented on purpose)

- **`gridbot.db` unbounded long-term growth**: 19.3 backs up the DB but does
  not prune or `VACUUM` it; `events`/`scans`/`orders`/`cycles` accumulate
  indefinitely. Not material at M1's 4-week horizon; revisit at M2+.
- **Telegram is a single point of failure for alerting**, including the
  19.4 digest. No fix proposed: a second channel needs either a new
  dependency or an inbound surface, both ruled out by Section 7/17.5.
  Mitigation is procedural: `gridbot.log` never depends on Telegram — check
  it directly if the bot has gone quiet.

## 19.8 Non-goals

Everything in 11.16, 16, 17.5, and 18.5. This section adds no new strategy
parameter, indicator, runtime dependency, or inbound surface. It does not
reopen Section 2 or 3.

---

# Capital-sizing and pair advisor (Section 20, added 2026-07-26)

## 20.0 Intent

A recommendation tool: given the scanner's existing pair-eligibility data, an
account balance, and a risk percentage, suggest a trading pair and a
position size, and show what that configuration would have earned
historically — clearly labeled as history, never as a forecast. Independent
of Section 19; advisory tooling, not on the go-live critical path.

## 20.1 Pair recommendation (output polish only)

No new scoring logic. `scanner.ts` already exports `opportunityScore`,
`eligibilityReasons`, `optimalStep`, and `deriveRange`; `npm run scan`
already calls them. This step only improves the CLI output: a clearer table
(score, capture, eligibility reasons for rejected symbols, derived range).
Zero change to any scoring value.

## 20.2 Position-size advisor

Given `--balance <quote-amount>` and `--riskPct <n>`, compute
`totalQuoteCapital = balance × riskPct/100` and
`quotePerOrder = totalQuoteCapital / numGrids`. Validate against the
existing `1.5× minNotional` floor (`exchangeFilters.ts`/`config.ts` — reuse,
do not reimplement); warn if the suggestion is too small for the requested
`numGrids`. Cross-check against Section 14's G1–G5 capital schedule for the
operator's stated current gate; warn (never block) if the suggestion exceeds
that gate's ceiling.

`--balance` is manual input by default — zero new API surface. Auto-fetching
live balance via a new signed call to Binance's `/api/v3/account` endpoint
is a documented later option (small, precedented addition to
`binanceRest.ts`'s existing signed-request pattern; new authenticated
surface that doesn't exist today), not part of this build.

## 20.3 Historical evidence and disclaimed extrapolation

Reuse `backtest.ts`'s existing replay/`buildDailyStats` machinery unchanged:
run the top-ranked candidate(s) at the suggested sizing over a lookback
window (default 30 days) and print the same cycles/net-PnL/capture-ratio/
drawdown comparison it already produces. Add exactly one new derived line
per candidate — _"if the last N days' rate continued, this would net
approximately $X over 30 days"_ (`(net PnL / days observed) × 30`) — always
printed together with a fixed disclaimer: _"historical performance only —
not a forecast; ignores regime changes and trending markets; grid bots lose
money in strong trends (Section 1)."_

**This is the one place in Sections 19–20 that sits directly against a
locked non-goal** (18.5: "no yield targets or income promises... measured
results only"). The extrapolated figure and its disclaimer are not
separable. Any future change that prints the number without the disclaimer
in the same output has silently crossed back into forbidden territory and
must be reverted, not iterated on.

## 20.4 Consolidated command

`npm run advise -- --balance <n> --riskPct <n> [--days 30]` wires 20.1–20.3
into one report: ranked eligible pairs, suggested sizing, and historical
evidence with disclaimed extrapolation for the top candidate(s).

## 20.5 Build order (extends Section 10/11.15/15/19)

37. Scanner output polish (20.1).
38. Position-size advisor + minNotional/G-gate validation tests (20.2).
39. Historical-evidence + disclaimed-extrapolation report, with a test
    asserting the figure and disclaimer are never emitted independently
    (20.3).
40. Consolidated `npm run advise` command (20.4).

Sequencing: 37 has no dependency. 38 has no dependency on 37 or Section 19.
39 depends on 38's sizing output. 40 composes 37–39. Independent of Section
19 throughout — build in either order or interleaved.

## 20.6 Non-goals

Everything in 11.16, 16, 17.5, 18.5, and 19.8. Additionally: no forward
profit projection without its disclaimer attached in the same output; no
auto-fetched account balance in this build (20.2's manual-input default
stands until separately approved); no change to scanner scoring, eligibility
floors, or range-derivation math — 20.1 is presentation only.

---

# Web control UI (Section 21, added 2026-07-26)

## 21.0 Intent and explicit amendment to Section 7

This section authorizes, by explicit operator request (2026-07-26), a
narrow amendment to Section 7's "no inbound network surface" rule and to
Section 5's "no runtime mutation of live-trading flags" rule. Nothing else
in Section 7 changes: keys stay spot-only/no-withdraw/IP-whitelisted,
credentials stay env-only, the dependency count stays capped — this section
adds exactly one new inbound surface (a control HTTP server) and nothing
else. Any future work broadening this beyond what's specified below needs
the same explicit sign-off.

## 21.1 Scope

Reachable from the public internet. Single shared token auth. Full control:
view live status/grid/PnL (mirrors ui.tsx), edit config (range, step,
numGrids, quotePerOrder, capital, risk thresholds), start/stop/kill-switch
the engine, trigger a rotation. This is materially higher risk than
anything else in this spec — the control plane for capital now has a
public attack surface. Treat every subsection below as a hard requirement,
not a nice-to-have.

## 21.2 Architecture — stay inside the 4-dependency lock

- Server: Node's built-in `node:http`/`node:https` only — no
  Express/Fastify/etc. Runs in-process alongside index.ts's engine loop,
  calling the same functions ui.tsx's kill-switch and rotate.ts already
  call — no new IPC layer, no duplicate state.
- Frontend: a single static HTML/CSS/vanilla-JS page (no React, no
  bundler, no build step) served by the same process. Keeps the runtime
  dependency count at exactly four.
- TLS: terminated by a reverse proxy (Caddy or nginx) in front of the Node
  process, documented as an infra/README step, not new Node code or a new
  npm dependency. The Node server binds to localhost only; the reverse
  proxy is the only thing exposed publicly. Never hand-roll TLS/cert
  handling in-process.

## 21.3 Auth

- Single shared token via env var (`WEB_CONTROL_TOKEN`), never logged,
  never in DB, operator-generated (README: `openssl rand -hex 32`,
  document minimum entropy).
- Constant-time comparison (`crypto.timingSafeEqual`) — never `===` on
  secrets.
- On success, issue a random session id (`crypto.randomBytes`), stored
  server-side (reuse state.ts's existing SQLite DB — no new dependency),
  set as an HttpOnly, Secure, SameSite=Strict cookie. Short TTL (e.g. 12h),
  sliding on activity.
- Rate limit + lockout on failed auth attempts (in-memory counter per IP;
  e.g. 5 attempts / 15 min lockout) — brute force against a public,
  single-shared-token endpoint is the single biggest new risk here.
- Every control action (config write, start/stop, kill, rotate) requires a
  valid session AND is logged to the existing events table AND fires a
  Telegram alert ("web UI: config changed — range X→Y", "web UI: kill
  switch fired") — the operator must always learn a control action
  happened, even one they didn't trigger.
- CSRF: SameSite=Strict cookie plus a custom header check
  (`X-Requested-With`) on all state-changing requests — no form-based POST
  a third-party site could trigger blind.
- **New-session alert**: every successful login fires a Telegram alert with
  source IP and timestamp ("web UI: login from 203.0.113.7"). A stolen
  token is only caught if the operator finds out someone used it — this is
  the tripwire.

## 21.3a Defense in depth (beyond auth) — required, not optional

Auth alone is not enough for a public endpoint that can move money. Every
item below is a hard requirement for step 42/43, not a later hardening
pass:

- **Security headers** on every response: `Content-Security-Policy`
  (`default-src 'self'`, no inline script/style from remote origins —
  static page is same-origin only), `X-Frame-Options: DENY` (control panel
  must never be iframe-able — clickjacking on a kill-switch button is a
  real attack), `X-Content-Type-Options: nosniff`,
  `Strict-Transport-Security` (defense in depth even though TLS terminates
  at the proxy), `Referrer-Policy: no-referrer`.
- **No CORS**: same-origin only, no `Access-Control-Allow-Origin` header
  ever set — nothing outside the served page may call these endpoints,
  credentialed or not.
- **Output encoding**: any dynamic value the static page renders (symbol,
  PnL figures, alert text) is text-content-inserted (`textContent`, never
  `innerHTML`) — no reflected-XSS path even though inputs are
  operator-only.
- **Static file serving hardened against path traversal**: resolve
  requested paths against a fixed allowlist / `path.resolve` + prefix
  check, never pass the raw request path to `fs.readFile`.
- **Request size limits and timeouts**: reject oversized bodies before
  parsing; socket/header timeouts on the raw `http` server — an
  unauthenticated slow-request or oversized-payload flood shouldn't be
  able to wedge the same process running the trading engine.
- **Action-level rate limiting**, separate from login rate limiting: even
  a valid session is capped on control-action frequency (e.g. config
  writes, kill triggers) — limits blast radius if a session cookie itself
  leaks, not just the token.
- **Explicit confirm-twice on destructive actions** in the UI itself,
  mirroring ui.tsx's kill-switch (`k` then `k` again within 3s): kill
  switch and any capital/range change require a second explicit
  confirmation click server-side validates, not just a JS `confirm()`
  dialog that a scripted request could skip.
- **Process isolation**: the bot process runs as a non-root, dedicated
  system user; the systemd unit from step 36 sets `NoNewPrivileges=true`,
  `ProtectSystem=strict`, `ProtectHome=true`, and a writable-path
  allowlist limited to the DB/log/backup directories.
- **Network-level lockdown**: firewall (ufw/iptables) permits the reverse
  proxy's public port only; the Node process's own port is bound to
  localhost and unreachable directly from outside, so the app-level auth
  is never the _only_ control — the proxy is also the first rate-limiting
  and TLS layer (Caddy/nginx `limit_req`/`fail2ban` as a second, independent
  brute-force defense outside the Node process).
- **Generic error responses**: 4xx/5xx bodies never include stack traces,
  file paths, or internal state — detailed errors go to `gridbot.log`
  only, matching the existing "never log secrets, never leak internals"
  posture from Section 7.

## 21.4 Write paths — reuse, don't reimplement

No new validation logic. Every write endpoint calls straight into
existing, already-tested code:

- Config edits → the atomic write-temp-then-rename helper (step 31),
  through config.ts's existing validation — the endpoint returns the
  validation error, never guesses.
- Start/stop/kill → the same functions flatten.ts and ui.tsx's `k`
  kill-switch already call.
- Rotation → rotate.ts's existing procedure, unchanged.
  Grid-shape edits (range/step/numGrids) are **staged, not applied live** —
  mid-cycle mutation of these is unsafe by construction, so the UI writes
  the config and clearly states a restart is required, same as today's
  config-at-startup-only model (Section 5). Kill-switch/stop are already
  designed to be safe at any point and apply immediately.

## 21.5 What this does NOT change

Section 2 (locked strategy) untouched — the UI can move parameters, not
add logic. Section 3 (regime gate / hard halts) untouched — the web UI
cannot disable or override Layer-1/Layer-2 checks, only view their state
and use the same kill-switch every other interface uses. No new
market-data or signal input (Section 7's data-trust rule stands). No
multi-user auth, no role separation — single shared token, single
operator, matching the rest of the project's single-operator design.

## 21.6 Testing requirements (extends Section 8)

- Auth: reject wrong/missing token, reject expired/tampered session
  cookie, lockout triggers after N failed attempts and clears after
  cooldown; login fires the new-session Telegram alert.
- CSRF: state-changing request without the custom header is rejected.
- Security headers present on every response (assert CSP, X-Frame-Options,
  X-Content-Type-Options, HSTS, Referrer-Policy); no
  `Access-Control-Allow-Origin` ever set.
- Path traversal: request for `../../.env` or similar via the static file
  route is rejected, not served.
- Oversized/slow request handling: body-size cap and timeout actually
  terminate the connection rather than hang the process.
- Action-rate-limit: rapid repeated control actions on one valid session
  are throttled.
- Destructive-action confirm: kill-switch and capital/range changes reject
  a single-click request lacking the second confirmation step, server-side
  (not just UI-level).
- Every write endpoint round-tripped through the same validation tests as
  its underlying function (config.ts, rotate.ts, flatten.ts) — proven not
  to bypass existing validation.
- Config edit for range/step/numGrids is staged not applied live, and a
  restart is required — regression test against "changed mid-cycle."
- Error responses: assert 4xx/5xx bodies never contain stack traces, file
  paths, or secrets.

## 21.7 Build order (extends Section 10/11.15/15/19/20)

41. `webAuth.ts`: token check, session store (SQLite table reuse), rate
    limit/lockout, CSRF header check, new-session Telegram alert + tests
    (21.3).
42. `webServer.ts`: `node:http` server with security headers, no-CORS
    policy, hardened static asset serving (path-traversal-safe), body-size
    and connection timeouts, read-only status/grid/PnL endpoints wired to
    existing state (21.1-21.2, 21.3a).
43. Write endpoints: config edit (staged), start/stop/kill, rotate trigger
    — each a thin wrapper over existing functions per 21.4, plus
    action-level rate limiting and server-side double-confirm on
    destructive actions (21.3a), + tests.
44. Static control page (HTML/CSS/vanilla JS) consuming 42-43's endpoints;
    text-content-only rendering (no `innerHTML`); mobile-responsive layout
    mirroring ui.tsx's panels; explicit two-step confirm UI for
    kill-switch/capital/range changes.
45. systemd hardening (`NoNewPrivileges`, `ProtectSystem=strict`,
    `ProtectHome`, dedicated non-root user, writable-path allowlist) —
    extends step 36's unit file.
46. README: reverse-proxy TLS + rate-limit setup (Caddy/nginx
    `limit_req`/fail2ban), firewall rule (public port = proxy only, Node
    port localhost-only), token generation, and an explicit warning about
    the risk profile of exposing bot control to the public internet.

Sequencing: 41 before 42. 42 before 43. 44 depends on 43's endpoints
existing. 45 can land any time after step 36 exists. 46 last, once the
whole surface is real and needs documenting. Independent of Section
19/20's build order, but given the risk profile, land after 19's go-live
blockers (30/31/34/36) — the atomic-config-write helper (31) is a direct
dependency of 21.4, and step 45 extends step 36's unit file.

## 21.8 Non-goals

No multi-user/role-based access. No mobile native app — the static page is
responsive web, not a packaged app. No OAuth/SSO/passkeys (new
dependency). No API for third parties — operator-only remote control, not
a public API. No relaxation of Section 7's key-security rules (spot-only,
no-withdraw, IP-whitelist) — the web UI is a new way to reach the bot's
own controls, not a new way to reach Binance.

## Amendment 2026-08-02 — Docker Compose deployment

This amendment amends 19.5 and 21.7. Docker Compose replaces systemd as the
bot process supervisor and deploys separate live and testnet-canary instances
from one image. State and writable configuration live on per-instance named
volumes; SQLite state must never use a Windows/WSL host bind mount. The image
uses a shared Debian-slim Node base for build and runtime so `better-sqlite3`
is compiled against the runtime libc. The services run the application as a
non-root user with a read-only root filesystem, dropped capabilities,
`no-new-privileges`, bounded memory/PIDs/logs, tmpfs `/tmp`,
`restart: on-failure`, and `stop_grace_period: 20m`.

No Docker restart policy provides both clean-stop-stays-stopped and automatic
start after host reboot. Therefore the process-level unit from 19.5/21.7 is
retired, but a four-directive boot unit remains: it is ordered after Docker and
time sync and runs `docker compose up -d`. Compose handles non-zero process
restarts; the boot unit handles reboots. An explicit Compose stop exits cleanly
and is not resurrected during ordinary operation.

This loses the old process unit's journal identity/retention integration and
its `SystemCallFilter`, kernel-tunable, namespace, and address-family controls.
The container controls above are partial replacements, not equivalents. A
20-minute Compose stop grace also does not override the host's Docker shutdown
deadline and cannot protect against power loss; startup reconciliation remains
the recovery authority.

The canary is pinned in source as well as Compose: when
`SISYPHUS_FORCE_TESTNET=true`, startup forces and asserts effective
`useTestnet=true` even if mutable volume JSON says otherwise. The repository
example config remains `useTestnet: true`. This does not amend Section 2.

## Amendment 2026-08-02 — Tailscale-only web control

This amendment amends 21.2 and 21.3a. The control plane is no longer reachable
from the public internet. Tailscale Serve runs on the VPS host, terminates HTTPS
for the tailnet DNS name, applies tailnet identity/access policy, and proxies to
the Compose ports published on host loopback. Tailscale Funnel is forbidden.
The Caddy/nginx, public firewall-port, proxy rate-limit, and fail2ban runbook is
retired because its public-exposure premise no longer exists.

All application controls remain: shared-token/session authentication, per-IP
lockout, login alerts, CSRF header, server-side double confirmation, CSP and
security headers, action throttling, and generic errors. Source still defaults
the Node listener to `127.0.0.1`; containers deliberately opt into
`WEB_CONTROL_BIND_ADDRESS=0.0.0.0`, while Docker restricts the host publication
to `127.0.0.1`.

Tailscale Serve's implementation sets `X-Forwarded-For` from the tailnet source
address. The existing application trusts that header only from a loopback
socket peer. The complete Serve → host-published port → Docker NAT → Node peer
address and browser CSP/Secure/SameSite behavior must be verified on the real
VPS before web control is enabled for live capital; documentation or source
inspection alone is not acceptance evidence.

---

## Amendment 2026-08-14 — credential-restriction verification (amends 20.6 and 21.1)

This amendment authorises exactly one new authenticated read: a signed
`GET /sapi/v1/account/apiRestrictions`, used to verify that the key in use is
restricted the way Section 7 requires. It exists because Section 7's key rules
("spot trading only, withdrawals disabled, IP-whitelisted") are today enforced
only by a README walkthrough and the operator's memory. Before live capital,
that claim must be _checked against the exchange_, not asserted.

20.6 forbade "auto-fetched account balance ... until separately approved". This
amendment is that separate approval, and it is deliberately narrower: the
authorised endpoint returns permission flags only. **Auto-fetching balances or
positions remains forbidden**, and 20.2's manual `--balance` input still stands.
No other signed endpoint is added by this amendment.

### A. The call is made by a background job, never by a request

The verification runs on the engine's existing periodic-work path and persists
one timestamped row. The web endpoint serves **only that persisted snapshot**.
A browser request must never cause an outbound exchange call — this is the
standing snapshot rule from 21.2, and it is the reason a request-time
implementation of this panel is rejected rather than merely discouraged.

Consequences that follow from that rule and are therefore requirements:

- The check runs at startup and on a long interval (hours, not seconds). Failure
  to reach the exchange is recorded, never retried in a tight loop.
- The call is weight-accounted through the existing `BinanceRest` client, so it
  shares the 418/Retry-After latch and never competes with order flow.
- Loss of the snapshot (fresh database, restored host) yields `unknown`, not a
  reassuring default.

### B. Four distinct states — absence is never "safe"

The persisted result, and the UI over it, must distinguish:

| state         | meaning                                                         |
| ------------- | --------------------------------------------------------------- |
| `verified`    | the call succeeded and the flags were understood                |
| `failed`      | the call was made and the exchange refused or errored           |
| `stale`       | a previous result exists but is older than the freshness window |
| `unsupported` | the endpoint or a required flag is unavailable on this venue    |

`unsupported` is the state that matters most: Binance **testnet does not serve
this endpoint**, so on testnet the honest answer is "cannot be verified here",
exactly as with the fee assumption. Rendering `unsupported` or `unknown` as a
green tick would manufacture the false confidence this panel exists to remove.
Each of the three Section 7 properties (withdrawals disabled, spot-only,
IP-restricted) carries its own state; a partially-understood response marks the
properties it could not determine, and does not discard the ones it could.

**Spot-only is a derived judgement, not one flag.** The response carries several
permission booleans (margin, futures, vanilla options, universal transfer, and
similar). Spot-only is asserted only when every non-spot permission is present
in the response _and_ false. If the response omits a permission the code does
not know about, the property is `unsupported` — the interpretation is
allow-list, never deny-list.

### C. What this panel must never do

- Never display an API key, secret, or any prefix, suffix or masked fragment of
  one. The panel names the **env file and mode** (testnet/live), not the key.
- Never accept key material as input; never write to `.env` or any credential
  store. There is no rotation, no upload, no "test this key" field. The panel is
  read-only over a snapshot.
- Never log the response body. Only the derived booleans, the timestamp and the
  state are persisted.
- Never gate or block trading on the result in this build. It reports; the
  operator decides. (A hard gate is a defensible later change, but it would let
  an exchange-side outage stop a running bot, which is a worse failure than the
  one it prevents.)

### D. Acceptance (extends Section 8 and 21.6)

1. A request to the credentials endpoint makes **no** outbound call — proven
   with a REST client that fails the test if invoked.
2. Testnet (endpoint absent) renders `unsupported`, and the assertion is that
   it is _not_ rendered as verified/safe.
3. A response with withdrawals enabled renders that property as a warning while
   the other properties still render their own true states.
4. A response missing an unknown permission field yields `unsupported` for
   spot-only, not `verified`.
5. An expired snapshot renders `stale` with its age, not the last good value
   presented as current.
6. No key material appears in the endpoint payload, the persisted row, or the
   log stream — asserted over the full serialised output, not by inspection.

---

## Amendment 2026-09-15 — Go-live decisions (amends 17.1, 17.4 and 14)

Operator decisions, recorded verbatim in effect, with the standing reasoning
they override left in place above so the trade-off stays readable.

1. **Step 24 (chaos-drill harness) is waived as a go-live blocker.** The
   operator's decision. Recorded fact: the kill/restart suite
   (`chaos.test.ts`, 10 random SIGKILLs per run) passes 15 of 15 runs after
   the 2026-09-15 harness fix; the scripted drills against a running testnet
   bot (`npm run chaos-drill`) have not been run and are not required before
   live.
2. **17.4(c), the shadow week on live data, runs CONCURRENTLY with 17.4(f),
   not before it.** It runs as a permanent `paper` Compose service: shadow
   mode on live market data, its own ledger (`gridbot.shadow.live.db`), its
   own port and login, and a nav link from the live page. Two source pins:
   `SISYPHUS_FORCE_SHADOW=true` in the image (the mutable volume config can
   never turn the paper container into a trader), and **the key in
   `env/paper.env` must be a READ-ONLY live key with spot trading disabled**,
   so that even `npm run flatten` run inside that container cannot cancel the
   live bot's orders (the one-key-one-bot hazard).
3. **Capital: the operator chose the full `totalQuoteCapital` from the first
   live day, not Section 14's G2 micro of 120 USDT.** Recorded as the
   operator's decision and not endorsed by this document: at the time of the
   decision the bot had zero live days, the fee assumption was unverified
   (testnet charges no commission), and every defect found in the preceding
   two days had been found by review rather than by tests. Section 14's
   later gates (G3, G4) remain as written for any further scaling. Banking
   rules are unchanged.
4. Unchanged and still enforced: the live key is created per README
   (spot-only, withdrawals disabled, IP-whitelisted); the BNB discount is
   enabled on the account and `feePctPerSide` is checked against the first
   live fill; `autopilotEnabled` must be false on live (2.1 refuses
   otherwise); web control remains Tailscale-only.

Nothing here changes Section 2 or any halt, gate or budget.

---

# Validation harness — risk-adjusted results (Section 22, added 2026-09-15)

Amends nothing. Adds an offline, read-only measurement layer beside Section 12.
Section 12 measures whether the machine is doing its job (capture ratio,
cycles, fees, out-of-range, inventory drawdown). This section answers the two
questions those metrics do not: **was the return worth the risk taken to get
it**, and **would doing nothing have beaten it**. It also gives the 12.3
parameter sweep a defence against selecting for luck.

This is Section 22 and not 12.4 deliberately: Section 12 is specified as
"build first, everything depends on it", and this work depends on Section 12
rather than the reverse.

## 22.0 Non-negotiable: the return series is equity, not realized PnL

A grid bot's realized PnL series is almost always positive — it books a profit
on every completed cycle and books nothing at all on the inventory it is
underwater on. A Sharpe computed from `netQuote` per day would be spectacular
and entirely fictional, because the drawdown lives in unsold inventory that the
series never touches. That is not a flattering metric, it is a false one.

Therefore every metric in this section is computed from a **daily equity
series**:

    equity(day d) = cumulative realized net PnL through d
                  + inventoryMtmQuote(d)

where `inventoryMtmQuote` is the end-of-day unrealized mark on bot-held
inventory: `base held at d's close x d's closing price - its cost basis`. It is
signed, and it is usually negative during exactly the periods the first term
looks best.

Returns are expressed as a fraction of `totalQuoteCapital` (config, constant,
operator-set) — **not** of deployed capital. A bot that deploys 10% of its
allocation and earns 1% of that deployment has not earned 10%, and the
operator's risk is the whole allocation.

## 22.1 One new persisted field, and the NULL rule

`DailyStats` gains `inventoryMtmQuote: number` computed from the
`inventoryTimeline`/`heldAt` machinery that already exists in `dailyStats.ts`
and the day's closing kline. `daily_stats` gains one additive nullable `REAL`
column (the same additive-`ALTER TABLE` pattern the schema already uses ~12
times).

**Rows written before this migration are `NULL`, and `NULL` must propagate to
"cannot compute" — never to zero.** A pre-migration row is not a row with no
inventory. Treating it as flat would fabricate a clean equity curve out of the
one period for which there is no data. Any window containing a `NULL` day
reports the metric as unavailable and names the offending days.

## 22.2 The four metrics

Computed in one pure module (`validation.ts`) — no DB, no REST, no clock, no
imports from any running-bot module, and nothing in a running bot may ever
import it.

- **Max drawdown** — worst peak-to-trough decline of the equity curve, in quote
  and as % of `totalQuoteCapital`, with the trough date and days-to-recovery
  (`null` when it never recovers in-window). This is a **different metric from
  the existing `inventoryDrawdownQuote`**, which is one day's worst intraday
  inventory mark: different name, different unit, and the report must never
  print the two adjacent without labels that distinguish them.
- **Sharpe** — `mean(r) / stdev(r) x sqrt(365)`, sample stdev (n-1),
  risk-free rate 0 by default and printed as a stated assumption. 365, not
  252: crypto has no weekends.
- **Sortino** — same numerator; denominator is downside deviation about a
  target of 0 computed over **all n observations**, not only the losing ones.
  Dividing by the count of negatives is the common error; the same sum of
  squared shortfalls over a smaller count makes the denominator larger and the
  ratio _smaller_, so it is not a conservative variant but an undocumented
  statistic that cannot be compared with anyone else's Sortino. (The
  2026-08-25 draft asserted the opposite direction; the draft was wrong.)
  With no losing day the result is `null`, never `Infinity`: "no
  downside observed in n days" is the honest output, and a bot that has never
  had a losing day has reported a short sample, not zero risk.
- **Buy-and-hold benchmark** — `totalQuoteCapital` deployed at the generation's
  entry price, held to the window's close, charged one entry fee at
  `feePctPerSide`. Reported as its own equity curve so it receives the same
  Sharpe/Sortino/max-drawdown treatment, plus the head-to-head difference. This
  is the number most likely to be unflattering, which is exactly why it belongs
  in the output and not in a footnote.

## 22.3 The benchmark applies to real ledgers, not only backtests

The backtest path has its klines in hand. The live/shadow path does not, so the
entry price is **recorded when it happens**: a `generation_starts` row
(generation, symbol, environment, startedAt, entryPrice) written best-effort on
the first grid arming of a generation, `INSERT OR IGNORE`, from the mid price
the engine already holds.

Three rules, because this write touches the money path:

1. It may never throw into the arming path. A failed or skipped capture is a
   missing row.
2. A missing row, or a non-positive price, means the benchmark is **not
   computable** for that generation and says so. It is never back-filled by
   guessing, and never silently replaced with the bot's own first fill price —
   the bot's entry is not the market's.
3. It is written once per generation and never updated. A re-range creates a
   new generation and therefore a new row.

## 22.4 Walk-forward — the anti-curve-fit gate

    npm run validate -- --matrix lab.config.json --days 180 --folds 4

Split the window into K contiguous folds. For each fold, rank variants on the
in-sample first half, then report the winner's **out-of-sample** second-half
metrics, printed side by side.

The output that matters is not the winning variant. It is the IS/OOS decay and
whether the same variant wins across folds. A matrix whose winner changes every
fold has told you the sweep is fitting noise, and the harness must **say so in
words**, not leave it to be inferred from a table.

Explicitly: this harness **ranks and disqualifies; it never adopts.** No
parameter change reaches a running bot through it. 12.2's decision rule
(>=14 days AND >=30 cycles of superiority on live data) remains the only
adoption path, and 13.x's tuning bounds still apply on top of it.

## 22.5 Sample-size honesty, enforced in code

An annualized Sharpe from 20 daily observations is noise with a decimal point.

- Below `MIN_OBS = 30` daily observations the harness **refuses to print**
  Sharpe or Sortino, emitting `insufficient data (n=..., need 30)` in place of
  a number.
- `n` is printed next to every risk-adjusted figure that is printed.
- A fixed disclaimer ships in the same output, on the 20.3 precedent, and
  carries the same standing rule: **any future change that prints these figures
  without the disclaimer in the same output has crossed a line and must be
  reverted, not iterated on.** Backtest fills are already documented as
  optimistic; a Sharpe computed on optimistic fills inherits that bias and must
  say so on the same screen.

## 22.6 Surface and placement

- `validation.ts` — pure metrics, ~40 lines of arithmetic each. No new runtime
  dependency; a stats library would break the four-dependency lock for nothing.
- `dailyStats.ts` — one new computed field (22.1).
- `state.ts` — one additive column, one small table (22.3), both migrated
  additively.
- `engine.ts` — the best-effort generation-start capture, and nothing else.
- `validate.ts` — the CLI. Composes `runBacktest` unchanged for the backtest
  path and reads persisted `daily_stats` for the live/shadow path.

`npm run report` does **not** print these figures. The harness is a separate
offline command. Sharpe on the daily operational report would be read as a live
KPI, which 18.3 deliberately declined to make it.

## 22.7 Honest limitations, stated in the output itself

- Backtest fills are optimistic (no queue position, no spread, zero slippage).
  Every metric derived from them inherits that bias, and the bias is **not
  uniform**: it flatters cycle-dense variants, which are exactly the ones a
  sweep selects for.
- Testnet charges no commission, so a testnet-sourced Sharpe is computed on a
  fee assumption rather than a fee.
- The buy-and-hold benchmark ignores the operator's tax and custody situation.
  It is a market-exposure comparison, not investment advice.
- Daily granularity understates intraday drawdown; `inventoryDrawdownQuote`
  remains the finer-grained reading.

## 22.8 Non-goals

No forecasting or extrapolation (18.5; 20.3's disclaimed line remains the sole
sanctioned exception and this section does not widen it). No auto-adoption of
parameters. No optimizer and no search beyond the operator's own matrix. No
Sharpe/Sortino **target** in config, UI, or alerts — these are readings, and a
threshold on a reading becomes a goal to game. No change to Section 2, to
scanner scoring, or to any live decision path.

## 22.9 Build order (extends Section 10/11.15/15/19/20/21)

47. `inventoryMtmQuote` + the additive column + the NULL-propagation rule.
48. `generation_starts` capture (22.3) with its three rules.
49. `validation.ts` pure metrics + `MIN_OBS` refusal.
50. `validate.ts` CLI: backtest path, then live/shadow path.
51. Walk-forward folds and the in-words noise verdict.

---

# Decision data in the interface (Section 23, added 2026-09-15)

## 23.0 Intent

The 2026-09-15 market survey (PLAN.md) found this bot ahead of every shipped
grid product on risk control and behind all of them on presentation: no PnL
curve, no price chart with the grid drawn on it, no fees, no run duration, no
return on the allocation, and Section 22's drawdown and buy-and-hold figures
reachable only from a CLI. This section puts the decision data in front of
the operator. **Measured results only** (18.5): no APR, no projection, no
target. Overview = watch, Config = act (21.7) is unchanged; nothing here adds
a control.

**Amendment 2026-09-17 (operator decision): one page to watch and change the
grid.** The operator found the watch/act split unusable ("where to place
order, what to config... order and config should be in the same page") and
asked for the layout grid products use. The Bot tab (route `overview`) now
holds the ladder with Grid settings beside it (range, grids, amount per
order, budget, risk limits under a fold), a pre-save preview (gap between
grids, profit per completed grid after fees from `feePctPerSide`, most the
grid can use, and whether the price clears `rangeMarginViolation`), Save and
Restart, and Stop. Research tools (candidates, sizing, report) and the
refused/read-only rows move to a Tools tab (route `config`). Nothing on the
server changes: staging, remote risk ceilings that only tighten, and
server-side confirmation are exactly as before. The preview is geometry, not
a forecast; 23.8's no-APR rule stands.

## 23.1 One honest headline

The Result card leads with **Total PnL = realized net (fees already netted) +
unrealized mark**, sign-coloured, with realized and unrealized beneath it
as components. The industry's "grid profit" (realized only) is never the
headline here: Bybit and Bitunix both document a bot showing +150 grid profit
and −50 total, and Section 22.0 calls that series a fiction for a reason.
Beneath it, **return on allocation** = Total PnL ÷ `totalQuoteCapital` as a
plain percentage over the run — never annualized. An APR extrapolated from
nine days is 18.5's forbidden forecast in different clothes; 18.3's "net
yield per 30 days" is the sanctioned form and is what the daily table gives.

## 23.2 The figures every product shows and we did not

Fees paid (run and today, from the cycle ledger); run duration
(`firstOrderTsForGeneration`); resting orders, buys and sells separately;
completed cycles (already shown); **capture ratio, trailing 7 days** (18.3's
skill KPI); **drawdown budget used** = worst inventory mark ÷
`maxUnrealizedLossQuote`, current and worst-of-7-days (18.3's survival KPI).

## 23.3 The bot keeps its own daily ledger — no REST from the web path

`daily_stats` was CLI-only because computing it fetched klines, and the web
process must never fetch on the operator's behalf (21.7 comment in
`index.html`). The bot already receives every 1m candle on its market stream
for the regime gate. It therefore keeps today's (and yesterday's, until
rollover completes) candles in memory and upserts its own `daily_stats` rows
from them on a background timer — the same `computeDailyStats`, the same
table, `source` by environment exactly as `npm run report` writes it. A day
the bot was not running for at its close has no row, which reaches the
equity curve as a break, never as a flat day (22.1).

`DailyStats` gains `lastClose` (the day's closing price, nullable) so the
buy-and-hold and price charts read the ledger instead of refetching klines.
One additive nullable column; `validate.ts`'s ledger path may then drop its
kline-capture wrapper.

## 23.4 Two charts, inline SVG, no dependency

1. **Equity curve** from `daily_stats` (possible for the first time via
   22.1's `inventoryMtmQuote`), the buy-and-hold line beside it when
   `generation_starts` holds an entry price (22.3), and the max-drawdown
   span marked. A NULL day breaks the line and is labelled; it is never
   interpolated.
2. **Price with the grid on it**: the window's daily closes, every ladder
   level as a rule, the bounds shaded, fills as marks. The chart that makes
   out-of-range and re-range decisions obvious at a glance.

Both are built by the page's existing text-only DOM constructor extended
with an SVG namespace constructor that sets attributes only from numbers and
fixed strings. No `innerHTML`, no external chart library (dependency lock,
CSP `script-src 'self'`).

## 23.5 Daily table

Last 14 rows: day, cycles, net, capture ratio, reversals offered,
out-of-range %, gate-red %, end-of-day mark, close. This is what 18.4's
"weekly: read the daily ledger" cadence reads.

## 23.6 Section 22 in the UI, under Section 22's rules

Equity max drawdown and the buy-and-hold head-to-head appear at any n.
Sharpe and Sortino appear **only** at n ≥ `MIN_OBS`, with n printed beside
them and the disclaimer in the same card; below `MIN_OBS` the card shows the
refusal text. 22.5's standing rule applies to the page exactly as to the
CLI, and a page test asserts the disclaimer is in the DOM whenever a ratio
is. The equity baseline for `totalReturnPct` is the persisted equity of the
day before the window when one exists and 0 only at generation start
(fixes PLAN.md A.1).

## 23.7 Data path

- A **performance snapshot**, built by the same background heartbeat that
  builds the report snapshot, served at `/api/performance` behind the
  session gate. Serialised by explicit allow-list, never a spread (rule 11).
  Requests read the current value; they never compute.
- The builder lives in `performance.ts` and may import `validation.ts` (it
  is offline work over persisted rows). `engine.ts`, `risk.ts`,
  `autopilot.ts` and `webServer.ts` import neither; the 22.6 test extends to
  say so.
- Fee totals are one SQL aggregate, not a scan of every cycle row per tick.

## 23.8 Non-goals

No APR or projected yield. No external chart or font. No new control action.
No per-request computation. No change to any decision path.

## 23.9 Build order (extends 22.9)

52. `lastClose` + the in-process daily ledger job (23.3).
53. `performance.ts` builder, `/api/performance`, allow-list and gate tests.
54. Result card: headline, components, return on allocation, fees, duration,
    resting orders, capture 7d, drawdown budget.
55. Equity chart and price-with-grid chart.
56. Daily table, the Section 22 card and its page tests.

# Section 24 — A mature grid bot for one operator (2026-09-17)

## 24.0 Intent

The operator runs this self-hosted, for personal use, and wants it to look
and behave like a mature grid product (Pionex, Binance spot grid) rather than
an engineering console. Nothing here is multi-user, hosted or commercial.
Section 2's strategy is unchanged: no trailing down (averaging down), and
trailing up stays out unless the operator amends Section 2.

Three stages, ordered by risk. Stages 1 and 2 never touch order state. Every
Stage 3 item gets its own amendment here before it is built, its own tests,
and an operator-run `/code-review` before it goes near live.

## 24.1 Stage 1 — read like a mature bot (read-only)

- **Orders.** Every resting order for the running symbol: side, grid level,
  price, size, distance from the current price, age. Served at `/api/orders`
  behind the session gate, allow-listed fields only (rule 11), one SQLite read.
- **Cycles.** Each completed buy-then-sell: level, size, buy and sell quote,
  fees, net, closed-at, from the existing `cycles` ledger scoped to the
  running symbol and environment exactly as the performance snapshot scopes
  it. Served at `/api/cycles`, same rules. Unvalued-fee cycles are marked,
  never summed as if valued.
- **Activity in plain language.** Engine events rendered as a sentence and a
  severity (ok, warn, alarm) by a pure mapping in the page logic; anything
  unmapped shows the raw text, so nothing is hidden by translation.
- **Health strip.** One row: data freshness (the page's own poll age),
  engine state (trading, buys paused, halted), user-stream gap, regime gate,
  loss budget used, API weight. All from data the page already receives.
- **Bot summary.** Running time and investment beside the Total PnL headline
  (23.1 unchanged).
- Orders, Cycles, Fills and Log share one tabbed Activity card on the Bot page.

## 24.2 Stage 2 — set up like a mature bot (fills the form, never trades)

- **Suggested settings.** A button fills the range in Grid settings from the
  latest persisted scan's derived range for the running symbol, stating the
  scan's age and the derived gap. It never scans on request (the Candidates
  rule), refuses a stale scan instead of suggesting old numbers, and never
  saves: the operator still reviews the preview and presses Save. The 13.3
  re-range checklist is not persisted in the snapshot, so the button does not
  claim it passed.
- **Backtest in the preview.** Runs as a background job like screening,
  never on the request path (23.3), rate-limited, and reports cycles, fees and
  worst drawdown over a stated window with Section 22's caveats beside it. The
  replay runs on a worker thread with no inherited Node flags, over public
  market data on the EFFECTIVE testnet flag, capped at 30 days, one at a time.
  Measured: one day replays in about 3s, and the engine thread's timers stay
  on time both in a worker and in-process; the worker is for isolation of CPU,
  heap and SQLite handles over longer windows, not a cure for a stall.
- Found building it: Tools' "Run screening" button had never worked. It
  passed a pre-encoded JSON string that `api()` encoded again; the server
  requires an object and answered 400. Fixed, with a test pinning object
  bodies for every control call.

## 24.3 Stage 3 — act like a mature bot (touches orders; each amended first)

Listed for sequencing only; none is authorised to build until its own
amendment lands: modify a running grid through the 13.3 machine with
operator-chosen bounds and a plan preview; expose re-range now on the page;
one atomic Apply for non-geometry settings; stop with an exit choice (keep
orders, cancel and keep coin, cancel and sell maker-only).

### 24.3a Amendment 2026-09-17 — Re-range now, with the plan shown first

Authorised by the operator ("continue" after Stage 2). The server's manual
re-range (21.x `/api/control/rotate` with `kind: "rerange"`, the 13.3 machine,
scan-derived bounds, `disposeAuthorized: false`) already exists and is
confirmed server-side; the page never exposed it. This item exposes it, and
fixes what the confirmation shows:

- **Plan before confirmation.** The confirmation summary states the current
  and target range, the scan's age, how many resting orders will be cancelled
  (buys and sells), the held inventory's cost against
  `maxRotateInventoryQuote`, and that the bot restarts on the new grid and
  places its buys itself. Refusals the request would hit (inventory over the
  cap, no or stale scan, a transition in flight) are returned BEFORE any token
  is issued, not after the operator confirms.
- **The confirmation is bound to that plan.** The token carries a fingerprint
  of target bounds and scan timestamp. If a newer scan changes the plan between
  preview and confirm, execution is refused with "the plan changed since you
  were shown this" — the same mechanism config changes use.
- The button sits in the Engine card, is disabled during any lifecycle
  transition like Stop, and routes through the existing confirmation dialog.
- No change to the 13.3 machine, the cap, disposal (still never authorised
  from the page), or Stage B.

### 24.3b Amendment 2026-09-17 — Apply a chosen range to a running grid

Authorised by the operator ("continue" after the 24.3a review). Today a new
range typed in Grid settings is refused while any sell is resting (21.4's
geometry refusal), which leaves no way to move a running grid short of a
host-side edit. This routes the operator's own range through the same 13.3
machine 24.3a exposes (stop, flatten, reconcile, reconfigure, restart), which
cancels first and so never renumbers resting sells:

- `/api/control/rotate` with `kind: "rerange"` accepts an optional
  `lowerBound` and `upperBound`. Both or neither; one alone is refused.
  Neither keeps 24.3a's scan-derived plan unchanged.
- A chosen range is validated TWICE, at preview and again when the confirmed
  request executes: `buildConfig` over the running raw config with the new
  bounds (so spacing, budget and bound order are startup's own rules), and
  `rangeMarginViolation` at the live price, because a range the price does not
  sit a step inside would flatten the grid and then refuse to restart. No
  live price yet is a refusal, not a pass.
- The confirmation shows current and chosen range, the orders cancelled, that
  held coin is kept and not sold, and the inventory cap check — the same
  preview contract as 24.3a — bound to a fingerprint of the chosen bounds.
- Only the range moves. Number of grids, amount per order and budget still go
  through Save and Restart; the page says so when those boxes differ.
- The plan's `scanTs` is the request time for a chosen range (it is only ever
  logged), and its event reads as manual.
- Page: "Apply this range now" beside Save, enabled when the typed range
  differs from the running one and no transition is in flight.

### 24.3c Amendment 2026-09-17 — Save and restart as one confirmed action

Authorised by the operator's go-ahead for Stage 3. Save then Restart was two
actions, and a review found the trap between them (restarting over unsaved
edits kept the old grid). A new control action `apply` runs config's exact
validation (`validateConfigPatch`: allow-list, ceilings that only tighten,
resting-sell geometry refusal, live-price margin) and confirmation
fingerprint, writes atomically, and restarts after the response — the same
restart the Restart action performs, with the same stated consequences in its
summary. Destructive, so confirmed; refused mid-transition. The page makes
"Save and restart" the primary settings button, keeps "Save only", and moves
Restart to the Engine card so it is not mistaken for applying the form.

### 24.3d Amendment 2026-09-17 — Stop with an exit choice (two of three)

Grid products ask what happens to the orders at stop. Two answers already
exist server-side and are now offered together in the Engine card: "Stop,
leave orders resting" (the stop action) and "Cancel all orders and halt"
(the kill action, never gated, same as the masthead Halt; held coin is kept).

NOT built, deliberately: "sell held coin at stop". Selling inventory
maker-only can take many attempts and must survive a crash or restart part
way, which today exists only inside the persisted 13.3 rotation machine
(its DISPOSED step, `disposeInventoryCore`, the disposal ledger). A stop path
that sells without that persistence could double-sell or strand a partial
sale across a restart. It needs its own design and amendment first; the page
says it is not offered yet.

## 24.4 Non-goals

No multi-user, hosting, custody, multi-exchange or pricing. No APR or
projection (23.8). No trailing. No new decision path in Stages 1 and 2.

## 24.5 Build order (extends 23.9)

57. `/api/orders` and `/api/cycles`: allow-list, session gate, scope tests.
58. Activity card with Orders, Cycles, Fills and Log tabs.
59. Plain-language event mapping with a raw-text fallback, and its tests.
60. Health strip and bot summary.
61. Suggested settings from the persisted scan.
62. Background backtest job and its preview.
63. Re-range now (24.3a): plan preview in the confirmation, fingerprint-bound token, Engine card button.
64. Apply a chosen range to a running grid (24.3b): optional bounds on the manual re-range, double validation, Grid settings button.
65. Save and restart as one confirmed action (24.3c).
66. Stop with an exit choice, keep-or-cancel (24.3d); sell-at-stop deferred pending its own persisted design.

## Amendment 2026-09-24 — A restart never strands an existing grid (amends startup steps 4 and 6)

**What happened.** The canary ran until the host went to sleep on 2026-09-18.
It came back on 2026-09-22 with BTC about 12% above its range. Startup step 4
refused to start, before reconcile, before alerts, before the web page and
before autopilot, so nothing that could recenter the grid ever came up. The
container restarted 808 times over two days, and no alert was sent. Live has
the same trap: any restart while the price is outside the range leaves it
down, silent, with its resting orders unmanaged.

**The principle.** A restart must leave an existing grid exactly where a bot
that never stopped would be. A running bot whose price leaves the range does
not stop: in pause-buys mode it keeps its sells working and places no new
buys; in hard-halt mode it halts (cancel-all, protective SELL obligations
preserved). A restart now does the same thing, instead of refusing.

**A. A refusal to start is always heard.** Alerts are built before any
startup check that can refuse. Every startup refusal (config, filters, range,
ledger) sends one Telegram alert naming the reason. It is sent at most once
per 6 hours for the same reason, remembered across restarts, so the
supervisor's restart loop cannot spam. A successful start clears that
memory, so a later refusal for the same reason is alerted at once. The
restart cadence itself is unchanged: a fresh grid whose config is fixed on
disk starts on the next try.

**B. An existing grid starts out of range instead of refusing.**

- "Existing grid" means the ledger for this symbol and environment holds any
  open order, any held inventory, or any PENDING_PAIR. Shadow orders do not
  count: step 6 expires them at every restart.
- The grid must also be the one the last run traded: if its geometry (pair,
  lowerBound, upperBound, numGrids, recorded at each successful start)
  changed since then (a hand edit; every page path that moves the grid
  checks the margin first), the grid is judged as new and an out-of-range
  start refuses, touching nothing (review 2026-09-24: a typo must never
  become a cancel-all). Only geometry counts (review 2026-09-29): a risk
  limit or order size saved with Save and restart while out of range must
  not strand the grid in a refusal loop. A ledger from before the geometry
  was recorded falls back to the whole-config fingerprint. An empty ledger is a
  fresh grid: step 4 still refuses it (the config is simply wrong), with A's
  alert.
- The ledger is opened, and its startup checks run, before step 4.
- For an existing grid, step 4 no longer refuses. Whether it is outside
  [lowerBound, upperBound] is judged on the last CLOSED 1m candle, as the
  running check is, never on a single quote (review 2026-09-24: a quote poking
  past the edge must not hard-halt a grid the running bot would have kept). A
  quote that is not a positive price, or no closed candle, still refuses,
  which touches no order. If the close is outside, startup records that, and:
  - pause-buys mode: the engine starts with the range buy-pause ALREADY set,
    before `start()` arms anything. No buy is placed at startup. The pause
    lifts through the normal candle-close path once the price closes back
    inside the range.
  - hard-halt mode: the engine halts immediately after reconcile, through
    `haltNow`, before arming anything.
- If the price is inside the range but within one step of an edge (the
  margin rule), an existing grid starts normally: a running bot trades in
  that band, so a restarted one does too. The margin rule remains for fresh
  grids, saved settings and re-ranges.
- Reconcile, the websockets, the web page and autopilot (where enabled) all
  come up as usual, so the operator can see the true state and use Re-range
  now (24.3a). One alert says the bot started out of range, in which mode,
  and that buying is paused or the bot is halted.
- Nothing here re-ranges, sells or places anything by itself. Recentering is
  still the operator's action (24.3a, `recenter.sh`) or Stage B's where it is
  enabled. The re-range inventory cap still applies; a price below the range
  leaves the coin held, as Section 2 requires (no averaging down).

**Not changed.** Steps 1–3 still refuse as before (with A's alert). A
half-finished rotation still refuses to start. Live keeps Stage B off (11.14).

**Tests.** A fresh grid out of range refuses and alerts once. An existing grid
out of range above: starts, places no buy at startup, alerts; buys resume
after a closed candle back inside. Out of range below: same, and held coin is
not sold. Hard-halt mode: halts after reconcile, places nothing. The margin
band starts an existing grid normally. A second refusal within 6 hours sends
no second alert; a different reason does.

## Amendment 2026-09-24 build order (extends 24.5)

67. A: alerts before any refusing startup check; a refusal alert deduplicated per reason for 6 hours across restarts.
68. B: ledger opened before step 4; an existing grid starts out of range with buys paused before arming (or halts, in hard-halt mode); fresh grids still refuse.

## Amendment 2026-09-27 — Bot page tidy (amends 23.4–23.7 and 24.1 placement; no behaviour change)

The operator, from the first look at the rebuilt canary: the grid "floats" (the
ladder was `position: sticky` beside a settings column three times its
height) and the page is too wordy. Compared with Pionex, Binance and Bitsgap,
which put little prose on a running bot and keep history behind tabs. The
operator kept the 2026-09-17 side-by-side layout (grid beside its settings)
rather than a chart-first page.

- Desktop: the Grid card with the Engine card under it on the left, Grid
  settings on the right, then one full-width tabbed card. Nothing is sticky.
- The tabs: Orders, Cycles, Fills, Days, Performance, Log. Performance holds
  the Result figures, Equity (with its Section 22 figures and disclaimer,
  unchanged) and Price and grid. Every number stays; only where it sits moves.
  The headline stays Total PnL (23.1); no APR, no projection.
- Prose: no caption line above card titles, no numbered how-to. Notes that
  state a limit the operator must know (what stop does to orders, that selling
  at stop is not offered, what Restart and Re-range do) sit behind an ⓘ
  toggle beside the control, closed by default. The backtest caveat and the
  Section 22 disclaimer still show with their numbers.
- Nothing about any control, confirmation, endpoint or order path changes.

Build order: 69. Bot page tidy (this amendment).

## Amendment 2026-09-27b — Light theme (no behaviour change)

The operator asked for a light mode. The page follows the system theme by
default, with a System / Light / Dark choice beside Sign out, remembered in
that browser's localStorage only (a per-viewer convenience; an unavailable
store falls back to System). `web/theme.js`, a file because the CSP forbids
inline script, runs in the head before the stylesheet applies, so the page
never flashes the wrong theme.

The light palette keeps the three colour axes and one meaning per hue, and
meets the dark palette's rules: text pairs 4.5:1, lines and marks 3:1, at
least 30 degrees of hue between meanings. Text on filled chips and buttons
uses its own tokens (`--on-primary`, `--on-warn`, `--on-alarm`, `--on-text`,
`--on-live`) instead of the page colour, which the light theme makes light.
The page tests check both palettes.

Build order: 70. Light theme (this amendment).

## Amendment 2026-09-27c — Watch on the Bot page, change in Settings (no order-path change)

The operator: the Tools page is jargon they cannot read, grid settings do
not belong on the Bot page, and the Bot page should carry data that helps
watch the live market. This supersedes the 2026-09-17 and 2026-09-27
placement of Grid settings beside the grid.

**Bot page: watching.** Top to bottom: the masthead (unchanged), a Market
card, the grid ladder beside the Engine card, and the Activity tabs.

- Market card: a price chart of the last hours of closed 1m candles with
  every grid level drawn across it (buy levels and sell levels in their
  side colours) and the current price; beside it, what the regime gate
  measures, each reading against its limit in words: choppiness (volatility
  ratio vs volRatioMax), trend (EMA slope %/h vs emaSlopeMaxPct), spread (vs
  its rolling median, spreadMaxRatio), big-candle cooldown, warm-up. Then
  where the price sits in the range (% up the range, % to each edge) and the
  autopilot's next scan and last decision when it runs.
- Data: the gate already computes these values to decide; `GateStatus`
  gains a `metrics` object carrying them. It decides nothing new: `green`
  and `reasons` are unchanged. The chart reads `GET /api/market`, session
  gated like every read, allow-listed: `{ symbol, candles: [[openTime,
close], ...] }` from an in-memory ring of at most 360 closed candles, fed by
  the startup klines and the candles the market stream already delivers. No
  REST from the web path (23.3).

**Settings page (was Tools): changing.** Grid settings (moved, unchanged:
the same form, preview, backtest, risk limits and Save / Save and restart /
Apply this range now), then Bot setup in words (exchange, paper mode, pair,
auto-recenter, fee, range-exit behaviour and the other operator-facing
settings, with raw key names only inside a closed "All settings" list),
then Compare other pairs (was Candidates), Order size calculator (was
Sizing) and Text report. The route stays `#/config`.

Nothing about any control, confirmation, write endpoint or order changes.

Build order: 71. Bot page monitoring and Settings page (this amendment).

## Amendment 2026-09-27d — Exchange key safety moves into Settings (placement and wording only)

The operator could not tell what the Credentials tab was for. The 2026-08-14
key check is unchanged in every rule (snapshot only, no outbound call from a
request, never a key or fragment shown, no key input, never gates trading,
`unsupported`/`unknown`/`stale` never rendered as safe). Only its place and
words change:

- The Credentials tab and route go; `#/credentials` opens Settings. The check
  is an "Exchange key safety" card in Settings, under Bot setup. Each row says
  in plain words whether it is set safely and, when it is not, what to change
  on Binance (API Management). The provenance note sits behind an ⓘ.
- When a check is VERIFIED as not set safely, the Bot page's health strip
  shows an alarm item naming it (for example "withdrawals ON"). Unsupported,
  unknown, stale and failed add nothing there: no false green, and no alarm
  for what could not be checked. It reports only; trading is not gated.
- The page reads the persisted snapshot at most once a minute, on any page.

Build order: 72. Exchange key safety in Settings (this amendment).

## Amendment 2026-10-17 — A refused order is not an order of unknown fate; Layer 2 before the first order; a proven alert channel (amends Section 4 and startup step 8)

Found by a pre-live read of the order paths. None of it is visible on testnet,
whose balances are huge and whose book is nearly silent. Section 2 is not
touched: no order type, no level, no size changes.

1. **Refused orders (amends the "outcome unknown" rule in Section 4).** An
   error that PROVES the exchange did not place the order must not be treated
   as an order of unknown fate. The proof is an allow-list in
   `placementRefusal`, not "any 4xx", and each entry must also be a cause that
   can clear by waiting: insufficient balance (-2010, the whole message),
   rate limited (429, -1015), the market-following price band (-1013
   PERCENT_PRICE only) and clock skew (-1021). `-2010 Duplicate order sent` is
   a 4xx whose order may exist; every other -1013 (LOT_SIZE, PRICE_FILTER,
   NOTIONAL, invalid quantity) means our cached filters or rounding are wrong,
   is deterministic, and must not be retried forever; a network error, any
   5xx, -1006/-1007, 418 and every unrecognized code or wording stay unknown
   and still hard-halt. A proven refusal closes the write-ahead row REJECTED,
   leaves a pairing durable as PENDING_PAIR, pauses NEW BUYs for 10 minutes
   (then the grid tries again; re-extended while a pairing keeps being
   refused, because no new risk should be added while a protective SELL cannot
   be placed), and alerts once per window. It never cancels anything: a hard
   halt cancels every resting order, protective SELLs included, which is the
   wrong response to a BUY refused because a few losing cycles left less quote
   than `totalQuoteCapital`. **One exception:** a SELL refused for insufficient
   balance means the ledger holds base the account does not, which waiting
   does not fix; it is a ledger/exchange disagreement and quarantines (resting
   BUYs cancelled, SELLs kept, reconcile checks the account on restart). A
   refused pairing waits 60 s before its next attempt, starting from its FIRST
   refusal, so a persistent cause cannot write an order row and an event every
   2 s. Misclassifying a refusal the exchange did not make would leave a live
   order the ledger believes rejected, and reconcile would then quarantine on
   "local terminal, exchange OPEN": loud, never silent.
2. **Pairing retries (amends the retry rule in Section 4).** "Retry on each
   price tick" is bounded to one pass per pairing every 2 s (a pass is still up
   to 5 attempts). A pump makes our best ask lag the exchange's, and the
   refusals repeat; 50 book updates produced 250 placement calls before this.
   A reprice searches only in the favourable direction from the intended
   level, so a SELL never lands below the level its lot needs; the old search
   began at the far end of the ladder and could choose the level the lot was
   bought at. After the exchange rejects a level as would-match, the retry moves
   one level up for a SELL (down for a BUY) and logs it: our book cannot have
   changed while the engine holds its queue, so re-sending the same level
   re-sent the identical refused order up to five times.
3. **Layer 2 at startup (amends startup step 8).** The Layer-2 halts that read
   only the ledger (daily realized loss, unrealized loss on held inventory) are
   evaluated before `engine.start()` arms anything, and a breach starts the
   engine halted instead of armed. They were evaluated only at a candle close,
   so a restart after a loss-limit halt (including the supervised restart that
   follows a stale-data halt) re-armed and bought for up to a minute. The range
   rule is not repeated here: step 4 owns it. A consequence stated plainly: a
   restart while a loss limit is still breached cancels the resting orders
   immediately, which the next candle close did before; recover with
   `maxUnrealizedLossQuote`, a re-range, or disposal as always.
4. **Alert channel (amends startup step 1).** One alert is sent at startup and
   its delivery checked. A PERMANENT rejection (a 4xx other than 429: a wrong
   token or chat) refuses to start live (`useTestnet: false`, not shadow) and
   only warns on testnet and shadow. A TRANSIENT failure (network error, 429,
   5xx) only warns, even on live: it proves nothing about the credentials, and
   refusing would leave a supervised restart looping while live orders rest
   with nothing managing them. `telegramEnabled: false` is the operator's own
   choice and is not checked.

5. **Book updates are coalesced.** The regime gate still samples every update
   (its spread window needs them, and it is in-memory), but the engine keeps at
   most ONE book task queued and that task reads the latest book. A queue with
   one task per update grew without bound whenever the engine was slower than
   the stream, which a busy live pair is and testnet never is.
6. **Local order-rate guard.** The `X-MBX-ORDER-COUNT-10S` header of the latest
   order response is tracked. While it reads 45 or more of Binance's 50 and is
   still inside its own 10 s window, a BUY is not sent: it is refused locally,
   which pauses buys for 15 s without an alert (it clears by itself) and never
   backs a pairing off. A protective SELL is never held back by this guard; if
   the account really is over the limit Binance refuses it, and that real 429
   is handled as a refusal under item 1. Reads and cancels are never guarded.
7. **Refusal details settled in review.** A SELL refused for insufficient balance
   quarantines only if the account's base balance (free plus locked) really is
   below what the ledger says the bot owns, or cannot be read; otherwise it is
   the transient case (balance still locked by an order being replaced) and is
   retried like any refusal. The pairing retry gate is keyed by the pairing's
   source order (unique per PENDING_PAIR), so two pairings of one origin never
   share a gate. Neither the arming pass nor the retry pass continues once the
   engine is quarantined. A throw from the gate on a book update halts the
   engine. A Telegram check that cannot reach Telegram on live is repeated
   every 5 minutes, loudly, until it can. `formatReconcileReport` no longer
   prints an always-empty `adopted:` line.
8. **Live requires Telegram.** `buildConfig` refuses `telegramEnabled: false`
   when `useTestnet` is false and `shadowMode` is false, beside the existing
   autopilot-on-live refusal, so startup, the setup wizard and the web config
   writer all enforce it. With real money a halt, quarantine or refusal reaches
   the operator through Telegram and nothing else. Testnet and the shadow paper
   instance are exempt. The wizard defaults Telegram to yes on live.
9. **Round-3 review (the last before live).**
   - The live-requires-Telegram rule is judged on the EFFECTIVE mode: the image
     pins `SISYPHUS_FORCE_SHADOW` / `SISYPHUS_FORCE_TESTNET` make the paper and
     canary services safe after the file is read, so a volume file that says
     otherwise must not stop them (`buildConfig` skips the rule under a pin).
   - Its own refusal is alerted: the top-level refusal path treated
     `telegramEnabled: false` as "do not alert", which is exactly the config the
     rule refuses, so a supervised restart would have looped in silence.
   - The setup wizard does not ask about Telegram on live; it is not optional.
   - On live, a Telegram that cannot be reached at startup HOLDS new buys until
     a send succeeds (protective sells and pairings keep working): the bot may
     keep what it has, but never adds risk while nobody can be told. The 5-minute
     recheck cannot overlap itself.
   - A SELL refused for insufficient balance while the account does hold the
     base is retried, but five refusals in a row quarantine: an unexplained
     ledger/exchange disagreement must not sit with an unprotected lot.
   - A throw from the regime gate on a book update halts THROUGH the engine
     queue, so a placement already in flight finishes before the cancel-all.
   - The local order-rate guard is a typed error (`LocalOrderRateGuard`), not a
     message matched by regex, and gives its pairing a short retry gate.

Build order: 73. Refused orders, bounded pairing retries, reprice direction. 74.
Layer 2 at startup. 75. Alert channel proof at startup. 76. Coalesced book updates and the local order-rate guard. 77. Review refinements (item 7). 78. Live requires Telegram (item 8). 79. Round-3 review fixes (item 9).

## Amendment 2026-12-23 — Halts stay halted, held coin survives a range change, reconnects are serialized (amends Sections 3 and 4, 13.3 and 24.3a/b)

Found by a whole-repo review; approved by the operator as one testnet batch.
Section 2 is not touched: a paired SELL still goes one level above its BUY on
the grid that bought it. Item 3 only decides where a lot goes when that grid no
longer exists, which nothing specified.

1. **A stale-data exit never undoes another halt (amends Section 3).** Stale
   market data still halts and exits for a supervised restart, but only when
   staleness is what halted the bot. If it was already halted, or the kill
   switch is pressed while the stale halt is cleaning up, the process stays up
   and halted until the operator restarts it. A kill also survives a crash or a
   host reboot (Amendment 2026-12-23d); other halts do not.
2. **Nothing is placed after a halt.** The halt latch is checked at the REST
   boundary, for BUYs and SELLs alike, and by the arming loop. A placement
   already on the wire when the halt begins can land after cancel-all, so the
   cleanup waits for that one call and then issues a second cancel-all. If it
   was a SELL, its obligation is preserved first, as for every other SELL.
3. **A lot from an older grid is never offered below its cost.** Its SELL goes
   to the level its price translates to, but never lower than the first level
   that covers its unit cost plus the sell fee. If no level of the current
   range does, the lot is HELD as PENDING_PAIR and alerted, not sold. The
   trade-off: a held lot can wait a long time. It still counts toward the
   capital cap and the unrealized-loss halt.
4. **A re-range keeps held coin (completes the 2026-08-01 RR5 amendment).**
   Unless disposal was authorized, a RERANGE carries every unsold lot across as
   its PENDING_PAIR and the new session places it under item 3. The machine no
   longer applies `maxRotateInventoryQuote` to a RERANGE, nor folds its lots
   into disposal: both stopped the machine after the engine was already down.
   The cap still guards the page and CLI requests before anything stops, and a
   rotation to another symbol is unchanged.
5. **The reconnect reconcile runs inside the engine queue.** Run beside it, a
   SELL being placed was closed as never-placed while live on the exchange, and
   a fill landing mid-snapshot read as a disagreement and quarantined.
6. **Startup reconciles again once the fill feed is subscribed (amends startup
   step 7).** A fill between step 6 and the subscription was otherwise unseen
   until the next reconnect, up to 24 hours. It refuses exactly as step 6 does.
7. **A failed reconnect reconcile is retried every 60 s** while its gap is
   still the current one, and alerted once per gap. It is not retried once the
   engine is halted or quarantined; an HTTP 418 hard-halts (Section 3).

Build order: 80. Halts (items 1, 2). 81. Lots across grids (items 3, 4). 82.
Reconnect and startup reconcile (items 5, 6, 7).

## Amendment 2026-12-23b — Paper trading agent and ±20% range trial (amends Section 3, 11.10, 11.12, 11.16, 12.0 and 12.2)

Approved by the operator with all three steps. Section 2 is not touched. `useTestnet`, the Layer 2 halts and every order path of
the real bot are unchanged.

**1. What changes in the "no LLM" rule**

The ban stays for live, canary, testnet, the paper service, rotation, the
scanner and the autopilot. One exception: **one variant in the shadow lab may be
steered by an LLM, with simulated fills only.** A good result does not
authorize anything beyond the lab. That would need its own amendment.

Rebuttal required by 18.4 (17.3 re-read; its refusal of martingale and DCA stands):

- The ban exists because decisions must be auditable and replayable. In the lab
  a bad decision costs no money, so the harm it prevents is absent there.
- Replay is weakened, and this does not hide it. The same input can give a
  different answer. What can be replayed is the recorded answer: the exact input
  and output are stored, and the rules that apply them are deterministic.
- Backtests cannot answer the question, because the model may already know what
  past prices did. Only new data counts.

**2. The variants**

All three start together, on one USDT pair, with live market data, simulated
fills and the same capital, order size, 10 grids, fee and halts.

| Variant | Range                 | Steered by                     |
| ------- | --------------------- | ------------------------------ |
| `rules` | ±8% around the price  | rules only                     |
| `wide`  | ±20% around the price | rules only                     |
| `agent` | starts at ±20%        | the same rules, plus the agent |

`rules` stands in for today's bot. `wide` tests the range width. `agent` against
`wide` tests the agent alone.

Every variant re-centres at its own current width when 13.3 RR1–RR6 pass. The
lab did not re-range before, so without this a three-month trial would only
measure which fixed range the price happened to stay in. RR6 is kept as it
is, so a variant holding coin that no level can sell does not re-centre until
that coin is sold.

**3. One lab mechanism: halt and rebuild**

A range change, a pause and a restart all use the same path: halt the variant
(which cancels its orders and keeps held coin as PENDING_PAIR), then rebuild it
from its own database. Held coin follows Amendment 2026-12-23 item 3: it is
never offered below cost, and is held if the new range does not cover it.

- **Restart keeps held coin (defect fix).** A lab restart used to
  expire the simulated SELLs and never replace them, stranding held coin. Leftover
  protective SELLs become PENDING_PAIR before their rows are expired. The paper
  service has the same startup code and gets the same fix.
- **Stale data no longer ends the trial.** One stale feed used to halt
  every variant until someone restarted the lab. The lab now exits with an error
  instead, and the `lab` service in `compose.yaml` restarts it.
- **Any halt that is not a rebuild is final**, for every lab variant. It is
  stored, survives restarts, and the variant stays halted to the end of the
  trial, valued at the market price.
- Leaving the range pauses a trial variant's buys and does not halt it:
  re-centring exists for that moment, and a halt is final.
- The current width, bounds and pause are stored and restored.

**4. What the agent can do**

It is called at 00:00, 06:00, 12:00 and 18:00 UTC and picks one action:

- `keep`: change nothing.
- `pause_buys`: cancel resting buys and place no new ones. Held coin can still sell.
- `resume_buys`: allow buys again. The regime gate must still be green.
- `set_range`: re-centre at ±8%, ±12% or ±20%. RR3–RR6 must pass: at least 48
  hours apart, at most 4 in 30 days shared with the automatic ones, the new top
  covers average cost, and not near a halt.

It cannot set prices or order sizes, choose a pair, sell held coin, or change or
clear a halt. A disallowed action is logged as refused and nothing changes.

**5. What the agent sees**

Daily candles for 90 days and hourly candles for 48 hours, the regime gate
readings, its own state (width, position in range, held coin, unrealized and
realized profit, changes left) and its last five decisions. Prices are sent as a
percentage of the current price and money as a percentage of capital. The pair,
account details, keys and the other variants' results are not sent. No news,
social media, web access or tools: planted text could steer it.

**6. The call**

- One HTTP call over built-in `fetch`, so no new dependency. The provider, model
  and token limit are in Amendment 2026-12-23d, item 2. The model, prompt and
  effort are fixed for the whole trial; changing any of them restarts it.
- The answer is JSON matching a fixed schema: `action`, `widthPct` (8, 12, 20 or
  null) and `reason`. Code checks it again before use.
- One attempt, 120-second timeout, no retry. A timeout, HTTP error, invalid
  answer or any status other than `completed` means `keep`. No fallback
  model: a second model's decisions would blur the result.
- The call never blocks market data or the engines.
- Three failures in a row lift an agent pause, so an outage cannot leave the
  variant stuck. It then runs exactly like `wide` at its current width.
- A 5 USD monthly cap (25 before 2026-12-23d), checked before each call against recorded usage plus the
  most the next call can cost. At the cap, calls stop until the next month.

**7. Security**

- The key is `OPENAI_API_KEY` (2026-12-23d), read from the environment of the lab process
  only. It is never in config, a database, a log or an error message. Use a
  separate key with a spending limit set at the provider.
- The lab still holds no Binance key. Its gateway can only simulate.
- `api.openai.com` (2026-12-23d) is the one new outbound host, and the only exception to
  11.12. If no variant is named as the agent, no call is made.

**8. Records and report**

Each call is stored as an event in the agent's database: time, model, full
input, raw answer, action, applied or refused and why, tokens and cost.

`npm run lab -- --report` adds, per variant: total profit (realized plus
unrealized), largest drawdown, cycles, days halted and re-ranges. For the agent
it also shows calls, failures, refusals, and profit before and after API cost.

**9. Decision rule, fixed before the start**

- Read the result once, at 90 days. If the leading variant has under 30 cycles,
  extend once to 120 days. Still under 30 means no result.
- `wide` passes if its total profit beats `rules` and its largest drawdown is no
  worse. Adopting ±20% on the real bot is then a separate amendment, because
  re-ranges would have to keep that width.
- `agent` passes only if it beats both `wide` and `rules` after API cost, with a
  drawdown no worse than `wide`. A pass allows a second trial, not live use.
- One 90-day run on one pair is a screening test, not proof.

**10. Tests**

Each needs a test that fails when the rule is broken: held coin survives a
restart, a pause and a range change with exactly one SELL; a pause leaves no
resting buys; a Layer 2 halt survives a restart; every failure in item 6 means
`keep`; refused actions change nothing; the spending cap stops the call; the key
never appears in a log, event or error; the real bot cannot load the agent.

**11. Not included**

Live or testnet orders by the agent, choice of pair, news input, more than one
agent, a web page for it, and agent runs in the backtester.

Build order: 83. Halt and rebuild, restart and stale-data fixes (item 3). 84.
±8% and ±20% variants with re-centring, and the report (items 2, 8, 9). 85. The
agent (items 4 to 8).

**Review fixes (2026-12-23), found by `/code-review` on steps 80 to 85**

- The `lab` service sits behind the Compose profile `lab`. Its required env file
  otherwise failed every Compose command, so a reboot could not bring live back.
  The boot unit therefore does not start the lab.
- Simulated trade ids continue from the ledger. They restarted at 1 with every
  session, and the ledger dropped the reused ones as duplicates, fee included.
- A rotation or re-range is refused while an imported SELL with no recorded BUY
  is open, before the engine stops and again before cancel-all. Its coin has no
  BUY to carry across, so cancelling it would leave it unprotected.

## Amendment 2026-12-23c — No buy at the top level (clarifies Section 2)

Approved by the operator. Section 2 pairs every BUY at level `i` with a SELL at
`i+1`. The top level has no `i+1`, so no BUY is placed there. With the price just
above the range the engine used to place one, sell it at the same price and lose
both fees. "Every level strictly below current price" now means every level that
has one above it. At most `numGrids` buys rest, which is what the capital check
already assumes. A top-level BUY already resting from an older version is left
alone.

Build order: 86.

## Amendment 2026-12-23d — Kill survives a restart; the paper agent uses OpenAI

Approved by the operator. Section 2, `useTestnet` and the dependencies are
unchanged. The trial has not started, so its settings can still change.

**1. Kill survives a restart (amends Sections 3, 4 and 2026-12-23 item 1)**

- Pressing the kill switch, on the dashboard or the control page, records the
  time in the ledger before the halt begins. If that write fails, the halt still
  happens and the failure is logged.
- Every later start reads it before any missed fill is replayed. The bot
  reconciles, cancels resting orders, places nothing and stays up, halted. A fill
  missed meanwhile keeps its coin as PENDING_PAIR and gets its SELL after the
  resume.
- Only a person resumes: Restart, Save and restart, or a confirmed re-range or
  rotation on the control page, each of which says that it resumes trading; or
  `npm run resume` with the bot stopped, which refuses while it runs.
- Stop, a crash, a reboot, `docker compose up`, the autopilot, and `rotate` or
  `recenter.sh` from the command line never resume a killed bot.
- `npm run flatten` is unchanged: it cancels orders and records no kill, because
  it must work without the database.
- Loss-limit and other halts keep their existing rules.

**2. The paper agent calls OpenAI (amends 2026-12-23b items 5 to 7)**

- Model `gpt-6-luna` through the Responses API, medium effort, strict JSON
  schema, `store: false`, standard service tier. No other model has a price in
  the code, so no other is accepted.
- The price used, 0.10 USD in and 0.50 USD out per million tokens, came from
  search results and must be confirmed on the provider's page before the start.
- At most 25,000 output tokens a call, because reasoning counts towards it. All
  124 calls of a month at that maximum cost under 2 USD, so the cap is 5 USD.
- The model that answered is recorded with each call. A name can be pointed at a
  newer version during the trial, and the record shows it.
- A refusal, an incomplete or failed answer means `keep`, like any failure.

**3. Could the result be luck? (adds to 2026-12-23b items 8 and 9)**

- Each variant stores its total profit after API cost once a day.
- From 28 days, the report shows `wide` minus `rules` and `agent` minus `wide`
  with a 90% range: the trial's own daily differences, redrawn 2,000 times in
  blocks of 7 days. If the range includes zero it says "could be luck".
- It is information only. The pass rule in item 9 is unchanged, but a pass that
  "could be luck" is not a reason to change the real bot.
- It cannot show that another pair or another period would give the same result.

Build order: 87. Kill (item 1). 88. OpenAI and the range (items 2 and 3).

**Review fix (2026-12-23), found by `/code-review` on steps 86 to 88**

- A Stop or Restart pressed during any halt's cancel-all runs when the cancel-all
  ends, whoever started the halt. After a startup, loss-limit or stale-data halt
  it was queued and never run; after stale data the bot restarted instead.

## Amendment 2026-12-23e — Daily signal for a grid run by hand

The operator runs Binance's own Spot Grid by hand and asked for a daily alert.
`npm run grid-signal` is separate from the bot: no Binance key, no orders, no
ledger, and nothing in Sections 2 and 3 reads it. It does not change how
Sisyphus trades.

- **START:** BTCUSDT closed above its 50-day average two days in a row (daily
  candles, 00:00 UTC). **CLOSE:** one close below it. Otherwise KEEP RUNNING or WAIT.
- START and KEEP RUNNING give the settings: -20% to +40%, 10 grids, stop-loss -25%.
- It does not know whether a grid is running, so WAIT repeats "close it" in case
  a CLOSE was missed.
- Missing, late or invalid candles send CHECK FAILED, never a signal.

Build order: 89. Daily signal.

## Amendment 2026-12-24 — Two tracks by hand: position check and results log

Extends 2026-12-23e. Still no Binance key, no orders, no ledger, and nothing in
Sections 2 and 3 reads it.

- Two tracks follow the same daily signal: trend (50%, buy on START, sell on CLOSE)
  and grid (20%, Binance's own Spot Grid). 30% stays in USDT.
- `npm run tracks` records what the operator opened, closed or was stopped out of,
  in `tracks.json` in the working directory. A price that does not fit the current
  BTC price is refused.
- **Position check**, in the daily message: reset the grid after 24 hourly closes in
  a row above its upper limit, only while the signal is START or KEEP RUNNING; report
  a stop-loss price that was reached, and say to close the track if it did not sell; hold a 7-day wait per track after a stop.
- **Results log:** the operator enters the total weekly. It is compared with the
  starting money and with holding BTC. At -35% the message says to close both tracks
  and stop for good, until a new `start`. Money added or taken out moves the
  comparison in proportion, so earlier losses still count.
- If only the position check fails, the signal still goes out with a warning. If the
  record cannot be read, the message never says to buy.

Build order: 90. Position check and results log.

## Amendment 2026-12-24b — Trend trader (real money, no testnet run)

The operator asked for the trend track to trade by itself, on the live exchange, and
decided to skip the testnet run. This covers `src/trend.ts` only. Sisyphus keeps
`useTestnet: true`, Section 2 and its `LIMIT_MAKER`-only rule.

- Own API key, state file, volume and compose service. It shares no ledger or order
  with Sisyphus.
- START or KEEP RUNNING with nothing held: one MARKET buy of its own cash, then a
  `STOP_LOSS` order at 75% of the average buy price. Any other signal: cancel the
  stop, MARKET sell of the BTC it bought. At most one buy per signal day.
- An order is recorded before it is sent, and booked from Binance's own trade list.
  While its result is unknown, nothing else is ordered.
- After a stop-loss: no buy for 7 days, also after a new `start`. A sale is
  tried 3 times; BTC still left over gets its stop-loss back in the same run. While BTC may
  be unprotected, each step keeps trying for 3 minutes, not until the next hourly run. At -50% of its own money, after `sell-all`,
  or when its BTC is missing: stopped until a new `start`. It never adds to a losing
  position.
- `sell-all` waits for a busy hourly run, then records the stop before it contacts Binance,
  so an exchange failure cannot lose it. If it could not record it, it says so.
- `start` refuses a key that can withdraw, is not tied to an IP address or has any other
  permission on than reading and Spot, known to this code or not. `/api/v3/order/test` checks both orders without placing them.
- Runs hourly from cron. Exit 1 on any problem, so an outside watchdog also reports it.

Build order: 91. Trend trader.

## Amendment 2026-12-24c — Control page for the trend trader

The operator wants to control the trend trader from a web page on their server, private
through Tailscale, with the password asked again for sensitive actions. This covers
`src/trendWeb.ts` and `web/trend.*`. Sisyphus's own page keeps its behaviour.

- One service stays up and replaces the cron lines of 2026-12-24b: a check every hour at
  minute 7 and at start-up, a retry 5 minutes after a failed one, the daily message once
  after the first check that follows 00:07 UTC, and a ping to `WATCHDOG_URL` after each good check.
- The page uses the same commands, lock and record as `npm run trend`. It has Section 21's
  sign-in, lockout, CSRF header, security headers and login alert (shared code).
- Asked again for the password, checked by the server with the same lockout: start (also a
  changed amount), resume, sell everything, and restarting the count of results.
  Not asked: check now, pause, recording the hand-run grid and totals.
- After an IP ban (HTTP 418) it sends nothing until the time Binance gives, or for an hour
  when it gives none, and then goes on by itself. The daily message counts as sent only when
  its check worked; a failure is told once and the next check tries again.
- New: pause. No new buy; what it holds keeps its stop-loss and is still sold on CLOSE.
- Sell everything waits for a running check, says that nothing is stopped yet, and can be
  cancelled until it has its turn. A sale that could not start is also reported on Telegram.
- The page never shows, takes or changes an API key. It listens on 127.0.0.1:8790 of the host only.

Build order: 92. Control page for the trend trader.

## Amendment 2026-12-25 — Choice of coin, with an AI analysis

The operator wants to choose which coins the trend trader trades, helped by an AI analysis that
is ready when they sign in. This changes 2026-12-24b and 24c (BTC only) and lifts, for this page
only, two limits of 2026-12-23b: choice of pair, and no AI next to the live bot. Sisyphus is unchanged.

**1. Up to three coins**

- Each coin has its own money, record, lock, stop-loss, 7-day wait and -50% limit, under the
  rules of 2026-12-24b. BTC keeps `trend.json`; another coin uses `trend-COIN.json`.
- At most 3 coins trade at once. A coin that is stopped and holds nothing does not count.
- `start` also needs enough free USDT for what the other coins have not spent yet.
- The hourly check takes the coins one after another. A problem with one does not keep the
  others from being checked.
- Commands name a coin. Without one, `run`, `sell-all`, `pause` and `resume` mean every coin,
  and `start` means BTC.

**2. The list of coins** (`src/coins.ts`)

- Once a day after the daily close: the 10 USDT coins with the highest trading volume over 30
  days. Left out: stablecoins, wrapped coins, gold, and coins with less than 14 months of prices.
- For each: signal, volume, usual daily move, price change and the result of the trader's own
  rule over 12 months, after costs. The page's `start` accepts only BTC, a coin on the list or a coin
  with a record.

**3. The AI's view**

- One OpenAI call a day with the model, price table and 5 USD monthly cap of 2026-12-23d. The
  key is `OPENAI_API_KEY` in `env/trend.env`; without it the list works on its own. A failed call is
  tried at most 3 times a day.
- It gets the numbers of the list and nothing about the account, money, positions or keys. It
  answers with none, one or two coins from the list, the reason and the main risk.
- It cannot start, stop, buy or sell. Nothing in the trader reads its answer; only the operator
  chooses, with the password. A failure is shown on the page and never counts as a failed check.
- Its picks are stored. After 30 days each is compared with BTC over the same days, and the page
  shows the average.

**4. Out of scope**

Automatic switching between coins, news, other exchanges, and more than one AI call a day.

Build order: 93. Choice of coin (items 1 to 3).

## Amendment 2026-12-25b — One command at a time

The code review of 2026-12-25 found that coins trading side by side in one account can get in
each other's way. This replaces the lock per coin of 2026-12-25 and "sell everything waits for
a running check" of 2026-12-24c.

- All commands, from the page and the terminal, share one lock for the whole account. So two
  starts never count the same USDT or pass the limit of 3 coins together, and no coin is
  bought or sold while another one waits for its stop-loss.
- `start`, `pause`, `resume` and `sell-all` wait for their turn and can be cancelled until they have it. The
  hourly check does not wait; it gives way between coins and comes back a minute later.
- Selling everything is one command. When it has its turn it stops every coin, then sells them
  one after another, then reports. It cancels a start, pause or resume that still waits.
- A coin that is stopped and empty is no longer checked. A damaged record is reported for its own
  coin only. An error outside the trader itself is a failed check and does not end the service.

Build order: 94. One command at a time.

## Amendment 2026-12-25c — Bots, one shared result, and room for a second strategy

The operator asked for a platform with several strategies that they may publish later, and approved
this order: the review's fixes (94), this amendment, then the dip buyer, then an automatic grid that
runs only in an uptrend. The last two are built only after going back to the operator, and every
step is reviewed before real money.

**1. A bot is a coin, a strategy and its own money**

The page shows each running coin of the trend trader as one bot. "Trend" is the only strategy for now.
Records, orders and rules of a single bot are unchanged.

**2. One result for all bots (`bots.json`)**

- After each check: what all bots earned or lost since the count began, and what the same money
  would have done in BTC, bought on the days it was put in. Every check is kept for 3 days, before
  that the last one of each day.
- Only the operator's own money counts as put in: the most that was in bots at once. Money that
  bots earned and that starts again is not new money. A new start on a coin keeps its old result.
- The daily message says the result in one sentence.

**3. One loss limit for all bots: -40%**

- When all bots together have lost 40% of the operator's own money, every bot sells and stops. The next
  start begins a new count. The limit of -50% for one bot stays; a single bot now stops at -40%.
- In tests on 1 to 3 coins since 2018 it was reached in 1 to 7 of 100 12-month periods. -35% was
  reached in ordinary bad months and is too strict.
- It is checked once an hour, so a sudden fall can end below it. The limit is written down before the
  first sale: if the sale is cut off, the next check goes on. A damaged `bots.json` or an unreadable
  record is a failed check and blocks a start; it never counts as "no loss".

**4. The page**

- Home: the result in one sentence, the chart against BTC, the shared limit, "Sell everything" and one
  card for each bot. New bot: the coin list and AI view, what the strategy did on the chosen coin over the last 12
  months next to just holding, and the start. By hand: the grid on Binance and the weekly total. History.
- A failure or stop shows above every page.

**5. The rule against buying more on the way down**

17.3 refuses "Martingale/DCA, permanently". The operator approved one exception, only for the bots of
this trader and never for Sisyphus's grid: the **dip buyer** may buy in equal parts while the price
dips, up to a maximum set at the start, only while the coin is in an uptrend, and with a stop-loss.
A buy that is bigger than the one before it stays refused, and so does buying without a maximum.

Build order: 95. Bots, the shared result and limit, and the new page (items 1 to 4).
Then: 96. Dip buyer. 97. Automatic grid in an uptrend.

## Amendment 2026-12-25d — The shared limit looks at running bots only

A review of 95 found that the shared limit could sell bots when it should not, or stay too large to
ever trigger, because it was worked out from the whole history. This replaces items 2 and 3 of
Amendment 2026-12-25c where they differ.

- **The limit.** Every bot sells and stops when the bots that run now are together down 40% of the
  money they were given. Nothing else counts: no old loss, no earlier and larger amount. It needs no
  stored history, so it also works when `bots.json` is damaged. A single bot always stops at -40%.
- **What this gives up.** A bot that has stopped no longer counts, so three bots that fail one after
  the other can lose about 47% together instead of 40%. A new start always begins with a full limit.
- **What a coin counts for.** Its market price, or its stop-loss price if that is higher and the order is
  on Binance: below that price the order has sold. While the result of an order is not known, the limit
  waits and the bot's own check reports the problem.
- **A coin sold or moved by hand** counts at the market price of that moment, because the operator has
  the coin or its money. The bot still stops.
- **The count.** `bots.json` keeps one result per bot, by coin and start. A bot that ended keeps its final
  result, and none can count twice after a restart. The count goes on after the limit was reached.
- If the limit or the count cannot be worked out, Telegram says so once a day.
- A sale cancels a waiting start or resume at once, so that neither holds it up. It cancels a waiting
  pause only when its own turn comes, so that the pause is not lost when the sale is cancelled.
- **After the limit.** The bots' records, and the page's own memory, keep when it was last reached. A bot
  from before that time that still runs, for example because the disk was full, is stopped at the start of
  its own next check: before it can buy, and whatever is wrong with another coin. A bot started since is
  left alone.
- **A new count,** also after `bots.json` was deleted, begins at zero for the bots that are there.

The page is tighter: names and scale beside the chart lines, facts in columns, no second price chart on
New bot, and on phones the pages in a bar at the bottom.

Build order: 96. The limit, the count and the page as above. The dip buyer (97) and the automatic grid
(98) follow after going back to the operator.

## Amendment 2026-12-25e — The dip buyer

The operator handed over the remaining decisions of this plan on 2026-12-25 ("U owned everything").
Item 5 of Amendment 2026-12-25c still binds: equal buys, a fixed maximum, an uptrend, a stop-loss.

**The rule.** The bot's money is split into 5 equal parts. The first is spent when the trend bot would buy.
Each next one is spent when an hourly check finds the price 4% or more below the last buy, one buy per
check. Everything is sold on a daily close below the average, or by one stop-loss order 25% under the
**first** buy. There is no profit target. At least 50 USDT, so that no part is too small to protect.

**Why this one.** 37 rules were tested with hourly prices of 8 coins since 2018, after costs, in 12-month
periods that start every two months. Average / worst tenth of the periods, in percent:

| Rule                            | Periods ending to 2022 | From 2023 |
| ------------------------------- | ---------------------- | --------- |
| Trend bot                       | 228 / -49              | 30 / -50  |
| **5 buys, 4% apart, no target** | 97 / -19               | 8 / -18   |
| 5 buys, 4% apart, sell at +6%   | 19 / -26               | 2 / -29   |
| 3 buys, 4% apart, sell at +12%  | 52 / -35               | 6 / -37   |

Selling at a small profit cut the gains and kept the losses. The dip buyer has no edge over the trend bot:
it risks less because less of its money is used. The page says that it earned less.

**What is new for the money.** After each further buy the stop-loss order must cover more coin. The old
order stays until the buy is booked, then it is cancelled and one for everything is placed at the same
price. Any check that finds an order for too little replaces it, so a crash in between is repaired.
BNB is refused: Binance takes other bots' fees from it, and a stop-loss for several buys could then be
refused. When losses leave parts too small for a stop-loss of 5 USDT, the bot stops and says so.
A coin has one bot at a time, whatever its strategy; the shared limit counts both alike.

**From the review of 96, fixed with this:** a stopped bot is sold without waiting for a signal; with a full
disk the message says that nothing was stopped or sold; a stopped coin without a price, or a bot that an
earlier limit missed, no longer affects the shared limit of the others.

Build order: 97. The dip buyer.

## Amendment 2026-12-25f — No automatic grid

Step 98 is not built. 12 automatic grids that run only in an uptrend were tested in the same way as the dip buyer
(levels 1, 2 or 3% apart, 5 or 10 on each side, with and without following the price up). Average /
worst tenth of the 12-month periods, in percent:

| Rule                                           | Periods ending to 2022 | From 2023 |
| ---------------------------------------------- | ---------------------- | --------- |
| Trend bot with half the money                  | 114 / -24              | 15 / -25  |
| Highest average to 2022: 5 a side, 3%, follows | 46 / -35               | 5 / -33   |
| Highest average since: 10 a side, 3%, follows  | 35 / -26               | 7 / -29   |

A smaller trend bot earned more at about the same risk. A grid would also need many resting orders at once,
the largest risk of a mistake with real money of anything here. The hand-run grid in Binance stays as it
is. This is opened again only if the operator asks, or with new evidence.
