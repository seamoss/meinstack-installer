#!/bin/bash
# Runs as root. Joins the owner's Tailscale network with a single-use key, then prints who we are.
# Expects PREFIX (Parameter Store path), REGION and HOSTNAME_WANTED.
set -euo pipefail
state() { tailscale status --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])'; }
if [ "$(state)" != Running ]; then
  k=$(mktemp); trap 'rm -f "$k"' EXIT
  python3 -I /usr/local/lib/meinstack/take_secret.py "$REGION" "$PREFIX/tailscale" > "$k"
  timeout 90 tailscale up --auth-key="file:$k" --hostname="$HOSTNAME_WANTED"
fi
tailscale status --json | python3 -I -c '
import json, sys
s = json.load(sys.stdin)
print("RESULT " + json.dumps({"node": s["Self"]["ID"], "host": s["Self"]["DNSName"].rstrip(".")}))'
