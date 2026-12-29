# shellcheck shell=bash disable=SC2336
# First boot only: disks, the agent user, the metadata firewall and Tailscale's package.
# No secrets here, and nothing that needs a sign-in. T3, Docker and the provider CLIs come later.
set -euxo pipefail

# DATA_VOLUME_ID is set by the line src/template.js puts above this one.
DEV="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${DATA_VOLUME_ID//-/}"

# The data volume attaches after boot starts.
for _ in $(seq 1 60); do [ -e "$DEV" ] && break; sleep 5; done
[ -e "$DEV" ] || { echo "data volume $DATA_VOLUME_ID never appeared" >&2; exit 1; }
udevadm settle

# Format only a disk that is provably blank. blkid exits 2 for "nothing found"; any other
# failure must not be mistaken for an empty disk.
rc=0; blkid -p "$DEV" || rc=$?
case "$rc" in
  0) ;;
  2) mkfs.ext4 -L agent-data "$DEV" ;;
  *) echo "cannot tell whether $DEV is blank (blkid $rc); not touching it" >&2; exit 1 ;;
esac

mkdir -p /data
echo "LABEL=agent-data /data ext4 defaults,noatime,nofail,x-systemd.device-timeout=60s 0 2" >> /etc/fstab
systemctl daemon-reload
mount /data
mkdir -p /data/home/agent /data/tailscale
chmod 700 /data/tailscale

mkdir -p /home/agent /var/lib/tailscale
cat >> /etc/fstab <<'FSTAB'
/data/home/agent /home/agent none bind,nofail,x-systemd.requires-mounts-for=/data 0 0
/data/tailscale /var/lib/tailscale none bind,nofail,x-systemd.requires-mounts-for=/data 0 0
FSTAB
systemctl daemon-reload
mount /home/agent
mount /var/lib/tailscale

# Never start services against an empty directory if the data volume is missing.
for unit in tailscaled.service user@2000.service; do
  mkdir -p "/etc/systemd/system/$unit.d"
  printf '[Unit]\nRequiresMountsFor=/data /home/agent /var/lib/tailscale\n' > "/etc/systemd/system/$unit.d/data-volume.conf"
done

# Fixed uid, so files on the data volume still belong to `agent` after a rebuild. No sudo.
groupadd --gid 2000 agent
useradd --uid 2000 --gid 2000 --home-dir /home/agent --no-create-home --shell /bin/bash agent
if [ ! -e /home/agent/.profile ]; then cp -rT /etc/skel /home/agent; fi
chown agent:agent /home/agent
find /home/agent -maxdepth 1 -name '.*' -type f -exec chown agent:agent {} +
chmod 700 /home/agent

# Only root may reach the instance metadata service: rootless containers use the host's
# network as a non-root uid, so the hop limit alone would not stop them.
cat > /etc/nftables-imds.conf <<'NFT'
table inet imds_guard
delete table inet imds_guard
table inet imds_guard {
  chain output {
    type filter hook output priority 0; policy accept;
    ip daddr 169.254.169.254 meta skuid != 0 reject
  }
}
NFT
cat > /etc/systemd/system/imds-guard.service <<'UNIT'
[Unit]
Description=Block non-root access to instance metadata
DefaultDependencies=no
After=local-fs.target nftables.service
Before=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/nftables-imds.conf

[Install]
WantedBy=multi-user.target
UNIT

export DEBIAN_FRONTEND=noninteractive
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list
apt-get update
apt-get install -y nftables git tmux uidmap dbus-user-session tailscale python3-boto3

systemctl daemon-reload
systemctl enable --now imds-guard.service
systemctl enable --now tailscaled
loginctl enable-linger agent

touch /var/lib/agent-bootstrap-done
