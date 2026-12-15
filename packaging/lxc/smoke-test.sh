#!/usr/bin/env bash
# Smoke-test a built image without booting a container — either a Proxmox template (rootfs .tar.zst)
# or an unpacked root filesystem directory (build.sh --test uses the directory):
# checks the image layout and service unit, then runs Tracker inside the image's root filesystem
# (chroot, as the "tracker" user, with the image's own Node.js and config) and probes it over HTTP.
#
#   sudo packaging/lxc/smoke-test.sh dist/lxc/tracker-1.0.0-ubuntu-noble-amd64.tar.zst
#   sudo packaging/lxc/smoke-test.sh /path/to/rootfs
set -euo pipefail
IMAGE="${1:?usage: smoke-test.sh <image.tar.zst | rootfs-dir>}"
[ "$(id -u)" -eq 0 ] || { echo "Run as root (chroot)." >&2; exit 1; }
if [ -d "$IMAGE" ]; then ROOT="$(cd "$IMAGE" && pwd)"; OWN_ROOT=0; else ROOT="$(mktemp -d)"; OWN_ROOT=1; fi
PORT="${SMOKE_PORT:-39123}"
cleanup() {
  [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true
  for m in proc dev; do mountpoint -q "$ROOT/$m" && umount -l "$ROOT/$m"; done
  rm -f "$ROOT/tmp/tracker.log"
  rm -rf "$ROOT/var/lib/tracker/"* 2>/dev/null || true   # don't ship test data
  if [ "$OWN_ROOT" -eq 1 ]; then rm -rf "$ROOT"; fi
  return 0
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

if [ "$OWN_ROOT" -eq 1 ]; then tar --zstd -xpf "$IMAGE" -C "$ROOT" --numeric-owner; fi

# ---- Layout
NODE_VERSION="$(chroot "$ROOT" /usr/local/bin/node --version 2>&1)" || fail "node does not run in the image: $NODE_VERSION"
ok "node runs in the image: $NODE_VERSION"
[ -f "$ROOT/opt/tracker/server/dist/index.js" ] && ok "server installed" || fail "server missing"
[ -f "$ROOT/opt/tracker/web/dist/index.html" ] && ok "web app installed" || fail "web app missing"
[ -f "$ROOT/opt/tracker/learning/catalog.json" ] && ok "learning content installed" || fail "learning content missing"
[ -f "$ROOT/opt/tracker/learning/LICENSE" ] && ok "learning content license included" || fail "learning LICENSE missing"
chroot "$ROOT" id tracker >/dev/null && ok "tracker user exists" || fail "tracker user missing"
# Resolve owners with the image's own user database (chroot), not the host's.
perm() { chroot "$ROOT" stat -c '%U:%G %a' "$1"; }
[ "$(perm /var/lib/tracker)" = "tracker:tracker 750" ] && ok "data directory owned by tracker" || fail "data dir ownership: $(perm /var/lib/tracker)"
[ "$(perm /etc/tracker/tracker.env)" = "root:tracker 640" ] && ok "config readable by tracker only" || fail "config permissions: $(perm /etc/tracker/tracker.env)"
[ -L "$ROOT/etc/systemd/system/multi-user.target.wants/tracker.service" ] && ok "tracker.service enabled" || fail "service not enabled"
[ ! -s "$ROOT/etc/machine-id" ] && ok "machine-id cleared (unique per container)" || fail "machine-id baked into image"
if [ -e "$ROOT/etc/network/interfaces" ]; then ok "ifupdown network config present"; else
  [ -L "$ROOT/etc/systemd/system/multi-user.target.wants/systemd-networkd.service" ] && ok "systemd-networkd enabled" || fail "no network configuration"
fi
chroot "$ROOT" systemd-analyze verify /etc/systemd/system/tracker.service 2>&1 | grep -v -E 'Failed to (open|connect)|bus|kernel' | grep . && fail "unit file has problems" || ok "tracker.service passes systemd-analyze verify"

# ---- Run it
mount -t proc proc "$ROOT/proc"
mount --bind /dev "$ROOT/dev"
chroot --userspec=tracker:tracker "$ROOT" /usr/bin/env -i HOME=/var/lib/tracker \
  sh -c "set -a; . /etc/tracker/tracker.env; PORT=$PORT; BASE_URL=http://localhost:$PORT; cd /opt/tracker && exec /usr/local/bin/node --disable-warning=ExperimentalWarning server/dist/index.js" \
  > "$ROOT/tmp/tracker.log" 2>&1 &
PID=$!
for _ in $(seq 1 60); do curl -fsS "http://localhost:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fsS "http://localhost:$PORT/healthz" >/dev/null || { cat "$ROOT/tmp/tracker.log"; fail "server did not start"; }
ok "server starts as the tracker user"
curl -fsS "http://localhost:$PORT/" | grep -q '<div id="root">' && ok "web app served" || fail "web app not served"
curl -fsS "http://localhost:$PORT/api/v1/instance" | grep -q '"needs_setup":true' && ok "API responds (fresh instance)" || fail "API"
COOKIE="$(curl -fsS -c - -o /dev/null -H 'content-type: application/json' -d '{"name":"Smoke","email":"smoke@example.com","password":"password123"}' "http://localhost:$PORT/api/v1/auth/signup" | awk '/tracker_session/ {print $7}')"
[ -n "$COOKIE" ] && ok "first account created" || fail "signup"
N="$(curl -fsS -b "tracker_session=$COOKIE" "http://localhost:$PORT/api/v1/learn" | sed -E 's/.*"workshops":([0-9]+).*/\1/')"
[ "${N:-0}" -gt 0 ] && ok "learning catalog loaded ($N workshops)" || fail "learning catalog"
[ -f "$ROOT/var/lib/tracker/tracker.db" ] && ok "database created in /var/lib/tracker" || fail "database location"
echo "All smoke tests passed for $(basename "$IMAGE")"
