#!/bin/bash
# Runs as root. Says who this machine is on the owner's Tailscale network. With WITH_KEY=1 it first joins
# with a single-use key; otherwise ask.py has joined already.
# Expects PREFIX (Parameter Store path), REGION and HOSTNAME_WANTED.
set -euo pipefail
state() { tailscale status --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])'; }
if [ "${WITH_KEY:-}" = 1 ] && [ "$(state)" != Running ]; then
  k=$(mktemp); trap 'rm -f "$k"' EXIT
  python3 -I /usr/local/lib/meinstack/take_secret.py "$REGION" "$PREFIX/tailscale" > "$k"
  timeout 90 tailscale up --auth-key="file:$k" --hostname="$HOSTNAME_WANTED"
fi
tailscale status --json | python3 -I -c '
import json, sys
s = json.load(sys.stdin)
print("RESULT " + json.dumps({"node": s["Self"]["ID"], "host": s["Self"]["DNSName"].rstrip("."), "expires": s["Self"].get("KeyExpiry")}))'
