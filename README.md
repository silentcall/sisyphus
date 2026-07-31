# Sisyphus

_The boulder always rolls back down. We profit on the way._

[![test](https://github.com/silentcall/sisyphus/actions/workflows/test.yml/badge.svg)](https://github.com/silentcall/sisyphus/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted, fee-aware grid trading bot for **Binance Spot**, running on your own PC. Static-range grid, maker-only orders (`LIMIT_MAKER`), with a deterministic two-layer regime gate that pauses trading in hostile conditions and hard-halts on real danger.

> **Honest framing**: this is a validation and learning project, not an income system. Grid trading harvests volatility and **loses money in strong trends**. The gate logic is deterministic risk management, not prediction. There is deliberately no martingale or double-down logic, and there never will be.

Authoritative design document: [BUILD_SPEC.md](BUILD_SPEC.md) (includes the v2 measurement/upgrade sections, [BUILD_SPEC.md §12–16](BUILD_SPEC.md)).

## Status

All ten base build steps (BUILD_SPEC.md Section 10) plus the full autopilot and
v2 measurement layer (Sections 11–16, steps 11–22) are implemented and tested —
270 passing tests including the kill/restart chaos suite, the rotation state
machine, and a 6-agent correctness review with every critical/high finding
fixed (see [CODEBASE_REVIEW.md](CODEBASE_REVIEW.md)). Stage B autopilot
(automatic rotation) is active on testnet. **Live trading remains locked
behind the promotion gates in Section 9** — `useTestnet` stays `true` until a
human deliberately flips it.

Known limitation: commissions paid in an asset that's neither the pair's quote
nor base currency (e.g. BNB, if the fee discount is active) are not converted
to quote value for PnL — the bot warns the first time it sees this, and PnL is
slightly overstated until it's addressed. Separately, the bot cross-checks the
BNB discount configuration (`feePctPerSide`) against the actual fee asset on
the first live fill and warns loudly on any mismatch.

## Requirements

- Node.js ≥ 22
- A Binance account (start on the [Spot Testnet](https://testnet.binance.vision) — the bot defaults to testnet and stays there until you explicitly flip it)

## Creating your API key (read this before anything else)

These steps are **non-negotiable**. A key created wrong is the single biggest risk in running this bot.

1. **Testnet first.** Create a key at <https://testnet.binance.vision> and complete validation Phase 1 (see below) before you even think about a live key.
2. When (and only when) you create a **live** key:
   - Enable **Spot trading only**. Do not enable margin, futures, or transfers.
   - **Withdrawals: DISABLED.** The bot never needs them; a leaked key must not be able to move funds off the exchange.
   - **IP whitelist**: restrict the key to the public IP of the machine running Sisyphus. An un-whitelisted key is disabled by Binance after 90 days for good reason.
3. Copy `.env.example` to `.env` and fill in the key and secret. `.env` is git-ignored from the first commit — keep it that way.
4. If a key ever ends up in a commit, a log, or a paste: **revoke and rotate it immediately.** History rewriting is not sufficient.

## Fees matter more than you think

Every grid cycle pays two maker fees (buy + sell). At Binance's standard 0.10% per side that is 0.20% round trip — a meaningful bite out of a 1% grid step. **Enable the BNB fee discount** (hold a small BNB balance and turn on "Use BNB for fees"): 0.075% per side instead of 0.10%. The startup spacing check enforces that your grid step is at least `minSpacingFeeMultiple` × the round-trip fee, and will refuse to start otherwise. The bot nags at startup while `feePctPerSide` is above 0.00075, and the first real fill cross-checks the actual fee asset against the config — a mismatch in either direction is warned about loudly.

**Zero-fee pairs (13.1)**: Binance periodically runs zero-maker-fee promos
(historically FDUSD-quoted). Point the scanner at them with `"quoteAsset":
"FDUSD"` and declare the promo fee per symbol: `"feeOverridesBySymbol":
{ "BTCFDUSD": 0 }`. A zero fee collapses the fee-derived spacing rule, so an
absolute floor takes over: steps can never go below `minStepAbsPct` (default
0.15%) — below that, spread and tick noise eat the cycle no matter what fees
are. The scanner scores each symbol at its own fee-adjusted `sMin`, so a 0-fee
pair with modest oscillation can legitimately outrank a fee-paying mover.

## Setup

The interactive wizard asks for everything (mode, symbol, grid range with a
suggestion from the live price, sizes, fees, Telegram, API keys with hidden
input), validates with the same rules the bot enforces at startup, and writes
`gridbot.config.json` + `.env` (created with 0600 permissions):

```sh
npm install
npm run setup
```

Prefer doing it by hand? The equivalent is:

```sh
cp .env.example .env   # then fill in your credentials
cp gridbot.config.example.json gridbot.config.json
```

Edit `gridbot.config.json` and set **`lowerBound` / `upperBound`** around the current market price — they are the only required fields and have no defaults. Every other key is optional and falls back to the spec defaults (BUILD_SPEC.md Section 5). Unknown keys are rejected on purpose, so typos fail loudly instead of silently using a default.

Validation refuses to start (listing _all_ problems at once) if, among other things:

- the grid step at the top of the range is less than `minSpacingFeeMultiple` × the round-trip fee — a grid tighter than this pays more in fees than it earns per cycle;
- `numGrids × quotePerOrder` exceeds `totalQuoteCapital`;
- bounds are missing, inverted, or any value is out of range.

At startup the bot logs a 12-character **config fingerprint** so every run is attributable to an exact configuration. `useTestnet` defaults to `true`; going live is an explicit, deliberate edit.

## Running

```sh
npm start          # the Sisyphus app: a menu for Setup / Start / Flatten / Events —
                   # nothing to remember, arrow keys + Enter
npm run bot        # run the trading engine directly (dashboard in a TTY,
                   # headless logs otherwise — e.g. under nohup)
npm run bot:supervised  # same, but auto-restarts through a fresh full startup
                   # sequence after a stale-data halt or a transient startup
                   # failure — see scripts/run-forever.sh. A clean quit (q /
                   # Ctrl+C) stops it instead of respawning.
npm run flatten    # standalone kill switch: cancel ALL open orders and exit.
                   # Works even if the main process is dead.
npm run report     # performance report: cycles, PnL, banked profit
npm run scan       # autopilot Stage A: score candidate pairs, health-check the
                   # incumbent, print the R1-R6 rotation checklist
npm run rotate     # switch pairs via the crash-safe rotation state machine
                   # (-- --to SYMBOL to override the scan's pick,
                   #  -- --rerange to keep the symbol and re-center the range,
                   #  -- --dispose to authorize maker-only inventory disposal)
npm run lab        # shadow lab: N parameter variants trading the same live
                   # stream in parallel, one DB per variant (see below)
npm run backtest   # replay historical 1m klines through the same variants
                   # (-- --days 30); ranks parameters incl. trend periods
npm run advise     # pair + position-size recommendation with historical
                   # evidence (-- --balance 1000 --riskPct 12); see below
npm run backup     # snapshot gridbot.db to backups/ and prune old snapshots
                   # (run it from cron, not by hand — see Backup and restore)
npm run digest     # weekly KPI digest to Telegram (cron; -- --force to
                   # re-send inside the same week)
npm test           # unit tests + chaos suite
```

**Switching pairs**: never just edit `symbol` in the config — the exchange still
holds the old pair's orders and inventory, and startup will refuse. `npm run
rotate` does flatten → reconcile → reconfigure in the right order and survives
crashes at any step (rerun it to resume). The setup wizard warns if you try the
config-only route.

**Autopilot (Stage B)**: with `"autopilotEnabled": true` (requires
`"pauseBuysOnRangeExit": true`), the engine scans every `scanIntervalHours` and
rotates automatically when ALL of R1-R6 pass; otherwise it stays and logs why.
When rotation says stay but the range has merely gone stale (price out of range
≥33% of the day, trend filter green, inventory small), it re-ranges in place
instead (13.3) — same crash-safe machine, same symbol, new bounds. Re-ranges
have their own dwell (48h) and budget (4/30d); a near-halt unrealized loss
always blocks re-ranging, because a drifted range with heavy inventory is a
trend symptom, not a stale range.
When the incumbent has been unhealthy ≥ 72 h but a rule blocks rotation, it
sends one Telegram alert per 24 h naming the blocker. The dashboard and the
30 s status line show the next scan time and the last decision.

Dashboard keys: `k` twice within 3 s = kill switch (cancel all, halt). `q` = graceful shutdown (resting orders are left on the exchange — the screen says so).

Startup refuses to run unless everything checks out: credentials present, config
valid (fingerprint logged), `quotePerOrder` ≥ 1.5× the symbol's minNotional,
price inside the grid range with at least one grid step of margin, and local DB
reconciled against the exchange. A reconciliation mismatch that can't be repaired
mechanically prints a full diff and refuses to trade.

With no TTY (e.g. `nohup`), the dashboard is skipped and a status line is logged
every 30 s instead. State lives in `gridbot.db` (`gridbot.shadow.db` in shadow
mode); deleting it is safe only while no orders are resting.

**Troubleshooting**: everything the bot does is appended to `gridbot.log`
(git-ignored) — startup checks, reconcile reports, every order/gate/risk/ws
event, a status heartbeat every 30 s, halts with reasons, flatten runs, and
refusals to start. One timestamped line per event, so `grep halt gridbot.log`
or `grep -c "\[cycle\]"` answer most questions. It rotates at 5 MB (one `.1`
generation kept) and never contains credentials.

**Shadow lab** (BUILD_SPEC 12.2): `cp lab.config.example.json lab.config.json`,
edit the variants (config overrides per label — bounds, numGrids, quotePerOrder;
symbol is pinned to the base config), then `npm run lab`. Each variant runs the
full engine in shadow mode against the same live stream and writes to its own
`gridbot.shadow.<label>.db`. It is read-only with respect to the exchange and
safe to run alongside the real bot. `npm run lab -- --report` prints the daily
comparison (net, cycles, capture ratio per variant). **Decision rule, fixed in
advance**: a variant must beat the incumbent's net PnL over ≥ 14 days AND ≥ 30
completed cycles before its parameters are adopted — and adoption is a manual
config change. Caveat: shadow fills are simulated by price-cross and ignore
queue position, so fill rates are slightly optimistic — uniformly across
variants; valid for comparing them, weak for projecting income.

**Try it without keys**: set `"shadowMode": true` in `gridbot.config.json` and use
any dummy values for the Binance env vars — shadow mode runs the full engine
against live market data and only stubs the final order call, simulating fills
(with fees) when price crosses a level.

## Sizing advice (`npm run advise`)

```bash
npm run advise -- --balance 1000 --riskPct 12          # 30-day evidence, top pair
npm run advise -- --balance 1000 --riskPct 12 --gate G2 --days 14 --top 2
npm run advise -- --balance 1000 --riskPct 12 --no-backtest   # skip the replay
```

Four sections: the ranked eligible pairs, why the rest were rejected, a
suggested size, and what that configuration would have done over the last N
days. It applies nothing — you type the numbers into `gridbot.config.json`
yourself, and use `npm run rotate` if the symbol changes.

`--balance` is what you type in, not what the exchange says. Reading the real
balance needs a signed account call this build deliberately does not make.

Sizing is `totalQuoteCapital = balance × riskPct/100` and `quotePerOrder =
totalQuoteCapital / numGrids` (`--numGrids` overrides the config's). Two checks
run against it, both advisory:

- **The 1.5× minNotional floor**, the same one startup enforces. Below it you
  get the grid count this capital does fund and the balance that would fund the
  count you asked for.
- **Section 14's capital ceiling** for the gate you name with `--gate`
  (G1 0, G2 120, G3 500, G4 2000). Exceeding it warns and still prints the
  sizing — promotion is your decision, this only stops it happening by
  accident. Omit `--gate` and the check is skipped.

The evidence section replays the _recommended_ configuration — suggested size,
scanner-derived range — through `backtest.ts`, and ends with one projected
30-day figure. **That number is `(net / days) × 30` on optimistic backtest
fills.** It is printed only alongside its disclaimer, deliberately and
permanently: a change that prints it alone is a bug to revert, not to iterate
on. Windows shorter than 7 days get no projection at all.

An advisory run does not write scan snapshots — advice must not become evidence
in the autopilot's rotation history — and deletes its replay databases when it
finishes. It is safe to run while the bot trades. The replay takes about half a
minute per candidate per fortnight of history.

## Backup and restore

`gridbot.db` is the only record of what the bot has done: every order, every
completed cycle, banked profit, the rotation state machine's position. The
exchange knows about resting orders; it does not know your PnL history. Losing
this file loses that.

`npm run backup` takes a snapshot through SQLite's online backup API, so it is
safe to run while the bot is trading — the copy is a consistent point in time,
not a half-written file. Each snapshot is verified (integrity check plus a read
of the tables a restore depends on) before old ones are pruned; a snapshot that
fails verification is deleted and nothing else is touched.

Snapshots land in `backups/` as `gridbot-YYYYMMDD-HHMMSS.db` (UTC). Retention
keeps **14 daily + 4 weekly** — the weeklies are chosen from snapshots older
than the oldest kept daily, so history reaches back about six weeks. Files the
tool did not write are never deleted.

**Schedule it from cron, not from the bot.** A backup that fails or fills the
disk must not be able to take the trading process down with it:

```sh
crontab -e
# 03:17 daily — off the hour, so it doesn't collide with everything else
17 3 * * * cd /path/to/sisyphus && /usr/bin/npm run backup >> backup.log 2>&1
```

**Restore runbook** (rehearse this once before you trade real money — an
unrehearsed restore is a guess):

1. **Stop the bot.** `q` in the dashboard, or stop the service. Confirm no
   process is running: `pgrep -af "dist/index.js"`. Restoring under a live
   process corrupts both copies.
2. **Keep what's there.** `mv gridbot.db gridbot.db.before-restore` — never
   overwrite the current state, however broken it looks; it may hold rows the
   snapshot predates.
3. **Copy the snapshot into place.** `cp backups/gridbot-20260731-031700.db
gridbot.db`. Also remove any stale `gridbot.db-wal` / `gridbot.db-shm`
   left behind by the old file — they belong to the database you just moved.
4. **Verify before trading.** `npm run report` — it should print the cycle and
   PnL history up to the snapshot's timestamp. If it errors, stop: restore a
   different snapshot rather than starting on a database you cannot read.
5. **Restart.** `npm run bot`. Startup reconciles the restored database against
   the exchange, so any orders placed after the snapshot are detected and
   adopted or reported. A mismatch it cannot repair mechanically prints a diff
   and refuses to trade — that refusal is the system working.

The gap between the snapshot and the failure is real: cycles completed after
the last backup are not in the restored ledger. Reconciliation recovers the
_order_ state from the exchange; it cannot recover PnL history that only ever
existed in the lost file. That is the argument for a daily cadence.

## Surviving a reboot

`npm run bot:supervised` restarts the bot after a crash or a hard halt — but
only while its own shell is alive. Nothing brings it back after a power cut or
a host reboot, and a bot that is not running is a bot that is not reconciling,
not alerting, and not watching the orders still resting on the exchange.

**systemd (preferred)** — a template lives at
[`scripts/sisyphus.service`](scripts/sisyphus.service). Edit the three marked
placeholders (user, working directory, npm path), then:

```sh
sudo cp scripts/sisyphus.service /etc/systemd/system/sisyphus.service
sudo systemctl daemon-reload
sudo systemctl enable --now sisyphus
systemctl status sisyphus
journalctl -u sisyphus -f      # live log
sudo systemctl stop sisyphus   # graceful stop (resting orders are LEFT — see below)
```

The unit starts `bot:supervised`, not `bot`: the script handles crash loops
with backoff, systemd handles reboots and OOM kills. It waits for
`time-sync.target` because Binance rejects signed requests whose timestamp has
drifted, and it runs with `ProtectSystem=strict` / `ProtectHome=read-only` and
a writable-path allowlist limited to the project directory.

**cron alternative**, where systemd isn't available:

```sh
crontab -e
@reboot cd /path/to/sisyphus && /usr/bin/npm run bot:supervised >> boot.log 2>&1
```

Both forms need an **absolute** npm path (`command -v npm`) — neither systemd
nor cron does a PATH lookup, and under nvm npm is not in `/usr/bin`. Verify
the unit before trusting it: `systemd-analyze verify
/etc/systemd/system/sisyphus.service` reports a wrong path instead of failing
silently at 3 a.m. The same applies to the backup and digest cron lines above.

Either way: stopping the service does **not** cancel resting orders — that is
the same deliberate behaviour as pressing `q`. To leave the exchange flat, run
`npm run flatten` before stopping. And after any unexpected restart, check the
startup reconciliation in `gridbot.log`: it is what proves the local database
and the exchange still agree.

## Weekly KPI digest

`npm run digest` sends one Telegram message a week with the five KPIs that
actually gate decisions (BUILD_SPEC.md 18.3): capture ratio, net yield per 30
days on deployed capital, drawdown-budget utilization, reconcile faults (must
be zero), and halt count by cause. Nothing new is measured — it aggregates the
`daily_stats` rows `npm run report` already persists, plus the event log.

It reads the database and makes one outbound Telegram call; it places no
orders and touches no config. Schedule it next to the backup:

```sh
# Mondays 08:05 — the week's numbers, before the week's decisions
5 8 * * 1 cd /path/to/sisyphus && /usr/bin/npm run digest >> digest.log 2>&1
```

A once-a-week guard lives in the database, so a cron that fires twice sends
once; `npm run digest -- --force` overrides it. If `npm run report` has not
run recently there are no daily rows to aggregate, and the digest says so
rather than sending an empty message.

Read it for the split, not the total: infra halts argue for ops work, risk
halts argue the regime filter is earning its keep, and a capture ratio of
`n/a` means the market offered no reversals at your step — a different
finding from catching none of the ones it did.

## Security posture

- Credentials via environment variables only — never logged, never stored in the database, never in error messages.
- **No inbound network surface**: no web server, no open ports, no remote control. Telegram is outbound-only notifications.
- Exactly four pinned runtime dependencies (`better-sqlite3`, `ink`, `react`, `ws`), lockfile committed, `npm audit` run locally. No third-party Binance wrapper — signing is done directly with `node:crypto`.
- Market data is trusted only from Binance's own endpoints and streams. No third-party feeds, no webhooks, no signal inputs.

## Validation phases (promotion gates — do not skip)

| Phase | Environment                              | Duration  | What must pass                                                                                      |
| ----- | ---------------------------------------- | --------- | --------------------------------------------------------------------------------------------------- |
| 1     | Binance Spot **Testnet**                 | 1–2 weeks | Full order lifecycle, clean kill/restart reconciliation ×10, all halt paths fire and alert          |
| 2     | **Shadow mode** on live data             | 1 week    | Realistic fill/gate statistics; gate goes red during a genuinely volatile period                    |
| 3     | **Live micro** ($10 orders, ≤$120 total) | 4+ weeks  | Zero reconciliation mismatches; honest net-of-fee accounting (profit not required — correctness is) |
| 4     | Scaling discussion                       | —         | Only after 1–3 pass. Separate decision.                                                             |

## Disclaimer

You run this at your own risk, with money you can afford to lose entirely. Nothing here is financial advice.
