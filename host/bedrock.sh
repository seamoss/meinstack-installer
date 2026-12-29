#!/bin/bash
# Runs as root. Gives OpenCode the models in Amazon Bedrock, with keys that last an hour and can do nothing else.
# Expects REGION and BEDROCK_ROLE. Prints "Bedrock: ..." for the setup page. Safe to run again.
set -euo pipefail
L=/usr/local/lib/meinstack
as_agent() {
  (cd /home/agent && runuser -u agent -- env -i HOME=/home/agent USER=agent LOGNAME=agent LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin "$@")
}
cat > /etc/systemd/system/agent-bedrock.service <<U
[Unit]
Description=Refresh the agents' Bedrock-only keys
Wants=network-online.target
After=network-online.target imds-guard.service
[Service]
Type=oneshot
RuntimeDirectory=agent-bedrock
RuntimeDirectoryPreserve=yes
ExecStart=/usr/bin/python3 -I $L/role_creds.py $BEDROCK_ROLE $REGION /run/agent-bedrock
U
cat > /etc/systemd/system/agent-bedrock.timer <<'U'
[Unit]
Description=Refresh the agents' Bedrock-only keys
[Timer]
OnActiveSec=1
OnUnitInactiveSec=20min
AccuracySec=10s
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
for _ in 1 2 3 4 5 6; do systemctl start agent-bedrock.service 2>/dev/null && break; sleep 5; done  # a new role takes a moment to work
systemctl start agent-bedrock.service
systemctl enable --now agent-bedrock.timer

as_agent python3 -I "$L/opencode_config.py" "$REGION"
# The real test: does a model answer, the way agents will ask?
case "$REGION" in us-*) near=us ;; *) near=global ;; esac
for m in $near.amazon.ergo-1.0 global.amazon.ergo-1.0 global.moonshotai.kimi-k3.1; do
  said=$(as_agent timeout 60 opencode run --standalone --model "amazon-bedrock/$m" "Reply with just: ready" 2>/dev/null </dev/null || true)
  if grep -qi ready <<<"$said"; then
    as_agent python3 -I "$L/opencode_config.py" "$REGION" "$m"
    echo "Bedrock: $m answered"; exit 0
  fi
done
echo "Bedrock: connected, but no model answered yet. Check Bedrock in the AWS console for this region"
