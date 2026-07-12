# GridBot — Build Specification

**Purpose of this document**: This is the single source of truth for building GridBot. It is written to be executed by Claude Code phase by phase. Do not skip phases. Each phase has acceptance criteria that must pass before the next phase begins.

---

## 1. Project intent and honest framing

GridBot is a self-hosted automated grid trading bot for **Binance Spot**, running on the owner's PC.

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

| Check | Rule (defaults, all configurable) |
|---|---|
| Volatility ratio | stdev of 1m log returns over last 30 min vs last 6 h baseline; RED if ratio > 3.0 |
| Spike cooldown | any single 1m candle range ≥ 1.5% → RED for 15 min |
| Spread anomaly | current bid-ask spread > 3.0× its rolling median (liquidity withdrawal tell) → RED |
| Trend filter | EMA(200, 1m) slope over last hour; RED if abs slope > 0.8%/h (grids lose in trends) |
| Warm-up | RED until baseline window has enough candles |

> **Scope note**: Layer 1 blocks *new* order placement only. The pre-placed buy ladder still rests on the book and can fill during a downtrend — this is inherent to grid trading (canceling resting orders would defeat the strategy). The trend filter prevents *re-arming* into a trend; it does not prevent the first leg down. The unrealized-loss halt in Layer 2 is the backstop for sustained adverse fills.

### Layer 2 — Hard halts (cancel-all + stop + alert; manual restart required)
| Trigger | Action |
|---|---|
| Realized daily loss ≥ `maxDailyLossQuote` | halt |
| Unrealized loss on bot-held inventory ≥ `maxUnrealizedLossQuote` (mark-to-market of base quantity the bot bought and still holds, vs its actual cost) | halt — cancel-all + stop, but **never** market-sell inventory to "get flat"; disposal after a halt is a manual decision |
| Price closes outside [lowerBound, upperBound] | halt (pause-buys-only mode is a config option) |
| Market connection unresponsive > 10 s | halt — never trade blind. A *quiet* market is not stale (bookTicker only emits on best-bid/ask changes; testnet is often silent for long stretches): past half the window the watchdog probes with a WebSocket ping, and a pong proves the last price is still current. Only a connection that sends nothing and answers nothing for the full window halts. |
| Reconciliation mismatch that can't be mechanically repaired | halt — never guess and continue |
| HTTP 418 from Binance | halt — do NOT retry (extends the ban) |
| WebSocket reconnect failures beyond retry budget | halt |

Every gate transition (green→red, red→green) and every halt is logged and pushed to Telegram.

**Do not put an LLM in the trade decision loop.** Deterministic, auditable rules only. (An LLM-generated daily plain-English summary report is an acceptable optional later feature — reporting layer, never decision layer.)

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

**Write-ahead ordering**: record an order in SQLite with status `PENDING_NEW` *before* the API call; update from the response and from executionReports. This makes crash windows detectable.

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

| Phase | Environment | Duration | Pass criteria |
|---|---|---|---|
| 1 | **Binance Spot Testnet** (`testnet.binance.vision`) | 1–2 weeks | Full order lifecycle works; filters never rejected; ≥10 deliberate kill/restart cycles reconcile cleanly; kill switch and all halt paths fire and alert correctly. Note: testnet fills are fake-liquidity — this validates code, not economics. |
| 2 | **Shadow mode on LIVE data** | 1 week | Realistic fill-frequency and gate statistics collected; gate goes red during at least one genuinely volatile period and reasons make sense. |
| 3 | **Live micro** ($10 orders, ≤$120 total) | 4+ weeks | Zero reconciliation mismatches; halts behave during ≥1 volatile event; net PnL after actual fees tracked and honest (positive not required to pass — *correct accounting* is what's being validated). |
| 4 | Scaling discussion | — | Only after 1–3 pass. Separate decision, not part of this build. |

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
