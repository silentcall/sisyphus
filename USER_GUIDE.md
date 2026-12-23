# Sisyphus User Guide

A step-by-step walkthrough from a bare machine to a running bot. For the
design rationale behind any of this, see [BUILD_SPEC.md](BUILD_SPEC.md); for
the terse command reference, see the [README](README.md).

---

## 1. Requirements

- **Node.js ≥ 22** — check with `node -v`.
- **A Binance account.** Start on the [Spot Testnet](https://testnet.binance.vision)
  — the bot defaults to testnet (`useTestnet: true`) and stays there until you
  deliberately flip it.
- Nothing else. Sisyphus has exactly four runtime dependencies
  (`better-sqlite3`, `ink`, `react`, `ws`) and no external services beyond
  Binance itself and optional Telegram notifications.

## 2. Installing dependencies

```sh
git clone <this repo>       # if you don't already have it locally
cd sisyphus
npm install
```

That's it — `npm install` pulls the four pinned runtime deps plus dev
tooling (TypeScript, test types). No Docker, no database server (SQLite is
file-based, created automatically).

## 3. Creating your API key (read before anything else)

**Testnet first, always.** A key created wrong is the single biggest risk in
running this bot.

1. Create a key at <https://testnet.binance.vision> and complete Validation
   Phase 1 (below) before even thinking about a live key.
2. When — and only when — you eventually create a **live** key:
   - Enable **Spot trading only**. No margin, no futures, no transfers.
   - **Withdrawals: DISABLED.** The bot never needs them.
   - **IP whitelist** it to the public IP of the machine running Sisyphus.
3. Copy `.env.example` to `.env` and fill in the key/secret (see step 5). `.env`
   is git-ignored — keep it that way. Never commit it, never paste its
   contents anywhere.
4. If a key ever leaks into a commit, log, or paste: **revoke and rotate it
   immediately.**

## 4. Setup — the easy way

```sh
npm run setup
```

This interactive wizard asks for everything: mode (testnet/live), symbol,
grid range (with a live-price suggestion), order sizes, fees, Telegram
alerts, and API keys (hidden input). It validates with the same rules the bot
enforces at startup and writes:

- `gridbot.config.json` — your trading config
- `.env` (created with `0600` permissions) — your credentials

## 5. Setup — by hand (equivalent to the wizard)

```sh
cp .env.example .env
cp gridbot.config.example.json gridbot.config.json
```

Then edit both files:

**`.env`**

```
BINANCE_API_KEY=...
BINANCE_API_SECRET=...
# optional:
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
```

**`gridbot.config.json`** — only `lowerBound` and `upperBound` are required
(no defaults; everything else falls back to BUILD_SPEC.md Section 5
defaults). Example:

```json
{
  "useTestnet": true,
  "shadowMode": false,
  "symbol": "BTCUSDT",
  "lowerBound": 60000,
  "upperBound": 70000,
  "numGrids": 10,
  "quotePerOrder": 10,
  "totalQuoteCapital": 120,
  "feePctPerSide": 0.001
}
```

Unknown keys are rejected on purpose — a typo fails loudly instead of
silently falling back to a default.

Startup validation refuses to run (listing _all_ problems at once) if, among
other things:

- the grid step is smaller than `minSpacingFeeMultiple` × round-trip fee,
- `numGrids × quotePerOrder` exceeds `totalQuoteCapital`,
- bounds are missing, inverted, or out of range.

## 6. Fees — read this before picking a grid step

Every completed cycle pays two maker fees (buy + sell): 0.20% round trip at
Binance's standard 0.10%/side. **Enable the BNB fee discount** (hold a small
BNB balance, turn on "Use BNB for fees") to drop that to 0.075%/side. The
startup check enforces your grid step is wide enough relative to fees and
refuses to start otherwise.

## 7. Running the bot

```sh
npm start                # menu-driven app: Setup / Start / Flatten / Events
npm run bot               # run the engine directly (dashboard in a TTY,
                           # plain logs under nohup/headless)
npm run bot:supervised    # same, but auto-restarts after a stale-data halt
                           # or transient startup failure
```

Dashboard keys: `k` twice within 3s = kill switch (cancel all, halt). It stays
halted through any restart until you press Restart on the control page, or stop
the bot and run `npm run resume`. `q` = graceful shutdown (open orders left resting).

With no TTY, a status line logs to `gridbot.log` every 30s instead of the
dashboard. State lives in `gridbot.db` — `gridbot.shadow.db` in shadow mode on testnet
data, and `gridbot.shadow.live.db` in shadow mode on live data.

## 8. Everyday operational commands

```sh
npm run flatten            # kill switch: cancel ALL open orders and exit.
                            # Works even if the main process already died.
npm run report              # performance report: cycles, PnL, banked profit
npm run scan                 # autopilot Stage A: score candidate pairs,
                              # health-check the incumbent, print R1-R6 checklist
npm run rotate                # crash-safe pair switch (flatten → reconcile →
                              #   reconfigure)
                              # -- --to SYMBOL       override the scan's pick
                              # -- --rerange          keep symbol, re-center range
                              # -- --dispose           authorize maker-only
                              #                        inventory disposal
```

**Never edit `symbol` directly in the config** to switch pairs — the exchange
still holds the old pair's orders/inventory and startup will refuse. Always
use `npm run rotate`.

## 9. Testing before you trust it

```sh
npm test                    # unit tests + chaos suite
npm run typecheck           # TypeScript check only, no build
```

## 10. Simulating without risking funds

Three layers, cheapest/fastest to most realistic:

```sh
npm run backtest -- --days 30              # replay historical 1m klines
                                            # (fills are optimistic — for
                                            #  ranking parameters, not PnL)

# Shadow mode: real live market data, simulated fills, no keys needed.
# Set "shadowMode": true in gridbot.config.json + dummy Binance env vars,
# then run `npm run bot` as usual.

npm run lab                                # N parameter variants trading the
                                            # same live stream in parallel,
                                            # one gridbot.shadow.<label>.db each
npm run lab -- --matrix lab.config.json --live-data
                                            # same, but market data pulled from
                                            # mainnet instead of testnet; fills
                                            # still 100% simulated
npm run lab -- --report                    # compare variants (net, cycles,
                                            # capture ratio per variant)
```

Lab setup: `cp lab.config.example.json lab.config.json`, edit the variant
overrides (bounds, numGrids, quotePerOrder — symbol is pinned to the base
config), then run. **Decision rule, fixed in advance**: a variant must beat
the incumbent's net PnL over **≥14 days AND ≥30 completed cycles** before its
parameters are adopted — and adoption is always a manual config change, never
automatic.

The 90-day ±20% range trial, with its optional paper trading agent, is described
under "Range trial with a paper agent" in `README.md`.

## 11. Testing against the real exchange (testnet)

This is the closest thing to "real trading" you can run continuously without
risk — real order-matching mechanics on `testnet.binance.vision`, fake funds.
It's just `npm run bot`/`npm run bot:supervised` with `useTestnet: true`
(the default). Nothing extra to configure.

## 12. Validation phases — do not skip

| Phase | Environment                              | Duration  | What must pass                                                                             |
| ----- | ---------------------------------------- | --------- | ------------------------------------------------------------------------------------------ |
| 1     | Binance Spot **Testnet**                 | 1–2 weeks | Full order lifecycle, clean kill/restart reconciliation ×10, all halt paths fire and alert |
| 2     | **Shadow mode** on live data             | 1 week    | Realistic fill/gate statistics; gate goes red during a genuinely volatile period           |
| 3     | **Live micro** ($10 orders, ≤$120 total) | 4+ weeks  | Zero reconciliation mismatches; honest net-of-fee accounting                               |
| 4     | Scaling discussion                       | —         | Only after 1–3 pass, as a separate deliberate decision                                     |

Going live is an explicit, deliberate edit to `useTestnet` in
`gridbot.config.json` — never done by default, never done without you saying
so.

## 13. Troubleshooting

Everything is appended to `gridbot.log` (git-ignored): startup checks,
reconcile reports, every order/gate/risk/websocket event, a 30s heartbeat,
halts with reasons, flatten runs, refusals to start. One timestamped line per
event.

```sh
grep halt gridbot.log            # find every halt and its reason
grep -c "\[cycle\]" gridbot.log   # count completed cycles
```

Log rotates at 5 MB (one `.1` generation kept) and never contains
credentials.

The lab writes its own `gridbot.lab.log`. A common lab event:

```
[lab] market stale 31s — halting all variants
```

means the lab's price feed went quiet for 31+ seconds and it safety-halted
(cancelling resting orders) rather than trade blind — the same protection the
main bot has. There's no supervised auto-restart for the lab (unlike
`bot:supervised`), so after this you must manually rerun `npm run lab`.

## 14. Security posture

- Credentials via environment variables only — never logged, never stored in
  the database, never in error messages.
- No inbound network surface: no web server, no open ports, no remote
  control. Telegram is outbound-only.
- Exactly four pinned runtime dependencies, lockfile committed.
- Market data trusted only from Binance's own endpoints/streams — no
  third-party feeds, no webhooks, no signal inputs.

## 15. Full command reference

```sh
npm install                          # install dependencies
npm run setup                        # interactive config + credentials wizard
npm start                            # menu app (setup/start/flatten/events)
npm run bot                          # run the engine
npm run bot:supervised               # run the engine with auto-restart
npm run flatten                      # cancel all open orders, exit
npm run report                       # PnL / cycles / banked profit
npm run scan                         # autopilot Stage A candidate scoring
npm run rotate [-- --to SYM | --rerange | --dispose]
npm run lab [-- --matrix lab.config.json] [--live-data]
npm run lab -- --report              # compare lab variants
npm run backtest -- --days N [--matrix lab.config.json]
npm test                             # unit + chaos test suite
npm run typecheck                    # TypeScript check only
npm run build                        # compile TypeScript to dist/
npm run audit                        # npm audit
```
