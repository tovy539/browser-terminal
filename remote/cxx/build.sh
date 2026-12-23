#!/bin/sh
# Build the host lrd_proxy and remote-agent the same way browser-terminal/satellite
# builds its binaries:
#   Linux  x86_64  -> musl g++ from satellite/third_party, fully static
#   Windows x86_64 -> llvm-mingw g++ from the same tree, fully static, plus
#                     -lws2_32 -lbcrypt -ladvapi32 -liphlpapi
#
# Defaults are resolved relative to this checkout. Override when needed:
#   SATELLITE_THIRD, SATELLITE_BUILD, X264_LINUX, X264_WIN
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
LRD=$(CDPATH= cd -- "$ROOT/.." && pwd)
REPO=$(CDPATH= cd -- "$ROOT/../.." && pwd)
SAT=${SATELLITE_THIRD:-$REPO/satellite/third_party}
SAT_BUILD=${SATELLITE_BUILD:-$REPO/satellite/build}
MUSL=$SAT/x86_64-linux-musl
MINGW=$SAT/llvm-mingw
MBED_INC=$SAT/mbedtls/include
X264_LINUX=${X264_LINUX:-$ROOT/build/x264-linux-src}
X264_WIN=${X264_WIN:-$ROOT/build/x264-win-src}
JOBS=$(nproc 2>/dev/null || echo 4)

LINUX_CXX=$MUSL/bin/x86_64-linux-musl-g++
LINUX_CC=$MUSL/bin/x86_64-linux-musl-gcc
LINUX_STRIP=$MUSL/bin/x86_64-linux-musl-strip
WIN_CXX=$MINGW/bin/x86_64-w64-mingw32-g++
WIN_CC=$MINGW/bin/x86_64-w64-mingw32-gcc
WIN_STRIP=$MINGW/bin/x86_64-w64-mingw32-strip

mkdir -p "$ROOT/build"
printf '#define LRD_WEB_ROOT "%s"\n' "$LRD/web" > "$ROOT/build/lrd_build_config.h"
COMMON_FLAGS="-std=c++17 -O2 -DNDEBUG -pthread -static -static-libgcc -static-libstdc++ \
-ffunction-sections -fdata-sections -fno-ident -Wall -Wno-unused-function \
-I$ROOT/common -I$ROOT/build -I$MBED_INC -DLRD_HAVE_BUILD_CONFIG=1"

log() { printf '\033[36m[lrd-cxx]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[lrd-cxx]\033[0m %s\n' "$*" >&2; exit 1; }

ensure_x264() {
  local target=$1
  local dir=$2
  [ -f "$dir/libx264.a" ] && return 0
  log "x264 not found in $dir; building it for $target"
  "$ROOT/build-x264.sh" "$target"
  [ -f "$dir/libx264.a" ] || die "x264 build did not produce $dir/libx264.a"
}

require_linux() {
  [ -x "$LINUX_CXX" ] || die "missing musl g++: $LINUX_CXX"
  ensure_x264 linux "$X264_LINUX"
}

require_windows() {
  [ -x "$WIN_CXX" ] || die "missing llvm-mingw g++: $WIN_CXX"
  ensure_x264 windows "$X264_WIN"
}

build_linux() {
  require_linux
  local out=$ROOT/dist/linux-amd64
  rm -f "$out/lrd_proxy" "$out/remote-agent"
  local mb=$SAT_BUILD/mbedtls-linux-amd64/library
  mkdir -p "$out"
  log "编译 linux-amd64 (musl static)"
  "$LINUX_CXX" $COMMON_FLAGS -o "$out/remote-relay" \
    "$ROOT/proxy/main.cpp" "$ROOT/proxy/proxy.cpp" "$ROOT/proxy/web.cpp" "$ROOT/common/net.cpp" \
    "$mb/libmbedtls.a" "$mb/libmbedx509.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections
  "$LINUX_CC" -std=c11 -O2 -Wall -I"$ROOT/linux" -c -o "$ROOT/build/x11.o" "$ROOT/linux/x11.c"
  "$LINUX_CC" -std=c11 -O2 -Wall -I"$ROOT/linux" -c -o "$ROOT/build/x11_input.o" "$ROOT/linux/x11_input.c"
  "$LINUX_CXX" $COMMON_FLAGS -I"$X264_LINUX" -I"$ROOT/linux" -o "$out/remote-agent-linux-amd64" \
    "$ROOT/linux/main.cpp" "$ROOT/common/engine.cpp" "$ROOT/common/media.cpp" "$ROOT/common/net.cpp" \
    "$ROOT/build/x11.o" "$ROOT/build/x11_input.o" \
    "$X264_LINUX/libx264.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections -lm
  "$LINUX_STRIP" "$out/remote-relay" "$out/remote-agent-linux-amd64" 2>/dev/null || true
  # browser-terminal looks for these exact names under bin/.
  mkdir -p "$REPO/bin"
  # Rename into place instead of overwriting: a running relay/agent keeps the old inode alive.
  cp "$out/remote-relay" "$REPO/bin/.remote-relay.new.$$"
  cp "$out/remote-agent-linux-amd64" "$REPO/bin/.remote-agent-linux.new.$$"
  chmod +x "$REPO/bin/.remote-relay.new.$$" "$REPO/bin/.remote-agent-linux.new.$$"
  mv -f "$REPO/bin/.remote-relay.new.$$" "$REPO/bin/remote-relay"
  mv -f "$REPO/bin/.remote-agent-linux.new.$$" "$REPO/bin/remote-agent-linux-amd64"
  log "installed bin/remote-relay and bin/remote-agent-linux-amd64"
  ls -lh "$out/remote-relay" "$out/remote-agent-linux-amd64" "$REPO/bin/remote-relay" "$REPO/bin/remote-agent-linux-amd64"
}

build_windows() {
  require_windows
  local out=$ROOT/dist/windows-amd64
  rm -f "$out/lrd_proxy.exe" "$out/remote-agent.exe"
  local mb=$SAT_BUILD/mbedtls-windows-amd64/library
  mkdir -p "$out" "$ROOT/build"
  log "编译 windows-amd64 (llvm-mingw static)"
  export PATH="$MINGW/bin:$PATH"
  local winlibs="-lws2_32 -lbcrypt -ladvapi32 -liphlpapi"
  "$WIN_CXX" $COMMON_FLAGS -o "$out/remote-relay.exe" \
    "$ROOT/proxy/main.cpp" "$ROOT/proxy/proxy.cpp" "$ROOT/proxy/web.cpp" "$ROOT/common/net.cpp" \
    "$mb/libmbedtls.a" "$mb/libmbedx509.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections $winlibs
  "$WIN_CXX" $COMMON_FLAGS -I"$X264_WIN" -o "$out/remote-agent-windows-amd64.exe" \
    "$ROOT/windows/main.cpp" "$ROOT/common/engine.cpp" "$ROOT/common/media.cpp" "$ROOT/common/net.cpp" \
    "$X264_WIN/libx264.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections \
    -lgdi32 -luser32 -lole32 $winlibs
  "$WIN_STRIP" "$out/remote-relay.exe" "$out/remote-agent-windows-amd64.exe" 2>/dev/null || true
  mkdir -p "$REPO/bin"
  cp "$out/remote-agent-windows-amd64.exe" "$REPO/bin/.remote-agent-win.new.$$"
  chmod +x "$REPO/bin/.remote-agent-win.new.$$"
  mv -f "$REPO/bin/.remote-agent-win.new.$$" "$REPO/bin/remote-agent-windows-amd64.exe"
  log "installed bin/remote-agent-windows-amd64.exe"
  ls -lh "$out/remote-relay.exe" "$out/remote-agent-windows-amd64.exe" "$REPO/bin/remote-agent-windows-amd64.exe"
}

target=${1:-linux}
mkdir -p "$ROOT/build" "$ROOT/dist"
case "$target" in
  linux|linux-amd64) build_linux ;;
  windows|windows-amd64) build_windows ;;
  all) build_linux; build_windows ;;
  *) die "usage: $0 [linux|windows|all] (default: linux)" ;;
esac
