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
host interface instead of keeping Tailscale Serve as the only remote path.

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
sudo tailscale serve --bg --https=8444 http://127.0.0.1:8789
tailscale serve status --json
tailscale funnel status --json
```

Use `https://<host>.<tailnet>.ts.net/` for live, port `8443` for canary and
port `8444` for the paper instance. To show the "Paper ↗" and "Live ↗" links
in each other's nav, set `WEB_LINK_PAPER=https://<host>.<tailnet>.ts.net:8444/`
in `env/live.env` and `WEB_LINK_LIVE=https://<host>.<tailnet>.ts.net/` in
`env/paper.env`. Only https URLs are accepted; anything else is dropped.
Serve terminates TLS with the tailnet certificate, so the browser can accept
the application's `Secure`, `HttpOnly`, `SameSite=Strict` session cookie.
Tailnet access policy remains the outer authorization layer; the application
token and all existing lockout, CSRF, double-confirm, CSP, and security-header
defences remain enabled.

Give the VPS a dedicated tag and grant only named operator identities access to
ports 443 and 8443. Do not use the default allow-all policy or a broad member
group for a capital-control host. The tailnet policy editor runs `tests` when a
policy changes; replace the example identities with real ones and retain both
the permitted and denied assertions:

```json
{
  "groups": {
    "group:gridbot-operators": ["operator@example.com"]
  },
  "tagOwners": {
    "tag:gridbot-vps": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["group:gridbot-operators"],
      "dst": ["tag:gridbot-vps"],
      "ip": ["tcp:443", "tcp:8443"]
    }
  ],
  "tests": [
    {
      "src": "operator@example.com",
      "accept": ["tag:gridbot-vps:443", "tag:gridbot-vps:8443"]
    },
    {
      "src": "denied-user@example.com",
      "deny": ["tag:gridbot-vps:443", "tag:gridbot-vps:8443"]
    }
  ]
}
```

The VPS must be authenticated as `tag:gridbot-vps`; a personal device identity
changes the destination semantics. Treat a failed policy test or an unexpected
device owner/tag in the admin console as a deployment refusal.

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

Before enabling live web control, confirm it end-to-end on the VPS. First use a
permitted identity and a separately named denied identity against the real
tailnet URL. Record only the outcomes (never a token) in a root-readable
evidence file:

```text
tailnet_policy_tests=pass
authorized_identity=operator@example.com
denied_identity=denied-user@example.com
permitted_identity_https=pass
denied_identity_https=blocked
distinct_tailnet_alert_ips=yes
cookie_Secure=yes
cookie_HttpOnly=yes
cookie_SameSite=Strict
cookie_sent_over_https=yes
csrf_without_custom_header=rejected
```

Then run `scripts/verify-tailscale.sh live
https://<host>.<tailnet>.ts.net/ /root/gridbot-tailscale.evidence` (as one shell
command). It measures `tailscale serve status --json`,
requires `tailscale funnel status --json` to have no enabled listener, checks
the actual Compose publication, compares the container's Docker gateway with
the Node startup trust log, and fetches CSP/security headers through HTTPS. If
Funnel status is enabled, disable it with `sudo tailscale funnel reset` and
rerun the verifier; a failing check leaves web control disabled.

The evidence observations are:

1. Log in once from a tailnet laptop and once from a tailnet phone. Confirm the
   Telegram new-session alerts show their two distinct tailnet IPs, not one
   Docker bridge/gateway address. If they collapse to one address, leave web
   control disabled; per-IP lockout is not working as designed.
2. In browser developer tools, confirm the session cookie is `Secure`,
   `HttpOnly`, and `SameSite=Strict`, and is sent on the next HTTPS request.
3. Confirm every response retains the application's CSP and other security
   headers, and a state-changing request without `X-Requested-With` is rejected.
4. Confirm the permitted identity reaches both configured ports and the denied
   identity reaches neither. The policy's `tests` must assert the same result.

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

## The paper instance (shadow mode on live data)

`docker compose up -d paper` runs the same image in shadow mode against live
market data: real prices, real candles, simulated fills, **no orders**. It is
the standing comparison next to the live bot and the honest way to try a
range or a step before the live bot runs it. Two things make it safe:

- The image pins `SISYPHUS_FORCE_SHADOW=true` for that service, so the
  config on its volume cannot turn it into a trader.
- **Its key in `env/paper.env` must be a READ-ONLY live key**: create a
  second key on the same account with spot trading DISABLED (reads only).
  Shadow mode only reads; and with trading disabled, a mistaken
  `npm run flatten` from inside the paper container cannot cancel the live
  bot's orders.

It writes its own ledger (`gridbot.shadow.live.db`) and its own daily rows,
so `npm run validate` and the Overview's decision data compare the two.
`npm run flatten` refuses to run inside the paper container at all, and its
config must keep `autopilotEnabled: false` (Stage B is inert in shadow mode
and startup refuses it with `useTestnet: false`).

## Going live — operator runbook (Amendment 2026-09-15)

Every step below is yours; the code never touches keys.

1. On the account: enable the BNB fee discount; create the live trading key
   per the section above (spot only, withdrawals off, IP-whitelisted to the
   VPS); create the read-only key for paper.
2. `env/live.env`: the trading key, `WEB_CONTROL_TOKEN`, optional
   `WEB_LINK_PAPER`. `env/paper.env`: the read-only key, its own
   `WEB_CONTROL_TOKEN`, optional `WEB_LINK_LIVE`. `chmod 0600` both.
3. On the live volume's `gridbot.config.json`: `useTestnet: false`,
   `shadowMode: false`, `autopilotEnabled: false` (startup refuses it on
   live), your `totalQuoteCapital`, `feePctPerSide: 0.00075` if the BNB
   discount is on. The paper volume's config: the same, `useTestnet: false`
   — the image forces `shadowMode` regardless.
4. `docker compose build && docker compose up -d live paper`, then the
   Tailscale Serve lines above.
5. Watch the first live fill: the startup fee cross-check and "Fee reality"
   in `npm run report` must agree with `feePctPerSide`. A mismatch is loud;
   fix the config, not the number.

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
npm run resume     # lift the kill switch on a stopped bot; it trades again
                   # at the next start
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
npm run backup     # snapshot the ledger this config writes to backups/ and
                   # prune old snapshots — shadow ledgers back up to their own
                   # subdirectory, and --db/--dir override both
                   # (local runs only; VPS cron uses docker compose exec)
npm run migrate -- export --snapshot PATH
npm run migrate -- restore --snapshot PATH
                   # exclusive, sealed host transfer; restore reconciles before promotion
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

Dashboard keys: `k` twice within 3 s = kill switch (cancel all, halt). A killed bot stays halted through any restart until you press Restart on the control page, or stop it and run `npm run resume`. `q` = graceful shutdown (resting orders are left on the exchange — the screen says so).

Startup refuses to run unless everything checks out: credentials present, config
valid (fingerprint logged), `quotePerOrder` ≥ 1.5× the symbol's minNotional,
price inside the grid range with at least one grid step of margin, and local DB
reconciled against the exchange. A reconciliation mismatch that can't be repaired
mechanically prints a full diff and refuses to trade.

With no TTY (e.g. `nohup`), the dashboard is skipped and a status line is logged
every 30 s instead. State lives in `gridbot.db` (`gridbot.shadow.db` in shadow
mode on testnet data, `gridbot.shadow.live.db` in shadow mode on live data —
they are separate ledgers because their prices come from different markets);
deleting it is safe only while no orders are resting.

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

**Range trial with a paper agent** (BUILD_SPEC Amendment 2026-12-23b): three
simulated variants of the same USDT pair on live prices: `rules` (±8%), `wide`
(±20%) and `agent` (±20%, steered four times a day by the OpenAI model named in
`lab.trial.json`). No real orders, and no Binance key.

1. Create an OpenAI API key for this alone, set a spending limit on it at the
   provider, and put `OPENAI_API_KEY=...` in `env/lab.env` (gitignored).
   The lab's own cap is 5 USD a month. Never put a Binance key in this file.
2. Choose the pair and the model before starting: `symbol` in
   `gridbot.config.example.json` (BTCUSDT as shipped; it is copied into the lab's
   volume on its first start) and `agentModel` in `lab.trial.json`. Changing the
   pair, capital, loss limits, gate settings or model later means a new trial.
3. Start it: `scripts/build.sh`, then `scripts/start.sh lab`. The container
   restarts itself after a lost price feed. Without Docker,
   `npm run lab -- --matrix lab.trial.json --live-data` works too, but you must
   restart it yourself. After a host reboot, run `scripts/start.sh lab` again:
   the boot unit leaves the lab out on purpose. Held coin and the trial's progress are kept either way.
4. Read it: `docker compose exec lab node /opt/sisyphus/dist/lab.js --report`.
   The verdict appears at day 90, or day 120 if there are too few cycles. From
   day 28 it also says whether the gap between variants could be luck.

To run the first two variants without any AI, delete the `agent` entry from
`lab.trial.json` before the first start. `env/lab.env` must still exist, but can
be empty.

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
The scheduled online SQLite backup stays safe while trading, verifies each
snapshot before retention, and keeps 14 daily plus 4 weekly snapshots. It is a
disaster-recovery checkpoint, not a host-migration export: lift-and-shift uses
the exclusive procedure below and never copies a live database.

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

### Lift-and-shift a volume

This is the ownership-ledger migration protocol above, made executable. Rehearse
it on testnet. The short command forms are `npm run migrate -- export
--snapshot PATH` and `npm run migrate -- restore --snapshot PATH`; the deployed
image has build tools removed, so the VPS examples invoke the built JavaScript
directly.

1. Stop the old engine with `docker compose stop live`. Confirm it is stopped
   with `docker compose ps live`; do not infer this from `heartbeatTs` or a PID.
2. On the old host, take the consistent export:
   `docker compose run --rm --no-deps --entrypoint node live /opt/sisyphus/dist/migration.js export --db /var/lib/sisyphus/gridbot.db --snapshot /var/backups/sisyphus/live/migration.db`.
   The command takes and holds the same database-relative OS lock as the
   engine. If any process owns it, export fails. A successful export seals the
   old database so that host cannot restart and trade from it.
3. Copy only `migration.db` and `gridbot.config.json` to the new host through
   the operator's authenticated transfer path. Do not copy credential files.
   Put the snapshot in the new backup volume and the config in the new state
   volume. Keep the new service stopped and ensure its target `gridbot.db` does
   not already exist or have `-wal`/`-shm` sidecars; the restore command refuses
   to overwrite or delete any of them.
4. Before querying Binance from the new host, add the new host's stable egress
   address to the **Binance API-key IP allow-list**. A live key pinned only to
   the old egress address stops working after migration; missing this step is
   an outage, not a reconciliation result. Keep the old address only until the
   transfer is accepted, then remove it.
5. On the new host, validate and restore without starting the engine:
   `docker compose run --rm --no-deps --entrypoint node live /opt/sisyphus/dist/migration.js restore --db /var/lib/sisyphus/gridbot.db --snapshot /var/backups/sisyphus/live/migration.db`.
   Restore verifies integrity and the stopped-export seal in a private staging
   file, queries terminal-inclusive placement history after the export cutoff,
   then reconciles symbol-scoped open orders against the authorized ledgers.
   Only a clean report is atomically promoted to `gridbot.db`.
6. Inspect the report. Authorized open BUYs and protective SELLs remain resting
   and managed; restore neither places nor cancels orders. Start explicitly
   with `docker compose up -d --no-deps live`, then inspect startup
   reconciliation before leaving the process unattended.

Restore refuses if the export lock cannot prove the old local engine stopped;
the snapshot is a copied live identity or lacks the stopped-export seal; any
same-symbol exchange order lacks a restored authorized row; any restored open
row cannot be point-resolved on Binance; an active quarantine exists; or
Binance reports placement after the export cutoff. A refusal never installs
the staging database. Review an unknown order and use `npm run import` with the
explicit IDs, SELL origins/cost bases, and any inventory/dust adjustment on the
stopped source, then make a new export. Never adopt by client-ID shape.

Open orders are not themselves a refusal. Exact-state recovery is specifically
what keeps protective SELLs and pending SELL obligations represented once; a
blanket cancellation would strand acquired base. Because restore has no order
placement API, it cannot create a duplicate paired SELL or a new BUY.

For disaster recovery from a routine daily snapshot, the gap between snapshot
and failure remains real. A scheduled backup is not transfer-sealed and the
migration restore command intentionally refuses it: reconstruct/adopt the
missing exchange history with the explicit `npm run import` workflow before
promotion rather than pretending a later clean open-order view proves the
ledger complete.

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

## Daily signal for the tracks you run by hand

`npm run grid-signal` checks BTCUSDT's daily closes against their 50-day average
and sends one Telegram message: START, KEEP RUNNING, CLOSE or WAIT, and what to
do with each track. You place every trade yourself on Binance:

- **Trend** (50% of the money): buy BTC on START, sell it all on CLOSE.
- **Grid** (20%): Binance's own Spot Grid, only between START and CLOSE.
- The other 30% stays in USDT.

It reads public prices, needs only `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`,
and places no orders. The trading bot does not use it.

Record what you do with `npm run tracks`, using the prices you typed into Binance:

```sh
npm run tracks -- start 1000                     # your starting money in USDT
npm run tracks -- open trend 43500               # stop-loss price
npm run tracks -- open grid 46400 81200 43500    # lower, upper, stop-loss
npm run tracks -- close grid                     # you closed it
npm run tracks -- stop grid                      # its stop-loss sold it: 7-day wait
npm run tracks -- value 950                      # total value, once a week
npm run tracks -- add 100 800                    # you added 100; the total is now 800
npm run tracks -- take 100 700                   # you took out 100; the total is now 700
npm run tracks                                   # show what is recorded
```

With Docker, run it in the canary's volume, where the daily signal reads it:

```sh
docker compose run --rm --no-deps -T --entrypoint node canary /opt/sisyphus/dist/tracks.js open grid 46400 81200 43500
```

The daily message then also says when to reset the grid (24 hours above its upper
limit), when a stop-loss price was reached, and when the 7-day wait ends. `value`
compares your total with just holding BTC and says to stop for good at -35%. Use
`add` or `take` when you move money, so earlier losses still count; `start` again
forgets them. It only knows what you record.

The trend trader's page (next section) sends this message and keeps this record itself.
Without it, schedule the message a few minutes after 00:00 UTC, when the daily candle closes. Cron
uses the server's time zone, so 00:05 UTC is 08:05 in Malaysia:

```sh
# Server clock in UTC
5 0 * * * cd /opt/sisyphus && /usr/bin/docker compose run --rm --no-deps -T --entrypoint node canary /opt/sisyphus/dist/gridSignal.js >> /var/log/sisyphus-grid-signal.log 2>&1
```

A failed check sends CHECK FAILED instead of a signal. No message at all by
00:15 UTC means the server, cron or Telegram is down: look at the chart yourself.

## Trend trader: automatic buying and selling with real money

`trend` trades up to three coins you choose. It buys a coin on START, puts a stop-loss
order on Binance at 25% below the buy price, and sells everything it bought on CLOSE. **It trades on the live exchange;
there is no testnet mode.** It is separate from Sisyphus: own key, own record, and
market orders. The grid track stays in Binance's own bot, run by hand.

1. On Binance, create a **new** API key: Spot trading on, withdrawals and everything
   else off, restricted to the server's IP address. Do not reuse Sisyphus's key.
2. Put it in `env/trend.env` (gitignored), then `chmod 600 env/trend.env`. The page's
   password is `WEB_CONTROL_TOKEN`, 32 characters or more: make one with
   `openssl rand -hex 32` and save it in your phone's and browser's password manager.
   `WATCHDOG_URL` is optional but recommended: a ping address from a service such as
   healthchecks.io, which messages you when the hourly check stops arriving (set it to
   1 hour, with 2 hours of grace):

   ```sh
   BINANCE_API_KEY=...
   BINANCE_API_SECRET=...
   TELEGRAM_BOT_TOKEN=...
   TELEGRAM_CHAT_ID=...
   WEB_CONTROL_TOKEN=...
   WATCHDOG_URL=https://hc-ping.com/YOUR-ID
   OPENAI_API_KEY=...
   ```

   `OPENAI_API_KEY` is optional: it adds the AI's view to the list of coins. Create a key for
   this alone and set a spending limit on it at OpenAI. A ChatGPT subscription does not include one.

   Compose reads every service's file, so create the others if they are missing:
   `touch env/live.env env/canary.env env/paper.env` leaves existing ones unchanged.

3. Build it and start the page. Nothing trades yet:

   ```sh
   scripts/build.sh trend
   docker compose up -d trend
   ```

4. Make the page reachable from your own devices only, through Tailscale. Never use
   `tailscale funnel`, and do not open port 8790 in the server's firewall:

   ```sh
   sudo tailscale serve --bg --https=8445 http://127.0.0.1:8790
   tailscale serve status
   ```

5. Open the address it shows, sign in, choose "New bot", then a coin, and start it with 20 to 50 USDT.
   This checks the key, your balance and both order types with Binance's order check,
   which places nothing. Trading begins at the next hourly check.

The page stays up and does the hourly check and the daily message itself, so no cron
lines are needed; remove any you had for `trend` or `gridSignal.js`. After a failed
check it tries again in 5 minutes; if Binance blocks the server for too many requests, it
waits until the block ends.

- **Home** shows what your bots earned together, next to the same money in BTC, and a card for each
  bot: a coin, a strategy and its own money. You can check now, pause or resume new buys, change the
  amount, and sell one bot or everything.
- **New bot** shows the coins, and what the strategy did on the chosen one over the last 12 months
  next to just holding it. A bot is a "Trend" bot, which buys once, or a "Dip buyer" (50 USDT or more),
  which makes up to five equal buys as the price falls. In tests the dip buyer fell less and earned less.
- **By hand** records the grid you run on Binance and your weekly total. **History** lists it all.
  Starting, resuming, selling everything and restarting the count of
  your results ask for the password again; 5 wrong ones lock that address out for 15 minutes.

**Choosing a coin.** Once a day the page lists the 10 most traded USDT coins, without
stablecoins, wrapped coins, gold and coins with less than 14 months of prices. For each it shows today's
signal, trading volume, usual daily move, and how the price and this trader's rule did over 12
months. With an OpenAI key, the AI explains the list and picks two at most, or none. It sees only
those numbers, cannot trade, costs at most 5 USD a month, and does not know the news. After 30
days its picks are compared with BTC.

- Each coin has its own money, stop-loss, 7-day wait and -50% limit. To switch, sell one coin
  and start another. A coin that is waiting to buy also counts towards the three.
- If Binance is going to delist a coin, sell it before trading ends: afterwards the trader cannot.
- The page never shows or changes the API key, and it cannot run Binance's own grid bot.
- Signing in to Sisyphus's own page on the same server signs you out here, and the
  other way round: browsers share cookies between ports.

If the page is not reachable, the same commands work on the server:

```sh
docker compose run --rm --entrypoint node trend /opt/sisyphus/dist/trend.js
docker compose run --rm --entrypoint node trend /opt/sisyphus/dist/trend.js sell-all
```

`sell-all` is for every coin; add a name, such as `sell-all ETH`, for one.

- It never spends more than you gave it, and never sells a coin it did not buy.
- Each coin stops for good at -50% of its own money. All running bots sell and stop when together they
  are down 40% of the money they were given, so a single bot stops at -40%. Bots that already stopped
  do not count. This is checked once an hour, so a sudden fall can cost more. After any stop, only a
  new `start` lets it trade again.
- If you sell or move a bot's coin yourself, that bot stops. The coin counts at its price of that moment,
  not as a loss.
- After a stop-loss it waits 7 days, even if you run `start` again.
- One command runs at a time, for all coins together. `sell-all` and the others first wait for a
  check that is still busy, up to an hour. Keep it open; Ctrl-C cancels it while it waits.
- `sell-all` stops every coin first and then sells them one after another.
  If it then fails but says "It has stopped", the next check sells the coin. Without
  those words nothing was stopped: run it again, or sell on Binance yourself.
- Do not run Sisyphus live on the same account: its `flatten` cancels every BTCUSDT
  order, this stop-loss included. Turn off Simple Earn's Auto-Subscribe, which moves
  USDT out of Spot.
- Without Docker: `npm run trend-page`, and `npm run trend -- sell-all` for the commands.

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
