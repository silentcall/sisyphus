#!/usr/bin/env bash
# Start one or more Sisyphus instances by name. Same image, separate processes.
#
#   scripts/start.sh                # canary (testnet) — the safe default
#   scripts/start.sh paper          # shadow mode on live data, no orders
#   scripts/start.sh canary paper   # both
#   scripts/start.sh lab            # range trial: simulated variants, no orders
#   scripts/start.sh --live live    # the real trader; --live is required
#
# Never starts `live` without --live, so a bare invocation can never trade.
# Rebuild with `scripts/build.sh` when the code has changed — never a bare
# `docker compose build`, which de-stamps the shared sisyphus:local tag.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/.."
# shellcheck source=scripts/compose-guard.sh
. "$here/compose-guard.sh"

allow_live=0
services=()
for arg in "$@"; do
  case "$arg" in
    --live) allow_live=1 ;;
    live|canary|paper|lab) services+=("$arg") ;;
    *) echo "unknown argument: $arg (expected live, canary, paper, lab, --live)" >&2; exit 2 ;;
  esac
done
[ "${#services[@]}" -eq 0 ] && services=(canary)

for svc in "${services[@]}"; do
  if [ "$svc" = live ] && [ "$allow_live" -ne 1 ]; then
    echo "refusing to start 'live' without --live" >&2; exit 2
  fi
  if [ "$svc" = lab ] && [ ! -f env/lab.env ]; then
    echo "missing env/lab.env — create it with only ANTHROPIC_API_KEY in it, or empty if lab.trial.json has no agent. Never put a Binance key there. chmod 0600" >&2; exit 2
  fi
  if [ ! -f "env/$svc.env" ]; then
    echo "missing env/$svc.env — copy .env.example there, fill it in, chmod 0600" >&2; exit 2
  fi
done

# Hold the per-service lock across `docker compose up`, so a recenter cannot
# acquire it and stop the service while this start is still in flight, and this
# start cannot bring the engine up in the middle of a re-range. Checking and
# immediately releasing the lock would not do either.
for svc in "${services[@]}"; do
  acquire_service_lock "$svc" start || exit 2
done

warn_compose_override || true
docker compose up -d --no-deps "${services[@]}"
docker compose ps "${services[@]}"
echo "logs: docker compose logs -f ${services[*]}"
