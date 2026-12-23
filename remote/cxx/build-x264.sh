#!/bin/sh
# Build the static x264 library used by remote-agent. x264 is intentionally not vendored in
# this repo; this helper fetches the upstream mirror once and builds it with the same cross
# toolchains used by build.sh.
#
#   ./build-x264.sh linux|windows
#
# Overrides:
#   X264_SRC        source directory (default: remote/cxx/build/x264-src)
#   X264_GIT        git URL (default: https://github.com/mirror/x264.git)
#   SATELLITE_THIRD / satellite toolchain root
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd -- "$ROOT/../.." && pwd)
SAT=${SATELLITE_THIRD:-$REPO/satellite/third_party}
SRC=${X264_SRC:-$ROOT/build/x264-src}
GIT=${X264_GIT:-https://github.com/mirror/x264.git}
TARGET=${1:-linux}
JOBS=$(nproc 2>/dev/null || echo 4)

log() { printf '\033[36m[x264]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[x264]\033[0m %s\n' "$*" >&2; exit 1; }

case "$TARGET" in
  linux|linux-amd64)
    OUT=${X264_LINUX:-$ROOT/build/x264-linux-src}
    PREFIX=$SAT/x86_64-linux-musl/bin/x86_64-linux-musl-
    HOST=x86_64-linux-musl
    ;;
  windows|windows-amd64)
    OUT=${X264_WIN:-$ROOT/build/x264-win-src}
    PREFIX=$SAT/llvm-mingw/bin/x86_64-w64-mingw32-
    HOST=x86_64-w64-mingw32
    ;;
  *) die "usage: $0 [linux|windows]" ;;
esac

[ -x "${PREFIX}gcc" ] || die "missing cross gcc: ${PREFIX}gcc"
if [ ! -d "$SRC" ]; then
  command -v git >/dev/null 2>&1 || die "git is required to fetch x264"
  log "fetching $GIT into $SRC"
  mkdir -p "$(dirname "$SRC")"
  git clone --depth 1 "$GIT" "$SRC"
fi
[ -f "$SRC/configure" ] || die "not an x264 source tree: $SRC"

log "building static x264 for $TARGET"
(
  cd "$SRC"
  # A single source tree is reused for both cross targets; start from a clean configure.
  make distclean >/dev/null 2>&1 || true
  CC="${PREFIX}gcc" CXX="${PREFIX}g++" AR="${PREFIX}ar" RANLIB="${PREFIX}ranlib" \
    ./configure --host="$HOST" --cross-prefix="$PREFIX" \
      --disable-cli --enable-static --disable-shared --disable-opencl \
      --disable-asm --prefix="$OUT"
  make -j"$JOBS"
  mkdir -p "$OUT"
  cp libx264.a x264.h x264_config.h "$OUT"/
)
[ -f "$OUT/libx264.a" ] || die "x264 build did not produce $OUT/libx264.a"
log "x264 ready: $OUT/libx264.a"
