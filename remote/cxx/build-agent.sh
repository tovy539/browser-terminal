#!/bin/sh
# Build the beacon-side C++ agent only. Public outputs:
#   dist/linux-amd64/remote-agent
#   dist/windows-amd64/remote-agent.exe
# The proxy/web binaries are built separately by the relay build.
#
# Environment overrides:
#   SATELLITE_THIRD, SATELLITE_BUILD, X264_LINUX, X264_WIN, REMOTE_AUDIO
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd -- "$ROOT/../.." && pwd)
SAT=${SATELLITE_THIRD:-$REPO/satellite/third_party}
SAT_BUILD=${SATELLITE_BUILD:-$REPO/satellite/build}
MUSL=$SAT/x86_64-linux-musl
MINGW=$SAT/llvm-mingw
MBED_INC=$SAT/mbedtls/include
X264_LINUX=${X264_LINUX:-/tmp/x264-flat}
X264_WIN=${X264_WIN:-/tmp/x264-flat}
REMOTE_AUDIO=${REMOTE_AUDIO:-0}

LINUX_CXX=$MUSL/bin/x86_64-linux-musl-g++
LINUX_CC=$MUSL/bin/x86_64-linux-musl-gcc
LINUX_STRIP=$MUSL/bin/x86_64-linux-musl-strip
WIN_CXX=$MINGW/bin/x86_64-w64-mingw32-g++
WIN_CC=$MINGW/bin/x86_64-w64-mingw32-gcc
WIN_STRIP=$MINGW/bin/x86_64-w64-mingw32-strip

BUILD=$ROOT/build/agent
COMMON_FLAGS="-std=c++17 -O2 -DNDEBUG -pthread -static -static-libgcc -static-libstdc++ \
-ffunction-sections -fdata-sections -fno-ident -Wall -Wno-unused-function \
-I$ROOT/common -I$MBED_INC -DREMOTE_AUDIO=$REMOTE_AUDIO"

log() { printf '\033[36m[remote-agent]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[remote-agent]\033[0m %s\n' "$*" >&2; exit 1; }

build_linux() {
  [ -x "$LINUX_CXX" ] || die "missing musl g++: $LINUX_CXX"
  [ -f "$X264_LINUX/libx264.a" ] || die "missing $X264_LINUX/libx264.a"
  [ -f "$X264_LINUX/x264.h" ] || die "missing $X264_LINUX/x264.h"
  local mb=$SAT_BUILD/mbedtls-linux-amd64/library
  [ -f "$mb/libmbedcrypto.a" ] || die "missing $mb/libmbedcrypto.a"
  local out=$ROOT/dist/linux-amd64
  mkdir -p "$out" "$BUILD"
  log "building linux-amd64/remote-agent (musl static, REMOTE_AUDIO=$REMOTE_AUDIO)"
  "$LINUX_CC" -std=c11 -O2 -Wall -I"$ROOT/linux" -c -o "$BUILD/x11.o" "$ROOT/linux/x11.c"
  "$LINUX_CC" -std=c11 -O2 -Wall -I"$ROOT/linux" -c -o "$BUILD/x11_input.o" "$ROOT/linux/x11_input.c"
  "$LINUX_CXX" $COMMON_FLAGS -I"$X264_LINUX" -I"$ROOT/linux" -o "$out/remote-agent" \
    "$ROOT/linux/main.cpp" "$ROOT/common/engine.cpp" "$ROOT/common/media.cpp" "$ROOT/common/net.cpp" \
    "$BUILD/x11.o" "$BUILD/x11_input.o" \
    "$X264_LINUX/libx264.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections -lm
  "$LINUX_STRIP" "$out/remote-agent" 2>/dev/null || true
  ls -lh "$out/remote-agent"
}

build_windows() {
  [ -x "$WIN_CXX" ] || die "missing llvm-mingw g++: $WIN_CXX"
  [ -f "$X264_WIN/libx264.a" ] || die "missing Windows x264 static library in $X264_WIN"
  local mb=$SAT_BUILD/mbedtls-windows-amd64/library
  [ -f "$mb/libmbedcrypto.a" ] || die "missing $mb/libmbedcrypto.a"
  local out=$ROOT/dist/windows-amd64
  mkdir -p "$out" "$BUILD"
  log "building windows-amd64/remote-agent.exe (llvm-mingw static, REMOTE_AUDIO=$REMOTE_AUDIO)"
  export PATH="$MINGW/bin:$PATH"
  local winlibs="-lws2_32 -lbcrypt -ladvapi32 -liphlpapi"
  "$WIN_CXX" $COMMON_FLAGS -I"$X264_WIN" -o "$out/remote-agent.exe" \
    "$ROOT/windows/main.cpp" "$ROOT/common/engine.cpp" "$ROOT/common/media.cpp" "$ROOT/common/net.cpp" \
    "$X264_WIN/libx264.a" "$mb/libmbedcrypto.a" -Wl,--gc-sections \
    -lgdi32 -luser32 -lole32 $winlibs
  "$WIN_STRIP" "$out/remote-agent.exe" 2>/dev/null || true
  ls -lh "$out/remote-agent.exe"
}

target=${1:-linux}
case "$target" in
  linux|linux-amd64) build_linux ;;
  windows|windows-amd64) build_windows ;;
  all) build_linux; build_windows ;;
  *) die "usage: $0 [linux|windows|all]" ;;
esac
