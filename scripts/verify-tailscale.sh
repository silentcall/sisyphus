#!/bin/sh
# Phase 3.2 acceptance probe. Run on the VPS only after testing one permitted
# and one denied tailnet identity and recording the browser checks in EVIDENCE.
# This script never loads an env file and never handles the control token.
set -eu

service=${1:-}
url=${2:-}
evidence=${3:-}

if [ "$service" != "live" ] && [ "$service" != "canary" ]; then
  echo "usage: scripts/verify-tailscale.sh live|canary HTTPS_URL EVIDENCE" >&2
  exit 2
fi
if [ -z "$url" ] || [ -z "$evidence" ] || [ ! -f "$evidence" ]; then
  echo "HTTPS_URL and an existing non-secret EVIDENCE file are required" >&2
  exit 2
fi

case "$service" in
  live) host_port=8787 ;;
  canary) host_port=8788 ;;
esac

work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM

tailscale serve status --json > "$work_dir/serve.json"
if ! grep -F "http://127.0.0.1:$host_port" "$work_dir/serve.json" >/dev/null; then
  echo "FAIL: Tailscale Serve does not target host loopback port $host_port" >&2
  exit 1
fi

tailscale funnel status --json > "$work_dir/funnel.json"
if grep -E '"AllowFunnel"[[:space:]]*:[[:space:]]*true|"Funnel"[[:space:]]*:[[:space:]]*true' "$work_dir/funnel.json" >/dev/null; then
  echo "FAIL: Funnel is enabled" >&2
  exit 1
fi

published=$(docker compose port "$service" 8787)
if [ "$published" != "127.0.0.1:$host_port" ]; then
  echo "FAIL: $service is published as $published, expected 127.0.0.1:$host_port" >&2
  exit 1
fi

container_id=$(docker compose ps -q "$service")
if [ -z "$container_id" ]; then
  echo "FAIL: $service container is not running" >&2
  exit 1
fi
gateway=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$container_id")
if [ -z "$gateway" ]; then
  echo "FAIL: Docker bridge gateway was not resolved" >&2
  exit 1
fi
if ! docker compose logs "$service" 2>&1 | grep -F "web control trusts X-Forwarded-For from gateway $gateway" >/dev/null; then
  echo "FAIL: Node did not record the Docker NAT peer $gateway as its trusted proxy" >&2
  exit 1
fi

curl --fail --silent --show-error --dump-header "$work_dir/headers" --output /dev/null "$url"
for header in Content-Security-Policy X-Frame-Options X-Content-Type-Options Referrer-Policy; do
  if ! grep -i "^$header:" "$work_dir/headers" >/dev/null; then
    echo "FAIL: $header missing through the HTTPS Serve path" >&2
    exit 1
  fi
done

# These checks need two real identities and an authenticated browser. The
# evidence file contains decisions and observed addresses, never credentials.
for fact in \
  'tailnet_policy_tests=pass' \
  'permitted_identity_https=pass' \
  'denied_identity_https=blocked' \
  'distinct_tailnet_alert_ips=yes' \
  'cookie_Secure=yes' \
  'cookie_HttpOnly=yes' \
  'cookie_SameSite=Strict' \
  'cookie_sent_over_https=yes' \
  'csrf_without_custom_header=rejected'
do
  if ! grep -Fx "$fact" "$evidence" >/dev/null; then
    echo "FAIL: evidence is missing $fact" >&2
    exit 1
  fi
done
if ! grep -E '^authorized_identity=.+$' "$evidence" >/dev/null; then
  echo "FAIL: evidence is missing the authorized identity" >&2
  exit 1
fi
if ! grep -E '^denied_identity=.+$' "$evidence" >/dev/null; then
  echo "FAIL: evidence is missing the denied identity" >&2
  exit 1
fi

echo "PASS: Serve, Funnel-disabled state, loopback publication, Docker NAT peer, X-Forwarded-For trust, HTTPS security headers, identity policy, cookie flags, and CSRF evidence"
