#!/usr/bin/env bash
# Build the offline bundle for an air-gapped VM. Run on a machine WITH internet access.
#
#   offline/build-bundle.sh [--arch amd64|arm64] [--version X] [--tool podman|docker] [--output DIR]
#
# Produces DIR/aurora-offline-<version>-<arch>.tar.gz (+ .sha256) containing all
# container images (4 app services + PostgreSQL + Redis), the Quadlet units,
# install.sh and aurora-ctl. Copy it to the VM, extract it and run install.sh.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ARCH=amd64
TOOL=""
OUTPUT="$ROOT/dist"
VERSION=""

while [ $# -gt 0 ]; do
  case $1 in
    --arch) ARCH=$2; shift 2 ;;
    --version) VERSION=$2; shift 2 ;;
    --tool) TOOL=$2; shift 2 ;;
    --output) OUTPUT=$2; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

info() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

case $ARCH in amd64|arm64) ;; *) die "--arch must be amd64 or arm64" ;; esac
if [ -z "$TOOL" ]; then
  if command -v podman >/dev/null 2>&1; then TOOL=podman
  elif command -v docker >/dev/null 2>&1; then TOOL=docker
  else die "podman or docker is required to build the bundle"; fi
fi
command -v "$TOOL" >/dev/null 2>&1 || die "$TOOL not found"

if [ -z "$VERSION" ]; then
  APP_VERSION=$(awk -F'"' '/^aurora_version:/ { print $2 }' "$ROOT/ansible/vars/aurora.yml")
  SHA=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo local)
  DIRTY=$(git -C "$ROOT" status --porcelain 2>/dev/null | grep -q . && echo "-dirty" || true)
  VERSION="${APP_VERSION:-1.0.0}-${SHA}${DIRTY}"
fi

NAME="aurora-offline-${VERSION}-${ARCH}"
STAGE="$OUTPUT/$NAME"
PLATFORM="linux/$ARCH"
APP_SERVICES="frontend catalog orders loadgen"
POSTGRES_SRC=quay.io/sclorg/postgresql-15-c9s:latest
REDIS_SRC=quay.io/sclorg/redis-7-c9s:latest

info "Building $NAME with $TOOL for $PLATFORM"
[ -e "$STAGE" ] && die "$STAGE already exists — remove it or pass --version"
mkdir -p "$STAGE/images"

# ----------------------------------------------------------------------------- images
IMAGES=""
for svc in $APP_SERVICES; do
  img="localhost/aurora-$svc:$VERSION"
  info "build $img"
  "$TOOL" build --pull --platform "$PLATFORM" -t "$img" "$ROOT/services/$svc"
  IMAGES="$IMAGES $img"
done

pull_and_tag() { # source target
  info "pull $1 -> $2"
  "$TOOL" pull --platform "$PLATFORM" "$1"
  "$TOOL" tag "$1" "$2"
  IMAGES="$IMAGES $2"
}
pull_and_tag "$POSTGRES_SRC" "localhost/aurora-postgres:$VERSION"
pull_and_tag "$REDIS_SRC" "localhost/aurora-redis:$VERSION"

info "verify image architectures"
for img in $IMAGES; do
  a=$("$TOOL" image inspect --format '{{.Architecture}}' "$img")
  [ "$a" = "$ARCH" ] || die "$img is $a, expected $ARCH (is multi-arch emulation set up? e.g. qemu-user-static)"
done

info "export images (this is the big part)"
if [ "$TOOL" = podman ]; then
  podman save --multi-image-archive -o "$STAGE/images/aurora-images.tar" $IMAGES
else
  docker save -o "$STAGE/images/aurora-images.tar" $IMAGES
fi
printf '%s\n' $IMAGES > "$STAGE/images/IMAGES"

# ----------------------------------------------------------------------------- files
cp -R "$ROOT/offline/bundle/." "$STAGE/"
cp "$ROOT/offline/README.md" "$STAGE/README.md"
chmod 0755 "$STAGE/install.sh" "$STAGE/aurora-ctl"
echo "$VERSION" > "$STAGE/VERSION"
echo "$ARCH" > "$STAGE/ARCH"

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
(cd "$STAGE" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | sort | while read -r f; do sha "$f"; done > SHA256SUMS)

info "pack"
# COPYFILE_DISABLE: keep macOS resource forks (._*) out of the archive.
COPYFILE_DISABLE=1 tar -C "$OUTPUT" -czf "$OUTPUT/$NAME.tar.gz" "$NAME"
(cd "$OUTPUT" && sha "$NAME.tar.gz" > "$NAME.tar.gz.sha256")
rm -rf "$STAGE"

SIZE=$(du -h "$OUTPUT/$NAME.tar.gz" | awk '{print $1}')
cat <<EOF

Bundle ready ($SIZE):
  $OUTPUT/$NAME.tar.gz
  $OUTPUT/$NAME.tar.gz.sha256

On the VM:
  sha256sum -c $NAME.tar.gz.sha256
  tar xzf $NAME.tar.gz && sudo ./$NAME/install.sh
EOF
