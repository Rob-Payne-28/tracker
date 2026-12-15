#!/usr/bin/env bash
# mmdebstrap customize hook: installs Node.js, Tracker and its service into the root filesystem.
# Called by build.sh as:  customize.sh <rootfs>   with STAGE, DISTRO set in the environment.
set -euo pipefail
ROOT="$1"
: "${STAGE:?}" "${DISTRO:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

# Node.js runtime (official build, checksum verified by build.sh). Only the binary is needed.
install -D -m 0755 "$STAGE/node/bin/node" "$ROOT/usr/local/bin/node"
install -D -m 0644 "$STAGE/node/LICENSE" "$ROOT/usr/local/share/doc/nodejs/LICENSE"

# Application
mkdir -p "$ROOT/opt"
cp -a "$STAGE/app" "$ROOT/opt/tracker"
chown -R 0:0 "$ROOT/opt/tracker"

# Configuration, service and network files
cp -a "$HERE/overlay/." "$ROOT/"
if [ "$DISTRO" = "debian" ]; then
  rm -f "$ROOT/etc/systemd/network/eth0.network"   # Debian/Proxmox use ifupdown
else
  rm -f "$ROOT/etc/network/interfaces"             # Ubuntu uses systemd-networkd
fi

chroot "$ROOT" /bin/sh -eu <<'EOF'
useradd --system --user-group --home-dir /var/lib/tracker --no-create-home --shell /usr/sbin/nologin tracker
install -d -o tracker -g tracker -m 0750 /var/lib/tracker
chown root:tracker /etc/tracker/tracker.env
chmod 0640 /etc/tracker/tracker.env
systemctl enable tracker.service
if [ -e /lib/systemd/system/systemd-networkd.service ] && [ -e /etc/systemd/network/eth0.network ]; then
  systemctl enable systemd-networkd.service
  if [ -e /lib/systemd/system/systemd-resolved.service ]; then
    systemctl enable systemd-resolved.service
    ln -sf /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
  fi
fi
# Units that make no sense inside a container
systemctl mask systemd-udevd.service systemd-udevd-control.socket systemd-udevd-kernel.socket 2>/dev/null || true
echo tracker > /etc/hostname
# Each container must generate its own machine id on first boot.
: > /etc/machine-id
rm -f /var/lib/dbus/machine-id
EOF

cat > "$ROOT/etc/motd" <<'EOF'

  Tracker is installed as the "tracker" systemd service.
    Configure:  nano /etc/tracker/tracker.env   (set BASE_URL), then: systemctl restart tracker
    Status:     systemctl status tracker   ·   logs: journalctl -u tracker -f
    Data:       /var/lib/tracker (database + uploads) — back up with:
                sqlite3 /var/lib/tracker/tracker.db ".backup '/root/tracker-backup.db'"

EOF

# Trim
rm -rf "$ROOT/var/lib/apt/lists/"* "$ROOT/var/cache/apt/"*.bin "$ROOT/usr/share/doc/"*/changelog* 2>/dev/null || true
