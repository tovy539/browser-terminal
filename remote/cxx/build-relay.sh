#!/bin/sh
# Build only the browser/relay front end (remote-relay).  This is deliberately separate from
# build.sh so relay work does not race with the agent build: remote-relay needs mbedTLS but no
# x264, and both the Linux and Windows agent outputs are left untouched.
#
# All defaults are resolved relative to this checkout; the two env vars below
# are optional overrides (do not use machine-specific absolute paths in the repo).
#   SATELLITE_THIRD=../../satellite/third_party \
#   SATELLITE_BUILD=../../satellite/build \
#   ./build-relay.sh
#
# Output: dist/linux-amd64/remote-relay (x86_64 musl, fully static)
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
LRD=$(CDPATH= cd -- "$ROOT/.." && pwd)
REPO=$(CDPATH= cd -- "$ROOT/../.." && pwd)
SAT=${SATELLITE_THIRD:-$REPO/satellite/third_party}
SAT_BUILD=${SATELLITE_BUILD:-$REPO/satellite/build}
MUSL=$SAT/x86_64-linux-musl
MBED_INC=$SAT/mbedtls/include
MB=$SAT_BUILD/mbedtls-linux-amd64/library
OUT=$ROOT/dist/linux-amd64

CXX=$MUSL/bin/x86_64-linux-musl-g++
STRIP=$MUSL/bin/x86_64-linux-musl-strip

log() { printf '\033[36m[remote-relay]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[remote-relay]\033[0m %s\n' "$*" >&2; exit 1; }

[ -x "$CXX" ] || die "missing musl g++: $CXX"
[ -f "$MB/libmbedtls.a" ] || die "missing $MB/libmbedtls.a"

mkdir -p "$ROOT/build" "$OUT"
printf '#define LRD_WEB_ROOT "%s"\n' "$LRD/web" > "$ROOT/build/lrd_build_config.h"

FLAGS="-std=c++17 -O2 -DNDEBUG -pthread -static -static-libgcc -static-libstdc++ \
-ffunction-sections -fdata-sections -fno-ident -Wall -Wno-unused-function \
-I$ROOT/common -I$ROOT/build -I$MBED_INC -DLRD_HAVE_BUILD_CONFIG=1"

log "building linux-amd64 remote-relay (musl static, mbedTLS only)"
"$CXX" $FLAGS -o "$OUT/remote-relay" \
  "$ROOT/proxy/main.cpp" "$ROOT/proxy/proxy.cpp" "$ROOT/proxy/web.cpp" "$ROOT/common/net.cpp" \
  "$MB/libmbedtls.a" "$MB/libmbedx509.a" "$MB/libmbedcrypto.a" -Wl,--gc-sections
"$STRIP" "$OUT/remote-relay" 2>/dev/null || true
mkdir -p "$REPO/bin"
cp "$OUT/remote-relay" "$REPO/bin/.remote-relay.new.$$"
chmod +x "$REPO/bin/.remote-relay.new.$$"
mv -f "$REPO/bin/.remote-relay.new.$$" "$REPO/bin/remote-relay"
ls -lh "$OUT/remote-relay" "$REPO/bin/remote-relay"
