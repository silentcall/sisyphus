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

## Remote web control — read the risk first

Exposing control of a trading process to the public internet can turn one
stolen token, proxy mistake, or unpatched host into control of resting orders
and configuration. Use a dedicated host, a spot-only/no-withdrawal/IP-allowlisted
Binance key, and money you can lose entirely. If TLS, the proxy limiter,
fail2ban, the firewall, or source-IP forwarding is not verified, leave
`webControlEnabled` false.

The Node listener is always `127.0.0.1`; `webControlPort` defaults to `8787`.
Both of these are required to enable it:

```json
{
  "webControlEnabled": true,
  "webControlPort": 8787
}
```

```sh
# Add this to the service EnvironmentFile, never to gridbot.config.json.
# openssl rand -hex 32 supplies 256 random bits (64 hex characters).
sudo install -d -m 0700 /etc/sisyphus
sudo sh -c 'umask 077; printf "WEB_CONTROL_TOKEN=%s\n" "$(openssl rand -hex 32)" >> /etc/sisyphus/env'
sudo chmod 0600 /etc/sisyphus/env
```

Enabling the flag without a token, or with a token shorter than 32 characters,
refuses startup before any exchange call or order placement. To rotate the
token, stop the service, replace only its `WEB_CONTROL_TOKEN` line with a new
`openssl rand -hex 32` value, delete existing sessions with `sqlite3
/var/lib/sisyphus/gridbot.db 'DELETE FROM web_sessions;'` (use the shadow DB if
that is the active mode), then start the service. This logs every client out;
restarting with only a new token does not invalidate an already-issued session.

### Caddy (primary TLS proxy)

Stock Caddy provides automatic HTTPS and safe `X-Forwarded-*` handling, but its
standard distribution has no rate-limit handler. Install a maintained,
version-pinned build containing
[`github.com/mholt/caddy-ratelimit`](https://github.com/mholt/caddy-ratelimit),
then use:

```caddyfile
control.example.com {
    log {
        output file /var/log/caddy/sisyphus-access.json
        format json
    }

    rate_limit {
        zone login {
            match {
                path /api/login
                method POST
            }
            key {remote_host}
            events 5
            window 15m
        }
        zone per_ip {
            key {remote_host}
            events 60
            window 1m
        }
    }

    reverse_proxy 127.0.0.1:8787
}
```

Caddy terminates TLS and, when it is the internet-facing first proxy, discards
spoofed incoming forwarded values before setting `X-Forwarded-For`. If a CDN or
load balancer is added, configure Caddy's `trusted_proxies` and
`trusted_proxies_strict`; never trust all source ranges.

### nginx alternative

Define the zone once in the `http` block, then apply it to the TLS server. Use
`$remote_addr`, not `$proxy_add_x_forwarded_for`: Node trusts the rightmost
forwarded address from its loopback peer, so nginx must replace an
attacker-supplied header rather than append to it.

```nginx
limit_req_zone $binary_remote_addr zone=sisyphus:10m rate=1r/s;

server {
    listen 443 ssl http2;
    server_name control.example.com;
    ssl_certificate /etc/letsencrypt/live/control.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/control.example.com/privkey.pem;

    location / {
        limit_req zone=sisyphus burst=10 nodelay;
        limit_req_status 429;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_pass http://127.0.0.1:8787;
    }
}
```

This forwarded-IP contract is load-bearing. Without `X-Forwarded-For`, every
login appears to come from `127.0.0.1`, so one attacker can trigger the shared
application lockout and lock out the operator. If a direct non-loopback client
somehow reaches Node, its forwarded header is ignored.

Add fail2ban as an independent layer. For nginx, enable its shipped
`nginx-limit-req` jail. For Caddy, point a local filter at
`/var/log/caddy/sisyphus-access.json`, match repeated 401/429 responses by
`remote_ip`, and verify the filter against a real log with `fail2ban-regex`
before enabling the jail. Five failures in 15 minutes and a one-hour ban is a
reasonable starting policy; tune only from observed false positives.

Finally expose the proxy and nothing else. Provision certificates using a
443/TLS-ALPN or DNS challenge so port 80 need not stay public:

```sh
sudo ufw default deny incoming
sudo ufw allow from 203.0.113.10 to any port 22 proto tcp  # replace with the management IP
sudo ufw allow 443/tcp
sudo ufw deny 8787/tcp
sudo ufw enable
sudo ss -ltnp | grep 8787   # must say 127.0.0.1:8787, never 0.0.0.0
```

The web UI cannot go live, change symbol without the crash-safe rotation
machine, authorize inventory disposal, toggle Stage B, or disable the regime
gate or risk limits. It also cannot start a stopped process: remote start is
systemd's job (`systemctl start sisyphus`). Grid geometry is staged for the
next restart only. A stage is refused if the current price would fail startup,
if a pending replacement exists, or if a previous-generation SELL still
rests. On a permitted geometry restart, old BUYs are cancelled and re-placed;
old SELLs remain at their original prices until filled.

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

**systemd (preferred)** — the hardened template at
[`scripts/sisyphus.service`](scripts/sisyphus.service) runs immutable built
code from `/opt/sisyphus` as a dedicated `sisyphus` account. Config, SQLite,
logs, and backups live in the only writable tree, `/var/lib/sisyphus`; secrets
live in `/etc/sisyphus/env` at mode 0600.

```sh
sudo useradd --system --home-dir /var/lib/sisyphus --create-home \
  --shell /usr/sbin/nologin sisyphus
npm ci
npm test
sudo install -d -o root -g root -m 0755 /opt/sisyphus
sudo rsync -a --delete dist web node_modules /opt/sisyphus/
sudo install -o sisyphus -g sisyphus -m 0600 gridbot.config.json \
  /var/lib/sisyphus/gridbot.config.json
sudo install -d -o root -g root -m 0700 /etc/sisyphus
sudo install -o root -g root -m 0600 /path/to/prepared-env /etc/sisyphus/env
sudo cp scripts/sisyphus.service /etc/systemd/system/sisyphus.service
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/sisyphus.service
sudo systemctl enable --now sisyphus
systemctl status sisyphus
journalctl -u sisyphus -f      # live log
sudo systemctl stop sisyphus   # graceful stop (resting orders are LEFT — see below)
```

The prepared env file contains the same credential names as `.env`, plus
`WEB_CONTROL_TOKEN` when enabled; it must contain plain `NAME=value` lines and
must never be committed. The unit runs the already-built artifact directly,
restarts only on failure, and waits for network/time sync because Binance
rejects signed requests whose clock has drifted. `ProtectSystem=strict`,
`ProtectHome=true`, private devices/namespaces, an address-family allowlist,
and `SystemCallFilter=@system-service` contain the process. The whole state
directory is writable because atomic config replacement renames a temporary
file inside that directory.

**cron alternative**, where systemd isn't available:

```sh
crontab -e
@reboot cd /path/to/sisyphus && /usr/bin/npm run bot:supervised >> boot.log 2>&1
```

The systemd unit expects a system-wide Node >=22 at `/usr/bin/node`; change
`ExecStart` only after checking `command -v node`, then rerun
`systemd-analyze verify`. Cron commands still need absolute executable and
application paths — cron does no interactive-shell PATH setup.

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
- The optional web control is off by default, binds only to `127.0.0.1`, and requires the TLS proxy, rate limit, fail2ban, firewall, and token controls documented above. With `webControlEnabled: false`, there is no inbound listener; Telegram remains outbound-only.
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
