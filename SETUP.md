# Setup guide

A linear walkthrough from a bare machine to a running bot. Reference material
lives in [README.md](README.md) — this file is the order to do things in, and
the checkpoints that tell you a step actually worked.

Read the [risk framing](README.md#status) first if you have not. This is a
validation project, not an income system, and it loses money in strong trends
by design.

---

## Part 1 — Local (Windows 11 + WSL2)

The goal of Part 1 is to see the bot trade on testnet and render its web UI on
your own machine. Nothing here can touch real money: `useTestnet` stays true.

### 1.1 Check your WSL

```bash
ps -p 1 -o comm=        # want: systemd
df -h .                 # want: a /dev/sdX root, NOT a /mnt/c path
```

Two things matter. **systemd as PID 1** lets you run Docker Engine natively.
And the repo must live on the **WSL ext4 disk**, never under `/mnt/c` —
SQLite's file locking is unreliable across the Windows filesystem translation
layer, and WAL mode makes it worse. If your clone is under `/mnt/c`, move it
to `~` before going further.

If PID 1 is not systemd, add this to `/etc/wsl.conf` and run
`wsl --shutdown` from PowerShell:

```ini
[boot]
systemd=true
```

### 1.2 Install Docker

Two options. Both work; they differ in how close they are to your VPS.

**Option A — Docker Engine in WSL (matches production).**

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# Use your own codename if Docker publishes it; noble is the safe fallback,
# because Docker's repo lags new Ubuntu releases by months.
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/ubuntu noble stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker $USER && newgrp docker
```

**Option B — Docker Desktop for Windows.** Install it, then
Settings → Resources → WSL Integration → enable your distro. Free for personal
use. The GUI is nice; the cost is that your local daemon lifecycle differs from
the VPS, so you cannot rehearse the boot unit locally. That is a VPS concern
anyway.

Either way, membership of the `docker` group is effectively root on this
machine. Fine on a dev box.

**Checkpoint:**

```bash
docker run --rm hello-world
docker compose version
```

### 1.3 Testnet credentials

Create a key at <https://testnet.binance.vision>. Testnet keys are separate
from live ones and cannot touch real funds.

```bash
cd ~/gridbot
mkdir -p env && umask 077
cat > env/canary.env <<'EOF'
BINANCE_API_KEY=your_testnet_key
BINANCE_API_SECRET=your_testnet_secret
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
EOF
printf 'WEB_CONTROL_TOKEN=%s\n' "$(openssl rand -hex 32)" >> env/canary.env
chmod 600 env/canary.env
```

`env/` is gitignored. Never put credentials in `gridbot.config.json` — that
file is editable through the web UI.

### 1.4 First start

```bash
docker compose build
docker compose up -d --no-deps canary
docker compose logs -f canary
```

The first start **will refuse**, and that is correct. A fresh volume is seeded
from the example config, which has `lowerBound: 0` and `upperBound: 0`, so
validation rejects it. You will see a `REFUSING TO START` line naming the
problem.

### 1.5 Configure the grid

The config lives inside the volume, so edit it through the container:

```bash
docker compose run --rm --entrypoint sh canary -c 'cat /var/lib/sisyphus/gridbot.config.json'
```

Pick a symbol and a range around its **current** price. The rules startup
enforces:

- price must sit inside the range with at least one grid step of margin, so
  centre the range on spot;
- the step at the top of the range must clear the fee floor — at 10 grids, a
  band of roughly ±4.5% works at 0.075%/side.

Write the file back:

```bash
docker compose run --rm --entrypoint sh canary -c 'cat > /var/lib/sisyphus/gridbot.config.json' <<'EOF'
{
  "useTestnet": true,
  "shadowMode": false,
  "symbol": "LINKUSDT",
  "lowerBound": 7.80,
  "upperBound": 8.55,
  "numGrids": 10,
  "quotePerOrder": 12,
  "totalQuoteCapital": 120,
  "feePctPerSide": 0.00075,
  "telegramEnabled": false,
  "webControlEnabled": true,
  "webControlPort": 8787
}
EOF
docker compose up -d --force-recreate --no-deps canary
```

`telegramEnabled` defaults to **true**, and startup refuses when the token and
chat id are empty — so leaving it out here, with the 1.3 template's blank
Telegram values, produces a `REFUSING TO START` loop rather than a running bot.
Set it false for the local run, or fill in real Telegram credentials.

For Part 2 it must be **true**: the login alerts are how the 2.4 two-device
check is performed, and they are your only notification that the bot halted.

**Checkpoint:** the log shows `starting TESTNET <symbol>`, then a grid arming
with BUY orders below the price, then
`web control listening on http://0.0.0.0:8787`.

Startup works through the checks in order, so the last line tells you what to
fix next:

```
starting TESTNET LINKUSDT — config fingerprint 41807a3ee323
deployment testnet override asserted — effective useTestnet=true
filters ok: tick 0.00100000, step 0.01000000, minNotional 5
price 8.20 inside [7.8, 8.55] with margin
gate seeded with 500 candles (361 required)
```

`Binance HTTP 401 (code -2014) ... API-key format invalid` at this point means
everything but your credentials is right — `env/canary.env` still holds
placeholders.

A refusal is a **permanent** failure, but `restart: on-failure` will keep
retrying it with backoff, so the log repeats the same block forever. That is
expected; fix the cause and `docker compose up -d --force-recreate --no-deps
canary`.

### Starting, restarting and stopping

There is no start button in the web UI and there cannot be one: the control
server runs inside the bot process, so a stopped bot has nothing listening.

| Want                  | Do                                                      |
| --------------------- | ------------------------------------------------------- |
| Apply a staged config | **Restart the engine** in the web UI                    |
| Stop for a while      | **Stop the engine**, then `docker compose up -d canary` |
| Stop and be flat      | **Halt and cancel all orders**                          |
| Start after a stop    | `docker compose up -d --no-deps canary`                 |

After **Halt and cancel all orders** the bot stays halted through crashes,
reboots and `docker compose up`. **Restart the engine** resumes it. If the page
is out of reach, stop the bot, then:

```sh
docker compose run --rm --no-deps canary node /opt/sisyphus/dist/resume.js
```

and start it again.

Restart works by exiting 75 instead of 0, so the supervisor that is already
watching brings the process straight back. Resting orders stay at the exchange
through the gap and startup reconciles against them. A stop exits 0, which
both Docker and `run-forever.sh` treat as deliberate, so it stays down.

### 1.6 The web UI

Open <http://127.0.0.1:8788> and sign in with the `WEB_CONTROL_TOKEN` from
`env/canary.env`.

You should see the grid drawn as a ladder with your resting orders marked, a
verdict line, PnL, fills and the event log. Controls are at the bottom: staged
config edits, stop, and the kill switch behind a two-step confirm.

Leave it running for a day. This is the point of Part 1 — real fills, real
reconnects, real reconciliation.

---

## Part 2 — VPS (live + canary)

Do not start Part 2 until Part 1 has run for a while without halting.

### 2.1 Host

Any always-on Linux VPS. Install Docker Engine as in 1.2, then Tailscale:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

**Never run `tailscale funnel`.** Funnel is the public-internet product and
would undo the entire security model — the control plane is meant to be
reachable only from your tailnet.

### 2.2 Deploy

```bash
git clone <your remote> /opt/sisyphus && cd /opt/sisyphus
mkdir -p env && umask 077
# env/canary.env  — testnet keys, its own WEB_CONTROL_TOKEN
# env/live.env    — TESTNET keys for now; live keys come later
docker compose build
docker compose up -d canary
```

Start the **canary only**. Live stays down until you have proven the host.

### 2.3 Expose over Tailscale

```bash
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8788   # canary
sudo tailscale serve --bg --https=443  http://127.0.0.1:8787   # live, later
tailscale serve status
```

### 2.4 The preflight that actually matters

Detailed in [README](README.md#remote-web-control--tailscale-only). The
load-bearing one:

> Sign in from **two different tailnet devices** — a laptop and a phone.
> Confirm the Telegram login alerts show **two distinct IPs**.

If both logins report the same address, `X-Forwarded-For` is not surviving the
Docker NAT hop, the per-IP lockout is filing every request under one address,
and one attacker could lock you out of your own bot. **Leave web control
disabled until that is resolved.**

The NAT hop itself was measured on 2026-08-06: a published port does arrive from
the bridge gateway rather than loopback, which is why `compose.yaml` sets
`WEB_TRUST_PROXY_GATEWAY: "true"` on both services. The startup log states which
gateway it trusted:

```
web control trusts X-Forwarded-For from gateway 172.18.0.1
```

If that line is missing, or reads `WARNING: WEB_TRUST_PROXY_GATEWAY is set but
no default route was found`, the two-device check above will fail — fix it
before enabling live web control.

### Chaos drills and a running bot

`npm run chaos-drill` flattens and cancels as part of exercising the rotation
machine. It refuses to start when the exchange holds open orders its own
database does not recognise, because that means a second bot is trading the
same symbol on the same API key and the drill would cancel that bot's grid.

This is not hypothetical. On 2026-08-08 the drill ran on the host against the
same testnet key as the containerised canary, cancelled the canary's live grid,
and left its own orders behind for the canary to adopt. The engine recovered
correctly — it recognised a stale generation, cancelled the orphans and
re-armed, with the ledger intact — but on a live key that would not have been
a near-miss. Drill against a key no other bot is using.

### 2.5 Reboot recovery

```bash
sudo cp scripts/sisyphus.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable sisyphus
```

Four lines whose only job is `docker compose up -d` after Docker and clock
sync. It exists because no Docker restart policy provides both
"a clean stop stays stopped" and "come back after a reboot".

---

## Part 3 — Going live

Everything above is reversible. This part is not. Work through
[Section 14's gates](BUILD_SPEC.md) and [17.4's sequence](BUILD_SPEC.md); the
short form:

1. **Binance live keys**: spot trading only, **withdrawals disabled**, IP
   whitelisted to the VPS. A key that can withdraw is the one mistake with no
   recovery.
2. **Enable the BNB discount in your Binance account.** The code converts BNB
   commissions now, but only if the discount is actually switched on. Then set
   `feePctPerSide: 0.00075`.
3. **Size to gate G2**: `totalQuoteCapital: 120`. Not more. The expectation in
   writing is single-digit dollars a month — you are buying evidence, not
   income.
4. Set the range on `env/live.env`'s instance, using live keys.
5. Flip `useTestnet: false` **on the live instance only**. The canary carries a
   source-level pin (`SISYPHUS_FORCE_TESTNET`) and will refuse to run live
   whatever its config says.
6. `docker compose up -d --force-recreate --no-deps live`, and watch it.

---

## Deploying a change afterwards

```bash
cd /opt/sisyphus && git pull && docker compose build
docker compose up -d --no-deps --force-recreate canary   # canary FIRST
# watch it for a while, then:
docker compose up -d --no-deps --force-recreate live
```

`docker compose restart` does **not** pick up a new image — it restarts the
existing container on its old one. `--force-recreate` is what makes
canary-first real rather than theatre.

---

## Troubleshooting

| Symptom                                           | Cause                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `REFUSING TO START: current price ... not inside` | Range is stale. Re-centre it on spot.                                                                                                |
| `REFUSING TO START: WEB_CONTROL_TOKEN is not set` | `webControlEnabled: true` without a token in the env file.                                                                           |
| Binance error `-1021`                             | WSL clock drifted after sleep. `sudo hwclock -s`.                                                                                    |
| Web UI unreachable                                | Container binds `0.0.0.0` internally and Docker publishes to host loopback — check `docker compose ps` shows `127.0.0.1:8788->8787`. |
| Both logins show one IP                           | The `X-Forwarded-For` problem in 2.4. Check the startup log names a trusted gateway; if not, disable web control.                    |
| Bot down, orders resting                          | `npm run flatten` equivalent: `docker compose exec live node /opt/sisyphus/dist/flatten.js`.                                         |

**Before wiping any database, flatten first.** Deleting the DB cancels
nothing; reconciliation would then adopt the orphaned orders with no cost
basis and fabricate break-even cycles.
