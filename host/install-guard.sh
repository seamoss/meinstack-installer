#!/bin/bash
# Runs as root, after the files are in /usr/local/lib/meinstack. Turns on the idle guard and the updater.
set -euo pipefail
L=/usr/local/lib/meinstack
install -m 755 "$L/ws-lease" /usr/local/bin/ws-lease
# Each agent reads its own notes file. One that already exists is left alone.
for f in .claude/CLAUDE.md .codex/AGENTS.md .config/opencode/AGENTS.md .vibe/AGENTS.md; do
  runuser -u agent -- sh -c 'mkdir -p "$(dirname "$1")"; [ -e "$1" ] || ln -s "$2" "$1"' _ "/home/agent/$f" "$L/agent-notes.md"
done
# How long to wait is the IdleStop tag on the machine. Without that tag it would never stop by itself.
echo '{"mode": "log-only", "docker": true, "t3": true}' > /etc/agent-guard.json
cat > /etc/tmpfiles.d/agent-guard.conf <<'T'
d /run/agent-guard 0755 root root -
d /run/agent-leases 0755 agent agent -
T
systemd-tmpfiles --create /etc/tmpfiles.d/agent-guard.conf
cat > /etc/systemd/system/agent-guard.service <<U
[Unit]
Description=Idle guard check
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -B $L/agent_guard.py
TimeoutStartSec=120
U
cat > /etc/systemd/system/agent-guard.timer <<'U'
[Unit]
Description=Run the idle guard every minute
[Timer]
OnActiveSec=5
OnUnitInactiveSec=60
AccuracySec=1s
[Install]
WantedBy=timers.target
U
cat > /etc/systemd/system/workstation-update.service <<U
[Unit]
Description=Keep the agents, T3, Tailscale and Docker current
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -B $L/workstation_update.py
TimeoutStartSec=45min
U
cat > /etc/systemd/system/workstation-update.timer <<'U'
[Unit]
Description=See whether updates are due
[Timer]
OnActiveSec=2min
OnUnitInactiveSec=2min
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl enable agent-guard.timer workstation-update.timer
systemctl restart agent-guard.timer workstation-update.timer # not just start: an update may have changed them
systemctl start agent-guard.service
# A check that breaks keeps the machine on, and costs money, so say so now.
python3 -I - <<'P'
import json, sys
s = json.load(open("/run/agent-guard/status.json"))
bad = {k: v[1] for k, v in s["holding"].items() if v[0] == "unknown"}
print("idle guard: %s, stops after %d idle minutes" % (s["mode"], s["idle_limit_seconds"] // 60))
if bad:
    sys.exit("The idle guard cannot read: %s" % bad)
P
