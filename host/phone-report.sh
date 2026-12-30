#!/bin/bash
# Runs as root when the phone page is made. REGION, REPORT and PROGRAM come from src/phone.js.
set -euo pipefail
L=/usr/local/lib/meinstack
base64 -d <<<"$PROGRAM" > "$L/.phone_report.new"
mv -f "$L/.phone_report.new" "$L/phone_report.py"
cat > /etc/systemd/system/phone-report.service <<U
[Unit]
Description=Tell the phone page what this machine is doing
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -B $L/phone_report.py $REGION $REPORT
TimeoutStartSec=50
U
cat > /etc/systemd/system/phone-report.timer <<'U'
[Unit]
Description=Tell the phone page every minute
[Timer]
OnActiveSec=20
OnUnitInactiveSec=60
AccuracySec=1s
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
# A new permission can take a few seconds to count.
for try in 1 2 3 4 5 6; do
  if systemctl start phone-report.service; then break; fi
  [ "$try" = 6 ] && { journalctl -u phone-report.service -n 5 --no-pager -o cat >&2; exit 1; }
  sleep 8
done
systemctl enable phone-report.timer
systemctl restart phone-report.timer
