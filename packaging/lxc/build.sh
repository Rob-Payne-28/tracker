#!/usr/bin/env bash
# Build Tracker LXC images:
#   dist/lxc/tracker-<version>-<distro>-<suite>-<arch>.tar.zst         Proxmox VE container template
#   dist/lxc/tracker-<version>-<distro>-<suite>-<arch>.incus.tar.xz    Incus / LXD unified image
#
# Usage (as root, on a Debian/Ubuntu host with mmdebstrap, zstd, xz-utils, curl):
#   sudo packaging/lxc/build.sh                       # Ubuntu 24.04 (noble), amd64
#   sudo packaging/lxc/build.sh --distro debian       # Debian 12 (bookworm)
#   sudo packaging/lxc/build.sh --arch arm64 --skip-build
#
# Options:
#   --distro ubuntu|debian   base distribution (default: ubuntu)
#   --suite NAME             release codename (default: noble / bookworm)
#   --mirror URL             package mirror (default: the distribution's main archive)
#   --arch amd64|arm64       target architecture (default: amd64; arm64 needs qemu-user-static/binfmt)
#   --node-major N           Node.js major version (default: 22)
#   --out DIR                output directory (default: dist/lxc)
#   --skip-build             reuse an existing `npm run build` output
#   --test                   run packaging/lxc/smoke-test.sh on the root filesystem before packaging
set -euo pipefail

DISTRO=ubuntu SUITE="" MIRROR="" ARCH=amd64 NODE_MAJOR=22 OUT="" SKIP_BUILD=0 TEST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --distro) DISTRO="$2"; shift 2 ;;
    --suite) SUITE="$2"; shift 2 ;;
    --mirror) MIRROR="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --node-major) NODE_MAJOR="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --test) TEST=1; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "Run as root (mmdebstrap needs it to set file ownership)." >&2; exit 1; }
for tool in mmdebstrap zstd xz curl sha256sum tar npm node; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$REPO/packaging/lxc"
OUT="$(mkdir -p "${OUT:-$REPO/dist/lxc}" && cd "${OUT:-$REPO/dist/lxc}" && pwd)"
VERSION="$(node -p "require('$REPO/package.json').version")"

case "$DISTRO" in
  ubuntu)
    SUITE="${SUITE:-noble}"
    MIRROR="${MIRROR:-http://archive.ubuntu.com/ubuntu}"
    SECURITY="http://security.ubuntu.com/ubuntu"
    [ "$ARCH" = amd64 ] || { MIRROR="${MIRROR/archive.ubuntu.com\/ubuntu/ports.ubuntu.com/ubuntu-ports}"; SECURITY="$MIRROR"; }
    SOURCES=("deb $MIRROR $SUITE main universe" "deb $MIRROR $SUITE-updates main universe" "deb $SECURITY $SUITE-security main universe")
    PACKAGES="systemd,systemd-sysv,systemd-resolved,dbus,libstdc++6,ca-certificates,iproute2,iputils-ping,netbase,tzdata,sqlite3,curl,less,nano"
    ;;
  debian)
    SUITE="${SUITE:-bookworm}"
    MIRROR="${MIRROR:-http://deb.debian.org/debian}"
    SOURCES=("deb $MIRROR $SUITE main" "deb $MIRROR $SUITE-updates main" "deb http://security.debian.org/debian-security $SUITE-security main")
    PACKAGES="systemd,systemd-sysv,dbus,libstdc++6,ifupdown,isc-dhcp-client,ca-certificates,iproute2,iputils-ping,netbase,tzdata,sqlite3,curl,less,nano"
    ;;
  *) echo "--distro must be ubuntu or debian" >&2; exit 2 ;;
esac
case "$ARCH" in amd64) NODE_ARCH=x64 INCUS_ARCH=x86_64 ;; arm64) NODE_ARCH=arm64 INCUS_ARCH=aarch64 ;; *) echo "--arch must be amd64 or arm64" >&2; exit 2 ;; esac

NAME="tracker-$VERSION-$DISTRO-$SUITE-$ARCH"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export STAGE="$WORK/stage" DISTRO
mkdir -p "$STAGE"

echo "==> Building Tracker $VERSION"
if [ "$SKIP_BUILD" -eq 0 ]; then (cd "$REPO" && npm ci --no-audit --no-fund && npm run build); fi
[ -f "$REPO/server/dist/index.js" ] && [ -f "$REPO/web/dist/index.html" ] || { echo "Build output missing; run npm run build" >&2; exit 1; }

echo "==> Staging application"
APP="$STAGE/app"
mkdir -p "$APP/server" "$APP/web"
cp "$REPO/package.json" "$REPO/package-lock.json" "$APP/"
cp "$REPO/server/package.json" "$APP/server/"
cp "$REPO/web/package.json" "$APP/web/"
cp -a "$REPO/server/dist" "$APP/server/dist"
cp -a "$REPO/web/dist" "$APP/web/dist"
[ -d "$REPO/learning" ] && cp -a "$REPO/learning" "$APP/learning"
(cd "$APP" && npm ci --omit=dev --workspace server --ignore-scripts --no-audit --no-fund >/dev/null)
find "$APP" -name '*.map' -delete

echo "==> Fetching Node.js $NODE_MAJOR (linux-$NODE_ARCH)"
NODE_BASE="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
curl -fsSL "$NODE_BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
NODE_TAR="$(grep -oE "node-v[0-9.]+-linux-$NODE_ARCH\.tar\.xz" "$WORK/SHASUMS256.txt" | head -1)"
[ -n "$NODE_TAR" ] || { echo "Could not find a linux-$NODE_ARCH build in $NODE_BASE" >&2; exit 1; }
curl -fsSL "$NODE_BASE/$NODE_TAR" -o "$WORK/$NODE_TAR"
(cd "$WORK" && grep " $NODE_TAR\$" SHASUMS256.txt | sha256sum -c -)
mkdir -p "$STAGE/node"
tar -xJf "$WORK/$NODE_TAR" -C "$STAGE/node" --strip-components=1
echo "    $(basename "$NODE_TAR" .tar.xz)"

echo "==> Building $DISTRO $SUITE root filesystem ($ARCH)"
mmdebstrap \
  --variant=minbase \
  --mode="${MMDEBSTRAP_MODE:-root}" \
  --architectures="$ARCH" \
  --include="$PACKAGES" \
  --aptopt='Acquire::Languages "none"' \
  --dpkgopt='path-exclude=/usr/share/man/*' \
  --dpkgopt='path-exclude=/usr/share/locale/*' \
  --dpkgopt='path-include=/usr/share/locale/locale.alias' \
  --customize-hook="\"$HERE/customize.sh\" \"\$1\"" \
  "$SUITE" "$WORK/rootfs" "${SOURCES[@]}"

if [ "$TEST" -eq 1 ]; then
  echo "==> Smoke-testing the root filesystem"
  "$HERE/smoke-test.sh" "$WORK/rootfs"
fi

echo "==> Writing Proxmox template"
tar --numeric-owner --xattrs --xattrs-include='*' -C "$WORK/rootfs" -cf - . | zstd -q -19 -T0 -o "$OUT/$NAME.tar.zst" -f

echo "==> Writing Incus/LXD image"
mkdir -p "$WORK/incus/templates"
cp "$HERE/templates/"*.tpl "$WORK/incus/templates/"
cat > "$WORK/incus/metadata.yaml" <<EOF
architecture: $INCUS_ARCH
creation_date: $(date +%s)
properties:
  description: Tracker $VERSION ($DISTRO $SUITE $ARCH)
  os: $DISTRO
  release: $SUITE
  architecture: $ARCH
  variant: tracker
templates:
  /etc/hostname:
    when: [create, copy]
    template: hostname.tpl
  /etc/hosts:
    when: [create, copy]
    template: hosts.tpl
EOF
# Unified image: metadata.yaml + templates/ + rootfs/ (the rootfs directory is added under that name).
tar --numeric-owner --xattrs --xattrs-include='*' -cf - -C "$WORK/incus" metadata.yaml templates \
    --transform 's,^\./,rootfs/,;s,^\.$,rootfs,' -C "$WORK/rootfs" . | xz -T0 -6 > "$OUT/$NAME.incus.tar.xz"

(cd "$OUT" && sha256sum "$NAME.tar.zst" "$NAME.incus.tar.xz" > "$NAME.sha256")
echo "==> Done"
ls -lh "$OUT/$NAME".*
