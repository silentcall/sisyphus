#!/usr/bin/env bash
# Shared guard, sourced by start.sh and recenter.sh. Not executable on its own.
#
# compose.override.yaml (or .yml) is untracked and auto-applied to every
# `docker compose` command. It can redirect env_file, environment, volumes,
# image, command, entrypoint or build — so a host-local edit could point an
# instance at the wrong key file or the wrong LEDGER with no trace in git.
#
# Values are NEVER printed. An override is exactly where an operator might
# inline BINANCE_API_SECRET, and echoing that to the terminal and scrollback is
# the same exposure CLAUDE.md forbids for .env.
#
# Returns 1 when a risky key is present, so the caller can require confirmation
# on a path that flattens. Returns 0 otherwise.
warn_compose_override() {
  local ovr risky found=0
  risky='env_file|environment:|volumes:|image:|command:|entrypoint:|build:'
  for ovr in compose.override.yaml compose.override.yml; do
    [ -f "$ovr" ] || continue
    # `docker compose config` renders EVERY service and dies on any missing
    # env_file, so it cannot be used to show effective settings here.
    echo "note: $ovr is untracked and is auto-applied to every compose command." >&2
    # -n plus p: print ONLY lines that reduce to "line N: key". A matched line
    # that does not fit that shape is DROPPED, never passed through — a secret
    # can sit on a line that merely mentions a risky word (in a comment, say),
    # and a plain `sed s///` would echo it verbatim.
    local keys
    keys=$(grep -nE "$risky" "$ovr" \
      | sed -nE 's/^([0-9]+):[[:space:]]*-?[[:space:]]*([A-Za-z_]+):.*$/    | line \1: \2/p')
    if [ -n "$keys" ]; then
      found=1
      echo "!! it can redirect the account, the ledger or the code." >&2
      echo "!! Keys present, values withheld because an override may hold a secret:" >&2
      printf '%s\n' "$keys" >&2
      echo "!! Read $ovr yourself before continuing." >&2
    else
      # Deliberately not phrased as "safe": this only rules out the keys above.
      echo "   no account, ledger, code or env keys matched. Other keys are not checked." >&2
    fi
    echo "" >&2
  done
  return $found
}

# One lock per service, shared by start.sh and recenter.sh and HELD by the
# caller until it exits (the descriptor is opened with `exec`, so it lives in
# the calling shell, not in this function).
#
# The path is derived from this checkout and the service name only. It must not
# depend on the caller's environment: with ${TMPDIR:-/tmp}, two operators with
# different TMPDIR values took different locks for the same service. On the VPS
# every operator works in the same checkout, so they share one lock file.
#
# The file is opened read-only for flock(2), so a lock file created by another
# user with 0644 permissions can still be locked.
sisyphus_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
acquire_service_lock() {
  local svc=$1 purpose=$2 dir file fd
  dir="$sisyphus_root/.run/locks"
  mkdir -p "$dir"
  file="$dir/$svc.lock"
  [ -e "$file" ] || : >"$file"
  exec {fd}<"$file"
  if ! flock -n "$fd"; then
    echo "refusing to $purpose $svc: another start or recenter of $svc holds $file" >&2
    return 1
  fi
}
