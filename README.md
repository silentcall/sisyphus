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

**New here?** [SETUP.md](SETUP.md) is a linear walkthrough from a bare
Windows 11 + WSL2 machine to a running bot, then on to the VPS. This file is
the reference; that one is the order to do things in.

## Requirements

- Node.js ≥ 22
- A Binance account (start on the [Spot Testnet](https://testnet.binance.vision) — the bot defaults to testnet and stays there until you explicitly flip it)

## Remote web control — Tailscale only

The control plane is private to the tailnet. There is no public reverse proxy
and no public control port. Tailscale Funnel must not be enabled: Funnel is the
public-internet product and would undo the security boundary this deployment
depends on.

The source default remains `127.0.0.1`. Docker deliberately sets
`WEB_CONTROL_BIND_ADDRESS=0.0.0.0` inside each container because published-port
traffic arrives on the container interface, then Compose restricts the host
side to `127.0.0.1:8787` for live and `127.0.0.1:8788` for canary. Removing the
host IP from either `ports` entry publishes the capital-control plane on every
host interface and may bypass host firewall expectations.

Enable web control in each volume's `gridbot.config.json`; the application port
inside both containers stays `8787`:

```json
{
  "webControlEnabled": true,
  "webControlPort": 8787
}
```

```sh
# Put this in env/live.env or env/canary.env, never in gridbot.config.json.
# openssl rand -hex 32 supplies 256 random bits (64 hex characters).
umask 077
openssl rand -hex 32
# Add WEB_CONTROL_TOKEN=<the output> to the selected env file; chmod 0600 it.
```

Enabling the flag without a token, or with a token shorter than 32 characters,
refuses startup before exchange setup. On the VPS host, configure private HTTPS
Serve. In current Tailscale CLI syntax these are background mappings; the first
is the topology `tailscale serve https / http://127.0.0.1:8787`:

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:8787
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8788
tailscale serve status
```

Use `https://<host>.<tailnet>.ts.net/` for live and port `8443` for canary.
Serve terminates TLS with the tailnet certificate, so the browser can accept
the application's `Secure`, `HttpOnly`, `SameSite=Strict` session cookie.
Tailnet access policy remains the outer authorization layer; the application
token and all existing lockout, CSRF, double-confirm, CSP, and security-header
defences remain enabled.

The forwarded-IP contract is load-bearing. Current Tailscale source sets
`X-Forwarded-For` to the tailnet client's address, and `clientIp()` trusts that
header only from a socket peer it has been told to trust.

Docker's host-port forwarding is the last hop, and it was measured on 2026-08-06
against a real daemon: a published port arrives from the **bridge gateway**
(`172.17.0.1` on the default bridge, `172.18.0.1` on the user-defined network
Compose creates), never from loopback. Left unhandled, `X-Forwarded-For` would
be discarded, every request would file under that one address, and the per-IP
lockout would become a global one — five bad tokens from any tailnet device
would lock the operator out of the kill switch for fifteen minutes.

`WEB_TRUST_PROXY_GATEWAY=true` resolves that. At startup the container reads its
own default gateway from `/proc/net/route` and trusts `X-Forwarded-For` from
exactly that address, in addition to loopback. Compose sets it on both services.
It is **off by default**, so behaviour outside a container is unchanged, and it
is safe inside one only because the host publishes to `127.0.0.1` — nothing but
a host-local process can reach the port to forge a header. Compose reallocates
subnets, so the address is discovered at runtime and never hardcoded; if the
route table cannot be read, it degrades to loopback-only rather than trusting
anything. Startup logs the gateway it trusted, or warns if the flag is set and
no default route was found.

Before enabling live web control, confirm it end-to-end on the VPS:

1. Log in once from a tailnet laptop and once from a tailnet phone. Confirm the
   Telegram new-session alerts show their two distinct tailnet IPs, not one
   Docker bridge/gateway address. If they collapse to one address, leave web
   control disabled; per-IP lockout is not working as designed.
2. In browser developer tools, confirm the session cookie is `Secure`,
   `HttpOnly`, and `SameSite=Strict`, and is sent on the next HTTPS request.
3. Confirm every response retains the application's CSP and other security
   headers, and a state-changing request without `X-Requested-With` is rejected.
4. Run `tailscale serve status` and confirm it says tailnet-only. Never run
   `tailscale funnel`; if Funnel is present, disable it before proceeding.

The web UI cannot go live, change symbol without the crash-safe rotation
machine, authorize inventory disposal, toggle Stage B, or disable the regime
gate or risk limits. It also cannot start a stopped process: remote start is
an operator action (`docker compose up -d --no-deps live`). Grid geometry is
staged for the next restart only. A stage is refused if the current price would
fail startup, if a pending replacement exists, or if a previous-generation
SELL still rests. On a permitted geometry restart, old BUYs are cancelled and
re-placed; old SELLs remain at their original prices until filled.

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

## Docker deployment on the VPS

Docker Compose runs two isolated instances from the same image. Mutable state
and writable config live in named volumes; code and the root filesystem are
read-only. The image builds `better-sqlite3` against the same Debian/Node base
used at runtime, starts through an init for signal forwarding and child
reaping, and drops to the non-root `sisyphus` account after the entrypoint has
fixed fresh-volume ownership and seeded the example config from
`/opt/sisyphus/defaults` (outside the mount).

Create the credential files on the VPS. They are git-ignored, excluded from
the Docker build context, and must stay mode 0600:

```sh
mkdir -p env
cp .env.example env/live.env
cp .env.example env/canary.env
chmod 0600 env/live.env env/canary.env
# Edit each file with that instance's Binance and Telegram credentials and
# WEB_CONTROL_TOKEN. Do not put secrets under compose.yaml environment:.
```

Build and start once. The first entrypoint run seeds each named volume; the
example bounds are intentionally invalid, so stop the services, copy each
config out, set real bounds, and copy it back. Keep `useTestnet: true` while
the promotion gates require it. The canary has a separate source-level
`SISYPHUS_FORCE_TESTNET=true` pin and cannot become live even if its mutable
JSON is edited incorrectly.

```sh
docker compose build
docker compose up -d
docker compose stop
docker compose cp live:/var/lib/sisyphus/gridbot.config.json ./live.config.json
docker compose cp canary:/var/lib/sisyphus/gridbot.config.json ./canary.config.json
# Edit bounds and other instance-specific settings. Both internal web ports remain 8787.
docker compose cp ./live.config.json live:/var/lib/sisyphus/gridbot.config.json
docker compose cp ./canary.config.json canary:/var/lib/sisyphus/gridbot.config.json
docker compose up -d
docker compose logs -f canary
```

The host mappings are live `127.0.0.1:8787 -> container:8787` and canary
`127.0.0.1:8788 -> container:8787`. Never shorten either mapping to
`8787:8787`/`8788:8787`; that publishes on all host interfaces.

### Canary-first deployment ritual

Building does not change a running container, and `docker compose restart`
would restart the old image. Deploy with these exact commands:

```sh
git pull
docker compose build
docker compose up -d --no-deps --force-recreate canary
docker compose logs -f canary
# Watch startup reconciliation, testnet assertion, web checks, and the chosen soak window.
docker compose up -d --no-deps --force-recreate live
docker compose logs -f live
```

Live changes only at the final explicit command. `restart: on-failure` means a
clean operator stop stays stopped. At boot, install `scripts/sisyphus.service`;
its only job is to run `docker compose up -d` after Docker and time sync:

```sh
sudo cp scripts/sisyphus.service /etc/systemd/system/sisyphus.service
sudo systemctl daemon-reload
sudo systemctl enable sisyphus.service
sudo systemctl start sisyphus.service
```

Both services use `stop_grace_period: 20m`, covering the 10+30+60+120+300 s
halt retry ladder plus network timeouts for an explicit Compose stop. It does
not guarantee 20 minutes during host shutdown: the Docker daemon and system
manager have their own host shutdown deadline, and power loss has none.
Startup reconciliation remains the real recovery guarantee.

Containerisation also costs the old unit's journal identity/retention and its
`SystemCallFilter`, kernel-tunable, namespace, and address-family controls.
Compose recovers part of that posture with a read-only root filesystem,
capability drop, `no-new-privileges`, memory/PID limits, tmpfs `/tmp`, and
capped JSON logs, but these are not identical controls.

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
npm run import -- --id CLIENT_ID --confirm IMPORT-BTCUSDT
                   # explicitly adopt named recovery orders; never adopts all
npm run lab        # shadow lab: N parameter variants trading the same live
                   # stream in parallel, one DB per variant (see below)
npm run backtest   # replay historical 1m klines through the same variants
                   # (-- --days 30); ranks parameters incl. trend periods
npm run advise     # pair + position-size recommendation with historical
                   # evidence (-- --balance 1000 --riskPct 12); see below
npm run backup     # snapshot gridbot.db to backups/ and prune old snapshots
                   # (local runs only; VPS cron uses docker compose exec)
npm run digest     # weekly KPI digest to Telegram (cron; -- --force to
                   # re-send inside the same week)
npm test           # unit tests + chaos suite
```

**Switching pairs**: never just edit `symbol` in the config — the exchange still
holds the old pair's orders and inventory, and startup will refuse. `npm run
rotate` does flatten → reconcile → reconfigure in the right order and survives
crashes at any step (rerun it to resume). The setup wizard warns if you try the
config-only route.

**Ownership-ledger migration protocol**: stop the old engine, then verify at
the OS/process-supervisor level that no engine process remains. Take a
consistent database backup only after shutdown. Restore that exact database on
the new deployment, run reconciliation, and refuse promotion if any current
exchange order is absent from every authorized ledger. Placement may resume
only after that report is clean and no durable quarantine remains active. Do
not infer completeness from a later clean open-orders snapshot: a terminal
unknown order can already have disappeared. Use `npm run import` with repeated
`--id` flags for the exact orders reviewed, `--sell-origin
ID,DESCRIPTION,COST_BASIS` for each SELL, and an explicit `--manual-qty`
inventory/dust adjustment when the account balance cannot otherwise be
reconstructed. Add `--clear-quarantine` only in the same reviewed recovery
transaction. The engine, manual rotation, and import commands each acquire and
hold the same OS lock derived from the resolved database path; a stale
heartbeat or inherited environment variable is never treated as proof that
import is safe. Flatten deliberately stays outside this lock so emergency
cancel-all remains available.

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

The `sisyphus-live` and `sisyphus-canary` volumes contain the protected state.
Backups go to the separate `sisyphus-backups` named volume, mounted at
`/var/backups/sisyphus`; they are never written into the volume they protect.
The existing online SQLite backup stays safe while trading, verifies each
snapshot before retention, and keeps 14 daily plus 4 weekly snapshots.

Schedule host cron to execute a separate Node process in each running
container. The destination subdirectories keep the two histories distinct:

```sh
crontab -e
# Off the hour; host logs are outside every protected state volume.
17 3 * * * cd /opt/sisyphus && /usr/bin/docker compose exec -T live node /opt/sisyphus/dist/backup.js --db /var/lib/sisyphus/gridbot.db --dir /var/backups/sisyphus/live >> /var/log/sisyphus-backup.log 2>&1
27 3 * * * cd /opt/sisyphus && /usr/bin/docker compose exec -T canary node /opt/sisyphus/dist/backup.js --db /var/lib/sisyphus/gridbot.db --dir /var/backups/sisyphus/canary >> /var/log/sisyphus-backup.log 2>&1
```

If a deliberately stopped container should still be backed up, use a separate
`docker compose run --rm --no-deps` maintenance invocation instead of starting
the bot. A failed `exec` is visible in the host cron log; it never changes the
trading process's exit policy.

Restore one service at a time, and rehearse this before live trading:

1. `docker compose stop live` and confirm `docker compose ps live` is stopped.
2. Preserve the current DB outside the volume:
   `mkdir -p restore && docker compose cp live:/var/lib/sisyphus/gridbot.db ./restore/live.before-restore.db`.
3. Export the chosen snapshot:
   `docker compose cp live:/var/backups/sisyphus/live/gridbot-YYYYMMDD-HHMMSS.db ./restore/gridbot.db`.
4. Copy it into the stopped state volume:
   `docker compose cp ./restore/gridbot.db live:/var/lib/sisyphus/gridbot.db`.
5. Remove only the restored DB's stale sidecars:
   `docker compose run --rm --no-deps --entrypoint sh live -c 'rm -f /var/lib/sisyphus/gridbot.db-wal /var/lib/sisyphus/gridbot.db-shm'`.
6. Verify without starting the engine:
   `docker compose run --rm --no-deps --entrypoint node live /opt/sisyphus/dist/report.js`.
7. `docker compose up -d --no-deps live`, then inspect startup reconciliation.

The gap between the snapshot and the failure is real: cycles completed after
the last backup are not in the restored ledger. Reconciliation recovers the
_order_ state from the exchange; it cannot recover PnL history that only ever
existed in the lost file. That is the argument for a daily cadence.

## Surviving a reboot

Compose owns crash recovery with `restart: on-failure`; the four-directive
systemd unit owns boot recovery with `docker compose up -d`. This split is
intentional: an explicit clean Compose stop stays stopped during normal
operation, while a host boot brings both declared services up. Stopping the
boot unit itself does not stop containers.

A normal `docker compose stop live` leaves resting orders on the exchange,
matching the `q` behavior. Use the separately reviewed flatten procedure before
stopping if the exchange must be cleared. After every reboot or unexpected
restart, inspect `docker compose logs` for successful reconciliation.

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
5 8 * * 1 cd /opt/sisyphus && /usr/bin/docker compose exec -T live node /opt/sisyphus/dist/weeklyDigest.js >> /var/log/sisyphus-digest.log 2>&1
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
- The optional web control is off by default. Source binds to `127.0.0.1` unless the container explicitly opts into `0.0.0.0`; Compose publishes only host loopback and Tailscale Serve is the only remote path. Funnel is forbidden. With `webControlEnabled: false`, there is no inbound listener; Telegram remains outbound-only.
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
