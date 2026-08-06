#!/usr/bin/env bash
# Supervised restart loop for the trading bot. Restarts `dist/index.js`
# whenever it exits non-zero — a hard halt (e.g. stale market data, spec
# section 17) or a startup refusal (e.g. a transient network error) — so a
# recoverable blip doesn't need a human to notice and retype the command.
#
# Every restart runs the FULL startup sequence (reconcile, price-in-range
# check, gate seeding, connectivity checks) from scratch. That sequence is
# the actual safety gate; this script does not weaken it or make any trading
# decision — it only automates re-running the command a human would type.
#
# A clean exit (code 0 — graceful quit via q/Ctrl+C) stops the loop instead
# of respawning: that was an intentional stop, not a fault. Exit code 75 is
# the web UI's deliberate restart request, so it respawns immediately without
# counting as a crash.
#
# Backoff is per-crash-loop, not global: a failure after a long healthy run
# resets to the fast retry; failures in quick succession back off up to 300s,
# so a persistent problem (bad credentials, exhausted rate limit) doesn't
# hammer the exchange.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build

fails=0
while true; do
  start_ts=$(date +%s)
  echo "[supervisor] starting at $(date -Iseconds) (consecutive fast fails: ${fails})"
  set +e
  node --env-file-if-exists=.env dist/index.js
  code=$?
  set -e
  ran_secs=$(( $(date +%s) - start_ts ))

  if [ "$code" -eq 0 ]; then
    echo "[supervisor] clean exit (code 0) after ${ran_secs}s — stopping, no restart"
    exit 0
  fi

  if [ "$code" -eq 75 ]; then
    fails=0
    echo "[supervisor] restart requested (code 75) after ${ran_secs}s — restarting immediately"
    continue
  fi

  if [ "$ran_secs" -ge 300 ]; then
    fails=0
  else
    fails=$((fails + 1))
  fi
  delay=$(( fails < 6 ? 10 * (2 ** fails) : 300 ))
  echo "[supervisor] exited with code ${code} after ${ran_secs}s — restarting in ${delay}s"
  sleep "$delay"
done
