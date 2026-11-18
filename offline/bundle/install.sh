#!/usr/bin/env bash
# Install (or upgrade) the Aurora demo on an air-gapped VM. Needs no network access.
#
#   sudo ./install.sh [--no-firewall] [--no-start]
#
# Re-running it with a newer bundle upgrades in place: /etc/aurora (config,
# secrets, current limits) and the data volumes are kept.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
AURORA_SHARE=${AURORA_SHARE:-/opt/aurora}
AURORA_ETC=${AURORA_ETC:-/etc/aurora}
MIN_PODMAN=4.6

NO_FIREWALL=0 NO_START=0
for arg in "$@"; do
  case $arg in
    --no-firewall) NO_FIREWALL=1 ;;
    --no-start) NO_START=1 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 1 ;;
  esac
done

B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'
info() { printf '%s\n' "${B}==>${N} $*"; }
ok()   { printf '%s\n' "${G}✓${N} $*"; }
warn() { printf '%s\n' "${Y}!${N} $*"; }
die()  { printf '%s\n' "${R}✗ $*${N}" >&2; exit 1; }

version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }

# ----------------------------------------------------------------------------- preflight
info "Preflight checks"
[ "$(id -u)" -eq 0 ] || die "run as root: sudo $0"
VERSION=$(cat "$HERE/VERSION"); BUNDLE_ARCH=$(cat "$HERE/ARCH")
echo "   bundle: Aurora $VERSION ($BUNDLE_ARCH)"

case $(uname -m) in x86_64) HOST_ARCH=amd64 ;; aarch64|arm64) HOST_ARCH=arm64 ;; *) HOST_ARCH=$(uname -m) ;; esac
[ "$HOST_ARCH" = "$BUNDLE_ARCH" ] || die "this bundle is for $BUNDLE_ARCH, but this VM is $HOST_ARCH — rebuild with: offline/build-bundle.sh --arch $HOST_ARCH"

command -v systemctl >/dev/null || die "systemd is required"
command -v podman >/dev/null || die "podman is not installed (RHEL/Rocky/Alma 9: dnf install podman — from your local mirror or the install DVD)"
PODMAN_VERSION=$(podman version --format '{{.Client.Version}}' 2>/dev/null || podman --version | awk '{print $NF}')
version_ge "$PODMAN_VERSION" "$MIN_PODMAN" || die "podman $PODMAN_VERSION is too old; Quadlet health checks need >= $MIN_PODMAN (RHEL 9.3 or newer)"
[ -x /usr/libexec/podman/quadlet ] || [ -x /usr/lib/podman/quadlet ] || warn "Quadlet generator not found in the usual place — continuing anyway"
[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" = cgroup2fs ] || die "cgroups v2 is required for memory/CPU limits (default on RHEL 9)"
command -v curl >/dev/null || die "curl is required"
ok "podman $PODMAN_VERSION, cgroups v2, $HOST_ARCH"

if [ -f "$HERE/SHA256SUMS" ]; then
  (cd "$HERE" && sha256sum --quiet -c SHA256SUMS) || die "checksum mismatch — the bundle is incomplete or corrupted"
  ok "bundle checksums verified"
fi

# ----------------------------------------------------------------------------- images
info "Loading container images (this takes a minute)"
podman load -q -i "$HERE/images/aurora-images.tar" | sed 's/^/   /'
for img in $(cat "$HERE/images/IMAGES"); do
  podman image exists "$img" || die "image $img missing after load"
done
ok "$(wc -l < "$HERE/images/IMAGES" | tr -d ' ') images loaded"

# ----------------------------------------------------------------------------- files
info "Installing files"
mkdir -p "$AURORA_SHARE/quadlet" "$AURORA_ETC/env"
chmod 0700 "$AURORA_ETC/env"
cp "$HERE"/quadlet/* "$AURORA_SHARE/quadlet/"
cp "$HERE/baseline.conf" "$AURORA_SHARE/baseline.conf"
cp "$HERE/aurora.conf" "$AURORA_SHARE/aurora.conf.default"
cp "$HERE/VERSION" "$HERE/ARCH" "$AURORA_SHARE/"
cp "$HERE/README.md" "$AURORA_SHARE/README.md" 2>/dev/null || true
install -m 0755 "$HERE/aurora-ctl" /usr/local/bin/aurora-ctl

if [ ! -f "$AURORA_ETC/aurora.conf" ]; then
  cp "$HERE/aurora.conf" "$AURORA_ETC/aurora.conf"
  ok "created $AURORA_ETC/aurora.conf (edit it for Instana settings)"
else
  ok "kept existing $AURORA_ETC/aurora.conf"
fi
if [ ! -f "$AURORA_ETC/resources.conf" ]; then
  cp "$HERE/baseline.conf" "$AURORA_ETC/resources.conf"
fi
if [ ! -f "$AURORA_ETC/secrets.env" ]; then
  rand() { head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  umask 077
  printf 'DB_PASSWORD=%s\nREDIS_PASSWORD=%s\n' "$(rand)" "$(rand)" > "$AURORA_ETC/secrets.env"
  umask 022
  ok "generated database and Redis passwords in $AURORA_ETC/secrets.env"
fi

# The Instana agent reads container metadata from the Podman socket.
systemctl enable --now podman.socket >/dev/null 2>&1 && ok "podman.socket enabled (for the Instana agent)" || warn "could not enable podman.socket"

# ----------------------------------------------------------------------------- start
if [ $NO_START = 1 ]; then
  ok "installed; start with: aurora-ctl apply"
  exit 0
fi
info "Starting services"
AURORA_NO_FIREWALL=$NO_FIREWALL aurora-ctl apply | sed 's/^/   /'

# shellcheck disable=SC1091
. "$AURORA_SHARE/aurora.conf.default"; . "$AURORA_ETC/aurora.conf"
info "Waiting for the shop to come up"
for _ in $(seq 1 60); do
  if curl -fsS -m 3 "http://127.0.0.1:${AURORA_PORT}/api/status" 2>/dev/null | tr -d ' ' | grep -q '"name":"catalog","status":"up"'; then
    READY=1; break
  fi
  sleep 3
done
[ "${READY:-0}" = 1 ] && ok "all services are up" || warn "not everything is up yet — check: aurora-ctl status"

if [ "${INSTANA_ENABLED}" = true ] && ! systemctl is-active --quiet instana-agent 2>/dev/null; then
  warn "Instana agent service 'instana-agent' is not running on this VM — install it from the offline agent package to see traces"
fi

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
cat <<EOF

${B}Aurora $VERSION is installed.${N}
  Shop:         http://${IP:-<vm-ip>}:${AURORA_PORT}/
  Ops Console:  http://${IP:-<vm-ip>}:${AURORA_PORT}/#ops
  Operate:      aurora-ctl status | inject oom | remediate | logs catalog -f
  Config:       $AURORA_ETC/aurora.conf  (then: aurora-ctl apply)
EOF
