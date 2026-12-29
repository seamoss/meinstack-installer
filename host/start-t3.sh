#!/bin/bash
# Runs as root. Gives the agents their keys, starts T3 for this machine only, and publishes it inside the tailnet.
# Expects PREFIX and REGION. HAS_KEYS=1 when the owner chose any agents or gave any keys.
set -euo pipefail
as_agent() {
  (cd /home/agent && runuser -u agent -- env -i HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash LANG=C.UTF-8 \
    XDG_RUNTIME_DIR=/run/user/2000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus \
    PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin "$@")
}
as_agent mkdir -p /home/agent/.t3
as_agent systemctl --user stop t3code.service 2>/dev/null || true  # T3 rewrites its settings while it runs
if [ "${HAS_KEYS:-}" = 1 ]; then
  s=$(mktemp); trap 'rm -f "$s"' EXIT
  if python3 -I /usr/local/lib/meinstack/take_secret.py "$REGION" "$PREFIX/agents" > "$s" 2>/dev/null; then
    chown agent "$s"
    as_agent python3 -I /usr/local/lib/meinstack/agent_keys.py "$s"
  elif [ ! -e /home/agent/.t3/service.env ]; then
    echo "The agents' settings could not be read. Run the setup again." >&2; exit 1
  fi
fi
[ -e /home/agent/.t3/service.env ] || as_agent python3 -I /usr/local/lib/meinstack/agent_keys.py /dev/null
as_agent t3 service install </dev/null
as_agent systemctl --user restart t3code.service

# Published by root, so agents cannot change what is exposed.
timeout 60 tailscale serve --bg --https=443 http://127.0.0.1:3773 >/dev/null ||
  { echo "Tailscale would not publish T3. Check that HTTPS certificates are on in Tailscale's DNS settings." >&2; exit 1; }
host=$(tailscale status --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
for _ in $(seq 40); do  # the first request makes the certificate, which can take a while
  curl -fsS -m 20 -o /dev/null "https://$host/.well-known/t3/environment" 2>/dev/null && { echo "T3 answers at https://$host"; exit 0; }
  sleep 3
done
echo "T3 did not answer at https://$host" >&2
curl -sS -m 20 -o /dev/null "https://$host/.well-known/t3/environment" >&2 || true
exit 1
