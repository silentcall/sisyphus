#!/usr/bin/env bash
# Recenter a STOPPED instance's grid onto a freshly derived range.
#
#   scripts/recenter.sh                 # canary (testnet) — the safe default
#   scripts/recenter.sh --dispose       # also authorize maker-only disposal
#   scripts/recenter.sh --live live     # the real trader; --live is required
#
# This adds no strategy. It drives the existing 13.3 re-range machine:
#   1. dist/scan.js     persists a fresh scan snapshot
#   2. dist/rotate.js --rerange
#        derives the incumbent's range from that snapshot (rerangeFromScan),
#        prints the plan, and requires you to type the symbol before it
#        flattens, reconciles and writes the new bounds.
#
# The scan MUST persist: rerangeFromScan reads store.latestScanRows(), so a
# non-persisting scan would leave the re-range with no target. That out-of-band
# row also becomes autopilot R1 evidence. chaosDrill.ts does the same
# scan-then-rotate sequence, so this is the designed workflow, not a shortcut.
#
# npm is deliberately removed from the runtime image (see Dockerfile), so the
# node entrypoints are invoked directly rather than through `npm run`.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/.."
# shellcheck source=scripts/compose-guard.sh
. "$here/compose-guard.sh"

svc=""
allow_live=0
extra=()

for arg in "$@"; do
  case "$arg" in
    --live) allow_live=1 ;;
    --dispose) extra+=(--dispose) ;;
    live|canary|paper)
      # One target only. This flattens and rewrites config; last-wins on a
      # typo'd second name is not an acceptable failure mode here.
      if [ -n "$svc" ]; then
        echo "refusing: name one service, got '$svc' and '$arg'" >&2
        exit 2
      fi
      svc="$arg"
      ;;
    *) echo "unknown argument: $arg (expected live, canary, --live, --dispose)" >&2; exit 2 ;;
  esac
done

if [ -z "$svc" ]; then
  if [ "$allow_live" -eq 1 ]; then
    echo "refusing: --live needs an explicit service name, e.g. scripts/recenter.sh --live live" >&2
    exit 2
  fi
  svc=canary
fi

if [ "$svc" = paper ]; then
  echo "refusing: paper is a shadow instance with nothing to re-range. rotate.js" >&2
  echo "refuses shadow mode itself; this stops earlier, before paper is stopped." >&2
  exit 2
fi
if [ "$svc" = live ] && [ "$allow_live" -ne 1 ]; then
  echo "refusing to recenter 'live' without --live" >&2
  exit 2
fi
if [ ! -f "env/$svc.env" ]; then
  echo "missing env/$svc.env" >&2
  exit 2
fi
if [ ! -t 0 ]; then
  echo "refusing: rotate asks you to type the symbol to confirm, so this needs a terminal." >&2
  exit 2
fi

# One start-or-recenter per service at a time, held until this script exits.
# rotate.ts only locks the database inside each container run, not across this
# probe, scan, wait and rotate sequence. Without this, a second operator could
# probe NONE, then walk into a plan the first one persisted and have rotate
# resume it with no prompt (rotate.ts auto-resumes any existing plan), or
# start.sh could bring the engine up in the middle of the re-range.
acquire_service_lock "$svc" recenter || exit 2

if ! warn_compose_override; then
  # This script flattens. An override that can redirect the account, the ledger
  # or the code is not something to let scroll past.
  printf 'An override can redirect this instance. Type yes to continue: '
  read -r ack
  [ "$ack" = yes ] || { echo "aborted — nothing was touched" >&2; exit 2; }
fi

# set -e must never leave the instance silently stopped without saying so, and
# must never leave the rotate transcript lying in /tmp.
restarted=0
stopped=0
rotate_log=""
rotate_started=0
probe_err=""
probe_out=""
on_exit() {
  status=$?
  [ -n "$rotate_log" ] && rm -f "$rotate_log"
  [ -n "$probe_err" ] && rm -f "$probe_err"
  [ -n "$probe_out" ] && rm -f "$probe_out"
  if [ "$status" -ne 0 ] && [ "$restarted" -eq 0 ] && [ "$stopped" -eq 1 ]; then
    echo "" >&2
    echo "!! $svc is STOPPED and was NOT restarted (exit $status)." >&2
    if [ "$rotate_started" -eq 1 ]; then
      # Past this point rotate may have flattened and persisted a rotation
      # state, and the engine refuses to start while one is in progress, so
      # start.sh would only produce a restart loop.
      echo "!! rotate.js had started: orders may already be cancelled and a rotation" >&2
      echo "!! state saved. Read its output above. Do NOT start the bot; resume or" >&2
      echo "!! finish the rotation first:" >&2
      echo "!!   docker compose run --rm --no-deps $svc node /opt/sisyphus/dist/rotate.js" >&2
      exit "$status"
    fi
    echo "!! rotate.js never ran, so no orders were cancelled and nothing was written." >&2
    if [ "$allow_live" -eq 1 ]; then
      echo "!! Inspect, then start it yourself:  scripts/start.sh --live $svc" >&2
    else
      echo "!! Inspect, then start it yourself:  scripts/start.sh $svc" >&2
    fi
  fi
}
trap on_exit EXIT

# STEP 1: the image revision ALONE. Nothing may open the ledger before this
# gate. GridStore's constructor migrates and stamps schemaVersion forward, so
# probing with a NEWER-than-HEAD image would migrate the ledger, then this
# script would send the operator back to an older build that refuses to open
# its own ledger ever again ("schema version N is newer than this build").
echo "==> checking the image revision"
# Run a probe container and extract exactly one "MARKER value" line.
# Fails closed on a non-zero exit, and on zero or several marker lines. The old
# form piped docker straight into sed and swallowed the status with a trailing
# or-true, so a container that printed a plausible marker and then failed
# passed as success.
probe_value=""
run_probe() {
  local marker=$1; shift
  local status=0 count
  : >"$probe_out"
  docker compose run --rm --no-deps "$svc" "$@" >"$probe_out" 2>"$probe_err" || status=$?
  if [ "$status" -ne 0 ]; then
    echo "refusing: the $marker probe exited $status. Underlying error:" >&2
    sed 's/^/    | /' "$probe_err" >&2
    exit 1
  fi
  # grep -c exits 1 on zero matches; the count itself is what gets checked.
  count=$(tr -d '\r' <"$probe_out" | grep -c "^$marker ") || count=0
  if [ "$count" -ne 1 ]; then
    echo "refusing: expected one $marker line from the probe, got $count." >&2
    sed 's/^/    | /' "$probe_err" >&2
    exit 1
  fi
  probe_value=$(tr -d '\r' <"$probe_out" | sed -n "s/^$marker //p")
}

probe_err=$(mktemp)
probe_out=$(mktemp)
run_probe BUILD node -e 'console.log("BUILD " + (process.env.SISYPHUS_BUILD_SHA || "unknown"))'
build=$probe_value

head_sha=$(git rev-parse HEAD 2>/dev/null || echo unknown)
dirty=$(git status --porcelain 2>/dev/null | head -1)
build_sha=${build%-dirty}
build_dirty=0
[ "$build" != "$build_sha" ] && build_dirty=1

if [ "$build" = unknown ]; then
  echo "!! this image carries no build stamp, so its revision CANNOT be verified." >&2
  echo "!! Rebuild with the stamp:  scripts/build.sh $svc" >&2
  if [ "$svc" = live ]; then
    echo "refusing: an unverifiable image will not be used against live." >&2
    exit 1
  fi
  echo "!! continuing for $svc because it is not the live trader." >&2
elif [ "$build_sha" != "$head_sha" ]; then
  echo "refusing: the image was built from $build but HEAD is $head_sha." >&2
  echo "Everything below would run the image's engine code, not this tree's." >&2
  echo "  scripts/build.sh $svc" >&2
  exit 1
elif [ "$build_dirty" -eq 1 ] && [ "$svc" = live ]; then
  # A clean tree now proves nothing: the image may hold edits since stashed.
  echo "refusing: this image was built from a dirty tree ($build), so it holds code" >&2
  echo "that is in no commit. Commit, rebuild with scripts/build.sh, then retry." >&2
  exit 1
elif [ -n "$dirty" ] && [ "$svc" = live ]; then
  # The stamp is whatever the builder passed. On a dirty tree it names a commit
  # that does not describe the code in the image.
  echo "refusing: the working tree is dirty, so the stamp $head_sha does not" >&2
  echo "describe what is actually in the image. Commit or stash before live." >&2
  exit 1
else
  echo "    image matches HEAD ($head_sha)"
  [ "$build_dirty" -eq 1 ] && echo "    note: image was built from a dirty tree ($build)." >&2
  [ -n "$dirty" ] && echo "    note: tree is dirty; the stamp may not describe the image." >&2
fi

# Stop only NOW, after the revision gate and before anything opens the ledger.
# The revision check reads an env var in a throwaway container and touches no
# database, so a refusal there must not take the instance down (for live, that
# would leave fills without their paired orders until a manual restart).
# The ledger probe below, however, must run against a quiet database:
#   - Stage B in the running engine persists rotation plans itself, so probing
#     before the stop is a time-of-check/time-of-use race with a window that
#     spans the scan and the 95s heartbeat wait.
#   - GridStore's constructor runs exec(SCHEMA) and #migrate(), which includes
#     a DROP TABLE branch. That is DDL, not a read, and must not run beside a
#     live writer holding the lock.
echo "==> stopping $svc so the probe and the re-range hold the database alone"
stopped=1
docker compose stop "$svc"
stopped_at=$(date +%s)

# STEP 2: only now may anything open the ledger.
echo "==> checking for a pending rotation plan"
run_probe ROTATION node --input-type=module -e '
const state = await import("/opt/sisyphus/dist/state.js");
if (typeof state.ledgerDatabasePath !== "function") { console.log("ROTATION STALE_IMAGE"); process.exit(0); }
const { loadConfigFile } = await import("/opt/sisyphus/dist/config.js");
const { readRotation } = await import("/opt/sisyphus/dist/rotate.js");
const cfg = loadConfigFile();
const store = new state.GridStore(state.ledgerDatabasePath(cfg));
try {
  const r = readRotation(store);
  console.log("ROTATION " + (r ? `PENDING ${r.state} ${r.plan.kind} ${r.plan.fromSymbol}->${r.plan.toSymbol}` : "NONE"));
} finally { store.close(); }
'
rotation=$probe_value

if [ "$rotation" = STALE_IMAGE ]; then
  echo "refusing: the image predates this working tree." >&2
  echo "  scripts/build.sh $svc" >&2
  exit 1
fi
if [ "$rotation" != NONE ]; then
  echo "refusing: a rotation plan is already persisted: $rotation" >&2
  echo "rotate would execute THAT plan with no prompt and ignore --rerange." >&2
  echo "Resolve it deliberately first, inside the container:" >&2
  echo "  docker compose run --rm --no-deps $svc node /opt/sisyphus/dist/rotate.js" >&2
  exit 1
fi

echo "==> refreshing the scan snapshot (rerangeFromScan rejects a stale one)"
docker compose run --rm --no-deps "$svc" node /opt/sisyphus/dist/scan.js

# rotate refuses while the heartbeat is <90s old; the bot we just stopped wrote
# one seconds ago. chaosDrill.ts waits 95s for the same reason. The scan above
# already burned part of it.
while [ $(( $(date +%s) - stopped_at )) -lt 95 ]; do
  left=$(( 95 - ($(date +%s) - stopped_at) ))
  echo "    waiting ${left}s for the heartbeat to go stale (rotate refuses on a fresh one)"
  sleep 5
done

echo "==> re-ranging $svc"
rotate_log=$(mktemp)
rotate_started=1
docker compose run --rm --no-deps "$svc" node /opt/sisyphus/dist/rotate.js --rerange "${extra[@]}" \
  2>&1 | tee "$rotate_log"

# rotate exits 0 on a mistyped confirmation, so exit status alone cannot tell
# "applied" from "aborted".
if grep -q "aborted — nothing was changed" "$rotate_log"; then
  aborted=1
else
  aborted=0
fi

if [ "$aborted" -eq 1 ]; then
  echo ""
  echo "==> ABORTED at the confirmation prompt. The config is UNCHANGED."
fi

if [ "$svc" = live ]; then
  restarted=1
  echo "==> live is left STOPPED on purpose. Start it yourself when you have read the plan:"
  echo "    scripts/start.sh --live live"
else
  if [ "$aborted" -eq 1 ]; then
    echo "==> restarting $svc on its OLD config"
  else
    echo "==> restarting $svc on the new range"
  fi
  docker compose up -d --no-deps "$svc"
  restarted=1
  docker compose ps "$svc"
fi
