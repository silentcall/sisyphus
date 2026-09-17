#!/usr/bin/env bash
# Build the image WITH its revision stamp.
#
#   scripts/build.sh            # all services
#   scripts/build.sh canary     # one service
#
# Use this instead of a bare `docker compose build`. All three services publish
# to the single tag `sisyphus:local`, so a bare build with SISYPHUS_BUILD_SHA
# unset stamps "unknown" and overwrites the shared tag — which silently
# de-stamps the LIVE image too, and recenter.sh will then refuse to touch live.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/.."

sha=$(git rev-parse HEAD 2>/dev/null || echo unknown)
if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then
  echo "note: the working tree is dirty, so $sha does not fully describe this image." >&2
  echo "      recenter.sh refuses a dirty tree against live." >&2
fi

echo "==> building with SISYPHUS_BUILD_SHA=$sha"
SISYPHUS_BUILD_SHA="$sha" docker compose build "$@"
echo "==> built. Recreate a service with:  scripts/start.sh <service>"
