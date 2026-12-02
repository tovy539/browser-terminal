#!/usr/bin/env bash
# 构建信标程序：5 个目标（linux amd64/arm64/armv7、windows amd64/arm64）
#
# Linux 目标用 musl 静态工具链编译（musl.cc 的 *-linux-musl-cross），这样静态二进制不依赖
# 目标机的 glibc/NSS，也不会出现静态 glibc 下 getaddrinfo 走 dlopen 崩溃的问题；
# Windows 目标用 mingw-w64（x86_64）和 llvm-mingw（arm64）。
#
# 用法：
#   ./build.sh                 # 构建全部 5 个目标
#   ./build.sh linux-arm64     # 只构建指定目标（可写多个）
#   ./build.sh local-tools     # 只构建本机 bt_agent
#   ./build.sh deps            # 只列出依赖清单（含全部下载地址），不下载、不编译
#
# windows-amd64 交叉工具链：优先用系统 apt 包 g++-mingw-w64-x86-64；
# 没装的话自动改用 GitHub 的 llvm-mingw（和 windows-arm64 共用同一份下载），
# 两者都没有才跳过该目标。
#
# 依赖：cmake、ninja；工具链和 mbedTLS 源码首次会自动下载到 third_party/。
# 所有下载都发生在编译之前：脚本先把整份清单列出来并全部下载好，再逐个目标编译，
# 所以不会被"编译到一半才发现还要下载另一个工具链"打断。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
SRC="$ROOT/src"
BUILD="$ROOT/build"
DIST="$ROOT/dist"
THIRD="$ROOT/third_party"
# 版本号唯一来源：satellite/version.txt（服务端读同一个文件判断是否需要更新信标）
VERSION_FILE="$ROOT/version.txt"
if [ -n "${ANCHOR_VERSION:-}" ]; then
  VERSION="$ANCHOR_VERSION"
elif [ -f "$VERSION_FILE" ]; then
  VERSION=$(tr -d ' \t\r\n' < "$VERSION_FILE")
else
  VERSION="1.3.0"
fi
if [ -z "$VERSION" ]; then
  printf '\033[31m[build] 版本号为空（检查 %s）\033[0m\n' "$VERSION_FILE" >&2
  exit 1
fi
MBED_SRC="${MBEDTLS_SRC:-$THIRD/mbedtls}"
MBED_VER="${MBEDTLS_VERSION:-3.5.1}"
LLVM_MINGW_DIR="$THIRD/llvm-mingw"
LLVM_MINGW_VER="${LLVM_MINGW_VERSION:-20261117}"
# musl 工具链（target triple 同时也是目录名）
MUSL_AMD64="x86_64-linux-musl"
MUSL_ARM64="aarch64-linux-musl"
MUSL_ARMV7="arm-linux-musleabihf"
JOBS=$(nproc 2>/dev/null || echo 4)

BUILD_LOCAL_TOOLS=0
PLAN_ONLY=0
TARGETS=()
for t in "$@"; do
  case "$t" in
    local-tools) BUILD_LOCAL_TOOLS=1 ;;
    deps|--deps|list|--list|list-downloads|--list-downloads) PLAN_ONLY=1 ;;
    *) TARGETS+=("$t") ;;
  esac
done
if [ ${#TARGETS[@]} -eq 0 ]; then
  TARGETS=(linux-amd64 linux-arm64 linux-armv7 windows-amd64 windows-arm64)
fi
for t in "${TARGETS[@]}"; do
  case "$t" in
    linux-amd64 | linux-arm64 | linux-armv7 | windows-amd64 | windows-arm64) ;;
    *) printf '\033[31m[build] 未知目标: %s（可选: linux-amd64 linux-arm64 linux-armv7 windows-amd64 windows-arm64 local-tools deps）\033[0m\n' "$t" >&2; exit 1 ;;
  esac
done

log() { printf '\033[36m[build]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[build]\033[0m %s\n' "$*"; }
die() {
  printf '\033[31m[build] %s\033[0m\n' "$*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# 依赖清单：全部在编译之前一次性解析、列出、下载
# 每项格式：key|显示名|下载地址|压缩包存放位置|解压目录|就绪判定文件|大约体积
# ---------------------------------------------------------------------------
DEPS=()
DEP_KEYS=" "

dep_add() {
  local key=${1%%|*}
  case "$DEP_KEYS" in *" $key "*) return 0 ;; esac
  DEP_KEYS="$DEP_KEYS$key "
  DEPS+=("$1")
}

dep_musl() {
  local triple=$1
  dep_add "musl-$triple|musl 工具链 $triple|https://musl.cc/$triple-cross.tgz|$THIRD/$triple-cross.tgz|$THIRD/$triple|$THIRD/$triple/bin/$triple-g++|110MB"
}

dep_llvm_mingw() {
  dep_add "llvm-mingw|llvm-mingw $LLVM_MINGW_VER（Windows 交叉工具链：arm64，且缺系统 mingw 时兜底 x86_64）|https://github.com/mstorsjo/llvm-mingw/releases/download/$LLVM_MINGW_VER/llvm-mingw-$LLVM_MINGW_VER-ucrt-ubuntu-22.04-x86_64.tar.xz|$THIRD/llvm-mingw-$LLVM_MINGW_VER.tar.xz|$LLVM_MINGW_DIR|$LLVM_MINGW_DIR/bin/aarch64-w64-mingw32-clang|84MB"
}

# windows-amd64 的交叉工具链有两种来源：
#   a) 系统 apt 包：g++-mingw-w64-x86-64（Debian/Ubuntu，github 上没有这个包）
#   b) GitHub 的 llvm-mingw（mstorsjo/llvm-mingw，Windows ARM64 本来就要用它），
#      它自带 x86_64-w64-mingw32-g++/gcc，所以缺系统包时直接用同一份下载，不用额外再下。
WIN_AMD64_MODE=""   # system | llvm-mingw
determine_win_amd64() {
  case " ${TARGETS[*]} " in
    *" windows-amd64 "*)
      if command -v x86_64-w64-mingw32-g++ >/dev/null 2>&1; then
        WIN_AMD64_MODE="system"
        log "windows-amd64 使用系统 mingw：$(command -v x86_64-w64-mingw32-g++)"
      elif [ -x "$LLVM_MINGW_DIR/bin/x86_64-w64-mingw32-g++" ] || [ -x "$LLVM_MINGW_DIR/bin/x86_64-w64-mingw32-clang++" ]; then
        WIN_AMD64_MODE="llvm-mingw"
        warn "没有系统 x86_64-w64-mingw32-g++（apt 包 g++-mingw-w64-x86-64），改用 llvm-mingw 的 x86_64 目标"
      else
        WIN_AMD64_MODE="none"
        warn "缺少 Windows 交叉工具链，将跳过 windows-amd64（缺什么、怎么装见构建结束时的提示）"
      fi
      ;;
  esac
}

# 缺 Windows 交叉工具链时，说清楚缺的是什么、怎么装（不要在结尾只留一句"缺工具链"）
win_amd64_hint() {
  printf '\033[33m[build] 跳过 windows-amd64：缺少 x86_64-w64-mingw32-g++（Windows 64 位交叉编译器）\033[0m\n' >&2
  printf '\033[36m[build]\033[0m   安装方式（任选一种）：\n'
  printf '\033[36m[build]\033[0m     1) 系统包（推荐，装完即用）：\n'
  printf '\033[36m[build]\033[0m          Debian/Ubuntu:  sudo apt install g++-mingw-w64-x86-64\n'
  printf '\033[36m[build]\033[0m          CentOS/Fedora:  sudo dnf install mingw64-gcc-c++\n'
  printf '\033[36m[build]\033[0m          Arch:           sudo pacman -S mingw-w64-gcc\n'
  printf '\033[36m[build]\033[0m          macOS:          brew install mingw-w64\n'
  printf '\033[36m[build]\033[0m     2) 不装系统包：用 GitHub 的 llvm-mingw（自带 x86_64-w64-mingw32-g++）\n'
  printf '\033[36m[build]\033[0m          构建目标里带上 windows-arm64 即会自动下载；也可先跑\n'
  printf '\033[36m[build]\033[0m          ./build.sh windows-arm64 单独把工具链下载下来\n'
  printf '\033[36m[build]\033[0m   装好后重新运行 ./build.sh：只补编 windows-amd64，其它目标会自动跳过。\n'
}

# windows-arm64 专属：llvm-mingw 没下载成功/缺文件时怎么补
win_arm64_hint() {
  printf '\033[33m[build] 跳过 windows-arm64：缺少 llvm-mingw 交叉工具链\033[0m\n' >&2
  printf '\033[36m[build]\033[0m   它是 GitHub 上的免安装工具链（apt 里没有），脚本本应自动下载：\n'
  printf '\033[36m[build]\033[0m     %s\n' "$THIRD/llvm-mingw-$LLVM_MINGW_VER.tar.xz"
  printf '\033[36m[build]\033[0m   手动下载后放到上面这个路径，重新运行即可；解压目标目录：%s\n' "$LLVM_MINGW_DIR"
}

# 本机 bt_agent 要不要构建（全量构建时顺带构建，本机窗口要用）
HOST_OS=$(uname -s 2>/dev/null || echo unknown)
HOST_ARCH=$(uname -m 2>/dev/null || echo unknown)
NEED_LOCAL_TOOLS=0
if [ "$HOST_OS" = "Linux" ] && { [ "$BUILD_LOCAL_TOOLS" -eq 1 ] || [ ${#TARGETS[@]} -gt 0 ]; }; then
  NEED_LOCAL_TOOLS=1
fi
HOST_TRIPLE=""
if [ "$NEED_LOCAL_TOOLS" -eq 1 ]; then
  case "$HOST_ARCH" in
    x86_64 | amd64) HOST_TRIPLE="$MUSL_AMD64" ;;
    aarch64 | arm64) HOST_TRIPLE="$MUSL_ARM64" ;;
    *) HOST_TRIPLE="" ;;
  esac
fi

determine_win_amd64
dep_add "mbedtls|mbedTLS $MBED_VER 源码|https://github.com/Mbed-TLS/mbedtls/archive/refs/tags/mbedtls-$MBED_VER.tar.gz|$THIRD/mbedtls-$MBED_VER.tar.gz|$MBED_SRC|$MBED_SRC/include/mbedtls/ssl.h|"
if [ "$WIN_AMD64_MODE" = "llvm-mingw" ]; then dep_llvm_mingw; fi
for target in "${TARGETS[@]}"; do
  case "$target" in
    linux-amd64) dep_musl "$MUSL_AMD64" ;;
    linux-arm64) dep_musl "$MUSL_ARM64" ;;
    linux-armv7) dep_musl "$MUSL_ARMV7" ;;
    windows-arm64) dep_llvm_mingw ;;
  esac
done
if [ -n "$HOST_TRIPLE" ]; then dep_musl "$HOST_TRIPLE"; fi

dep_fields() {
  IFS='|' read -r D_KEY D_NAME D_URL D_TGZ D_DIR D_MARKER D_SIZE <<<"$1"
}

# 本机可用的解压工具。优先用 xz/gzip 命令本身（管道给 tar），
# 因为有些发行版/busybox 的 tar 不支持 -J/-z，用 tar -tJf 会误判"包不完整"。
# python3 自带 lzma/gzip 模块，作为没有 xz/gzip 命令时的兜底（很多精简系统缺 xz）
PY_CMD=""
if command -v python3 >/dev/null 2>&1; then PY_CMD=python3; fi
XZ_CMD=""
if command -v xz >/dev/null 2>&1; then XZ_CMD=xz
elif command -v unxz >/dev/null 2>&1; then XZ_CMD=unxz
elif [ -n "$PY_CMD" ] && "$PY_CMD" -c 'import lzma' >/dev/null 2>&1; then XZ_CMD="$PY_CMD"
fi
GZ_CMD=""
if command -v gzip >/dev/null 2>&1; then GZ_CMD=gzip
elif [ -n "$PY_CMD" ] && "$PY_CMD" -c 'import gzip' >/dev/null 2>&1; then GZ_CMD="$PY_CMD"
fi

# 校验压缩流完整性（xz -t / gzip -t 等价；python 走流式解压丢弃输出，避免占内存）
stream_test() {
  local file=$1
  case "$XZ_CMD" in
    *python3)
      "$XZ_CMD" - "$file" <<'PY' >/dev/null 2>&1
import lzma, shutil, sys
with lzma.open(sys.argv[1], "rb") as f:
    shutil.copyfileobj(f, open("/dev/null", "wb"), 1 << 20)
PY
      ;;
    *)
      "$XZ_CMD" -t "$file" >/dev/null 2>&1
      ;;
  esac
}

# 输出解压流（供管道给 tar）
stream_out() {
  local file=$1
  case "$XZ_CMD" in
    *python3)
      "$XZ_CMD" - "$file" <<'PY'
import lzma, shutil, sys
with lzma.open(sys.argv[1], "rb") as f:
    shutil.copyfileobj(f, sys.stdout.buffer, 1 << 20)
PY
      ;;
    *) "$XZ_CMD" -dc "$file" ;;
  esac
}

gz_stream_test() {
  local file=$1
  case "$GZ_CMD" in
    *python3) "$GZ_CMD" -c 'import gzip,shutil,sys; shutil.copyfileobj(gzip.open(sys.argv[1],"rb"), open("/dev/null","wb"), 1<<20)' "$file" >/dev/null 2>&1 ;;
    *) "$GZ_CMD" -t "$file" >/dev/null 2>&1 ;;
  esac
}

gz_stream_out() {
  local file=$1
  case "$GZ_CMD" in
    *python3) "$GZ_CMD" -c 'import gzip,shutil,sys; shutil.copyfileobj(gzip.open(sys.argv[1],"rb"), sys.stdout.buffer, 1<<20)' "$file" ;;
    *) "$GZ_CMD" -dc "$file" ;;
  esac
}

# 按文件头判断压缩格式：xz / gz / unknown（未知说明多半不是压缩包，是错误页之类）
sniff_kind() {
  local magic
  magic=$(head -c 6 "$1" 2>/dev/null | od -An -tx1 | tr -d ' \n')
  case "$magic" in
    fd377a585a00) printf 'xz' ;;
    1f8b*) printf 'gz' ;;
    *) printf 'unknown' ;;
  esac
}

# 校验：ok（完整）| broken（损坏/截断）| unsupported（本机没有对应解压工具）
# $1=文件 $2=xz|gz
archive_check() {
  local file=$1 kind=$2
  if [ "$kind" = xz ]; then
    [ -n "$XZ_CMD" ] || { printf 'unsupported'; return; }
    stream_test "$file" || { printf 'broken'; return; }
    printf 'ok'
    return
  fi
  [ -n "$GZ_CMD" ] || { printf 'unsupported'; return; }
  gz_stream_test "$file" || { printf 'broken'; return; }
  printf 'ok'
}

# 按压缩格式解压到目标目录
extract_file() {
  local file=$1 kind=$2 dir=$3
  case "$kind" in
    xz)
      if [ -n "$XZ_CMD" ]; then
        stream_out "$file" | tar -xf - -C "$dir" --strip-components=1
      elif ! tar -xJf "$file" -C "$dir" --strip-components=1 2>/dev/null; then
        die "解压 $file 失败：本机既没有 xz 解压工具，tar 也不支持 -J。
     Debian/Ubuntu: apt install xz-utils
     包已经下载好了（$file），装好后重跑本脚本即可，不会重新下载
     （若重装后仍然报错，说明这个包本身不完整，删掉它重跑会重新下载）"
      fi
      ;;
    gz)
      if [ -n "$GZ_CMD" ]; then
        gz_stream_out "$file" | tar -xf - -C "$dir" --strip-components=1
      elif ! tar -xzf "$file" -C "$dir" --strip-components=1 2>/dev/null; then
        die "解压 $file 失败：本机既没有 gzip，tar 也不支持 -z。Debian/Ubuntu: apt install gzip"
      fi
      ;;
    *)
      die "无法解压 $file：识别出不是 xz/gzip 压缩包"
      ;;
  esac
}

# 输出 ok（已就绪）| extract（只需解压）| download（需要下载）
dep_state() {
  dep_fields "$1"
  if [ -e "$D_MARKER" ]; then
    printf 'ok'
    return
  fi
  [ -s "$D_TGZ" ] || { printf 'download'; return; }
  local kind st
  kind=$(sniff_kind "$D_TGZ")
  st=$(archive_check "$D_TGZ" "$kind")
  # unsupported：包在、只是本机缺解压工具——不要重下 84MB，等装好工具再解压
  case "$st" in
    ok | unsupported) printf 'extract' ;;
    *) printf 'download' ;;
  esac
}

print_plan() {
  local total=0 pending=0
  local title="依赖清单（构建目标：${TARGETS[*]}"
  if [ "$NEED_LOCAL_TOOLS" -eq 1 ]; then title="$title；本机 $HOST_ARCH bt_agent"; fi
  log "$title）"
  for entry in "${DEPS[@]}"; do
    dep_fields "$entry"
    total=$((total + 1))
    case "$(dep_state "$entry")" in
      ok) log "  [$total] $D_NAME：已就绪（$D_DIR）" ;;
      extract) log "  [$total] $D_NAME：压缩包已在 $D_TGZ，只需解压" ;;
      download)
        pending=$((pending + 1))
        log "  [$total] $D_NAME${D_SIZE:+（约 $D_SIZE）}：需要下载"
        log "        地址：$D_URL"
        log "        保存到：$D_TGZ"
        ;;
    esac
  done
  if [ "$pending" -eq 0 ]; then
    log "共 $total 项依赖，全部已就绪，无需下载。"
  else
    log "共 $total 项依赖，其中 $pending 项需要下载（下载后再开始编译）。"
    log "想自己下载的话：把文件放到上面的「保存到」路径，重新运行本脚本即会自动跳过下载；"
    log "已编译好的目标也会跳过，不会因为重跑而从头编译。"
  fi
}

# 下载并校验。代理/镜像有时会返回 200 但内容是错误页、或连接被截断，
# 此时 curl 依然显示 100%，只有解压校验才能发现，所以校验不过要重试而不是直接退出。
download_file() {
  local name=$1 url=$2 out=$3
  local part="$out.part"
  mkdir -p "$(dirname "$out")"
  local attempt=0 ok=1
  while [ "$attempt" -lt 3 ]; do
    attempt=$((attempt + 1))
    rm -f "$part"
    size_bytes=""
    log "下载 $name${D_SIZE:+（约 $D_SIZE）}：$url（第 $attempt/3 次）"
    if command -v curl >/dev/null 2>&1; then
      # --progress-bar：显示进度条；--retry-all-errors：网络抖动时自动重试
      curl -fL --retry 3 --retry-all-errors --retry-connrefused --progress-bar -o "$part" "$url" || ok=0
    elif command -v wget >/dev/null 2>&1; then
      wget -q --show-progress -O "$part" "$url" || ok=0
    else
      die "需要 curl 或 wget 才能下载 $name：$url"
    fi
    [ "$ok" -eq 1 ] || { warn "$name 第 $attempt 次下载失败（网络错误）"; continue; }
    local kind st
    kind=$(sniff_kind "$part")
    st=$(archive_check "$part" "$kind")
    if [ "$st" = ok ]; then
      mv -f "$part" "$out"
      log "$name 下载完成 → $out"
      return 0
    fi
    if [ "$st" = unsupported ]; then
      # 下载是完整的，只是本机缺解压工具：不用重试，装好工具重跑即可
      local size_ok
      size_ok=$(stat -c%s "$part" 2>/dev/null || echo 0)
      mv -f "$part" "$out"
      warn "$name 下载完整（$kind 文件头正常，$size_ok 字节），但本机没有解压工具，已保留到 $out"
      die "$name 需要 $kind 解压工具，本机未安装。
     Debian/Ubuntu: apt install xz-utils gzip
     装好后重新运行本脚本，会直接复用已下载的 $out，不会重新下载，已编译的目标也会跳过"
    fi
    # broken：文件头合法但内容损坏/截断，或压根不是压缩包（多半是代理返回的错误页）
    local size head_hex excerpt
    size=$(stat -c%s "$part" 2>/dev/null || echo 0)
    head_hex=$(head -c 8 "$part" 2>/dev/null | od -An -tx1 | tr -s ' ' | sed 's/^ //;s/ $//')
    warn "$name 第 $attempt 次下载内容校验失败（$out.part，$size 字节，开头 $head_hex，格式 $kind），可能是代理返回错误页或连接被截断"
    if [ "$kind" = unknown ]; then
      excerpt=$(head -c 200 "$part" 2>/dev/null | LC_ALL=C tr -c '[:print:]\n' ' ')
      warn "  返回内容开头：${excerpt}"
    fi
    warn "重试中…"
    rm -f "$part"
  done
  die "$name 下载失败或压缩包始终不完整：$url
     排查建议：看日志里代理/网络提示；也可用浏览器或其它下载工具把文件取回，
     放到 $out 后重新运行本脚本即可（已下载的其余依赖不会重复下载，已编译的目标也会跳过）"
}

extract_dep() {
  local entry=$1 index=$2
  dep_fields "$entry"
  log "[$index/${#DEPS[@]}] 解压 $D_NAME → $D_DIR"
  rm -rf "$D_DIR"
  mkdir -p "$D_DIR"
  extract_file "$D_TGZ" "$(sniff_kind "$D_TGZ")" "$D_DIR"
  [ -e "$D_MARKER" ] || die "$D_NAME 解压后找不到 $D_MARKER，请删除 $D_TGZ 与 $D_DIR 后重试"
}

fetch_all() {
  local index=0
  for entry in "${DEPS[@]}"; do
    dep_fields "$entry"
    index=$((index + 1))
    case "$(dep_state "$entry")" in
      ok) log "[$index/${#DEPS[@]}] $D_NAME 已就绪" ;;
      extract) extract_dep "$entry" "$index" ;;
      download)
        download_file "$D_NAME" "$D_URL" "$D_TGZ"
        extract_dep "$entry" "$index"
        ;;
    esac
  done
}

# WIN_AMD64_OK：本机有没有 x86_64-w64-mingw32-g++。没有就跳过 windows-amd64，
# 其余目标照常编译（缺一个 Windows 工具链不该让 Linux 目标白编一遍）。
WIN_AMD64_OK=1
check_host_tools() {
  local missing=()
  for tool in cmake ninja tar; do
    command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    die "缺少构建工具：${missing[*]}（Debian/Ubuntu: apt install ${missing[*]}）"
  fi
  command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 ||
    die "需要 curl 或 wget 才能下载依赖"
  # 依赖里有 .tar.xz 时必须有 xz 解压工具（tar 不支持 -J 也没关系，脚本会用 xz 管道）
  local need_xz=0
  for entry in "${DEPS[@]}"; do
    case "$entry" in
      *.xz*) need_xz=1 ;;
    esac
  done
  if [ "$need_xz" -eq 1 ] && [ -z "$XZ_CMD" ]; then
    warn "依赖里有 xz 压缩包，但本机没有 xz/unxz（Debian/Ubuntu: apt install xz-utils）"
  fi
}

# ---------------------------------------------------------------------------
# 编译
# ---------------------------------------------------------------------------
# 增量判断：产物比所有源文件/版本文件/构建脚本/mbedTLS 库都新就跳过，避免重跑时全部重编
need_rebuild() {
  local out=$1 libdir=$2
  [ -f "$out" ] || return 0
  local newer
  newer=$(find "$SRC" "$VERSION_FILE" "$ROOT/build.sh" "$libdir" -type f -newer "$out" -print -quit 2>/dev/null || true)
  [ -n "$newer" ]
}

# $1=target $2=C 编译器 $3=系统名（Linux/Windows/native）
build_mbedtls() {
  local target=$1 cc=$2 system=$3
  local bdir="$BUILD/mbedtls-$target"
  if [ -f "$bdir/library/libmbedcrypto.a" ]; then
    log "mbedTLS/$target 已存在，跳过"
    return
  fi
  log "构建 mbedTLS/$target …"
  local sysargs=()
  if [ "$system" != "native" ]; then sysargs+=("-DCMAKE_SYSTEM_NAME=$system"); fi
  cmake -S "$MBED_SRC" -B "$bdir" -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DENABLE_TESTING=OFF -DENABLE_PROGRAMS=OFF \
    -DCMAKE_C_COMPILER="$cc" "${sysargs[@]}" \
    -DCMAKE_C_FLAGS="-Os -ffunction-sections -fdata-sections" >/dev/null
  cmake --build "$bdir" -j"$JOBS" --target mbedtls mbedx509 mbedcrypto >/dev/null
}

# $1=target $2=C++ 编译器 $3=系统名 $4=exe 后缀 $5=strip 工具 $6...=额外链接参数
build_anchor() {
  local target=$1 cxx=$2 system=$3 exe=$4 strip_tool=$5
  shift 5
  local bdir="$BUILD/mbedtls-$target"
  local arch=${target#*-}
  local out="$DIST/$target/beacon$exe"
  mkdir -p "$DIST/$target"
  if ! need_rebuild "$out" "$bdir/library"; then
    log "beacon/$target 已是最新，跳过编译（想强制重编：删掉 $out）"
    ls -lh "$out" | awk '{print "  -> " $9 "  " $5}'
    return 0
  fi
  log "编译 beacon/$target …"

  local flags=(-std=c++17 -O2 -DNDEBUG -pthread -static -static-libgcc -static-libstdc++
    -ffunction-sections -fdata-sections -fno-ident
    "-DANCHOR_ARCH=\"$arch\"" "-DANCHOR_VERSION=\"$VERSION\"" -DANCHOR_USE_MBEDTLS=1
    -I"$SRC" -I"$MBED_SRC/include")
  local libs=("$bdir/library/libmbedtls.a" "$bdir/library/libmbedx509.a" "$bdir/library/libmbedcrypto.a")

  "$cxx" "${flags[@]}" "$SRC/main.cpp" "$SRC/ws.cpp" "$SRC/shell.cpp" "$SRC/tool.cpp" \
    "$SRC/tool_agent.cpp" \
    "${libs[@]}" -Wl,--gc-sections \
    "$@" -o "$out"

  if [ -n "$strip_tool" ] && command -v "$strip_tool" >/dev/null 2>&1; then
    "$strip_tool" "$out" 2>/dev/null || true
  fi
  ls -lh "$out" | awk '{print "  -> " $9 "  " $5}'
}

# 任意目标的 bt_agent：与信标共用 ws/TLS 代码，编译成独立小程序。
# 产物 dist/<target>/tools/bt_agent[.exe]，由服务端按远端/信标平台下发。
# $1=target $2=C++ 编译器 $3=strip 工具 $4=exe 后缀 $5...=额外链接参数
build_agent() {
  local target=$1 cxx=$2 strip_tool=$3 exe=$4
  shift 4
  local bdir="$BUILD/mbedtls-$target"
  local out="$DIST/$target/tools/bt_agent$exe"
  mkdir -p "$DIST/$target/tools"
  if ! need_rebuild "$out" "$bdir/library"; then
    log "bt_agent/$target 已是最新，跳过编译（想强制重编：删掉 $out）"
    ls -lh "$out" | awk '{print "  -> " $9 "  " $5}'
    return 0
  fi
  log "编译 bt_agent/$target …"
  "$cxx" -std=c++17 -O2 -DNDEBUG -pthread -static -static-libgcc -static-libstdc++ \
    -ffunction-sections -fdata-sections "-DANCHOR_VERSION=\"$VERSION\"" -DANCHOR_USE_MBEDTLS=1 \
    -I"$SRC" -I"$MBED_SRC/include" \
    "$SRC/tool_agent_main.cpp" "$SRC/tool_agent.cpp" "$SRC/ws.cpp" \
    "$bdir/library/libmbedtls.a" "$bdir/library/libmbedx509.a" "$bdir/library/libmbedcrypto.a" \
    -Wl,--gc-sections "$@" -o "$out"
  if [ -n "$strip_tool" ] && command -v "$strip_tool" >/dev/null 2>&1; then
    "$strip_tool" "$out" 2>/dev/null || true
  fi
  ls -lh "$out" | awk '{print "  -> " $9 "  " $5}'
}

# 本机 bt_agent：dist/tools/bt_agent，本机窗口的终端直接用它。
build_local_agent() {
  if [ -z "$HOST_TRIPLE" ]; then
    log "跳过本机 bt_agent：不支持的架构 $HOST_ARCH"
    return 0
  fi
  local target cxx strip_tool mdir
  case "$HOST_TRIPLE" in
    "$MUSL_AMD64") target=linux-amd64 ;;
    "$MUSL_ARM64") target=linux-arm64 ;;
    *) log "跳过本机 bt_agent：不支持的架构 $HOST_ARCH"; return 0 ;;
  esac
  mdir="$THIRD/$HOST_TRIPLE"
  cxx="$mdir/bin/$HOST_TRIPLE-g++"
  strip_tool="$mdir/bin/$HOST_TRIPLE-strip"
  build_mbedtls "$target" "$mdir/bin/$HOST_TRIPLE-gcc" Linux
  build_agent "$target" "$cxx" "$strip_tool" ""
  # 本机窗口用的是 dist/tools/bt_agent（server/agent-routes.ts 里就指向这里），
  # 只写 dist/<target>/tools/ 的话它永远停在旧构建上，这里同步一份过去
  if [ -f "$DIST/$target/tools/bt_agent" ]; then
    mkdir -p "$DIST/tools"
    cp -f "$DIST/$target/tools/bt_agent" "$DIST/tools/bt_agent"
    log "本机 bt_agent 已更新：$DIST/tools/bt_agent"
  fi
}

# ---------------------------------------------------------------------------
# 主流程：先列全清单 → 全部下载/解压 → 再逐个目标编译
# ---------------------------------------------------------------------------
print_plan
if [ "$PLAN_ONLY" -eq 1 ]; then
  log "（deps 模式：只列出清单，不下载、不编译）"
  exit 0
fi
check_host_tools
fetch_all

for target in "${TARGETS[@]}"; do
  case "$target" in
    linux-amd64)
      mdir="$THIRD/$MUSL_AMD64"
      build_mbedtls linux-amd64 "$mdir/bin/$MUSL_AMD64-gcc" Linux
      build_anchor linux-amd64 "$mdir/bin/$MUSL_AMD64-g++" Linux "" "$mdir/bin/$MUSL_AMD64-strip"
      build_agent linux-amd64 "$mdir/bin/$MUSL_AMD64-g++" "$mdir/bin/$MUSL_AMD64-strip" ""
      ;;
    linux-arm64)
      mdir="$THIRD/$MUSL_ARM64"
      build_mbedtls linux-arm64 "$mdir/bin/$MUSL_ARM64-gcc" Linux
      build_anchor linux-arm64 "$mdir/bin/$MUSL_ARM64-g++" Linux "" "$mdir/bin/$MUSL_ARM64-strip"
      build_agent linux-arm64 "$mdir/bin/$MUSL_ARM64-g++" "$mdir/bin/$MUSL_ARM64-strip" ""
      ;;
    linux-armv7)
      mdir="$THIRD/$MUSL_ARMV7"
      build_mbedtls linux-armv7 "$mdir/bin/$MUSL_ARMV7-gcc" Linux
      build_anchor linux-armv7 "$mdir/bin/$MUSL_ARMV7-g++" Linux "" "$mdir/bin/$MUSL_ARMV7-strip"
      build_agent linux-armv7 "$mdir/bin/$MUSL_ARMV7-g++" "$mdir/bin/$MUSL_ARMV7-strip" ""
      ;;
    windows-amd64)
      if [ "$WIN_AMD64_MODE" = "none" ]; then
        win_amd64_hint
        continue
      fi
      case "$WIN_AMD64_MODE" in
        system)
          wcc=x86_64-w64-mingw32-gcc
          wcxx=x86_64-w64-mingw32-g++
          wstrip=x86_64-w64-mingw32-strip
          ;;
        llvm-mingw)
          export PATH="$LLVM_MINGW_DIR/bin:$PATH"
          wcc=x86_64-w64-mingw32-gcc
          wcxx=x86_64-w64-mingw32-g++
          wstrip=x86_64-w64-mingw32-strip
          ;;
      esac
      build_mbedtls windows-amd64 "$wcc" Windows
      build_anchor windows-amd64 "$wcxx" Windows .exe "$wstrip" \
        -lws2_32 -lbcrypt -ladvapi32 -liphlpapi
      build_agent windows-amd64 "$wcxx" "$wstrip" .exe \
        -lws2_32 -lbcrypt -ladvapi32 -liphlpapi
      ;;
    windows-arm64)
      if [ ! -x "$LLVM_MINGW_DIR/bin/aarch64-w64-mingw32-clang++" ]; then
        win_arm64_hint
        continue
      fi
      export PATH="$LLVM_MINGW_DIR/bin:$PATH"
      build_mbedtls windows-arm64 aarch64-w64-mingw32-clang Windows
      build_anchor windows-arm64 aarch64-w64-mingw32-clang++ Windows .exe aarch64-w64-mingw32-strip \
        -lws2_32 -lbcrypt -ladvapi32 -liphlpapi
      build_agent windows-arm64 aarch64-w64-mingw32-clang++ aarch64-w64-mingw32-strip .exe \
        -lws2_32 -lbcrypt -ladvapi32 -liphlpapi
      ;;
  esac
done

# 本机 bt_agent：显式 local-tools 时构建；构建全部目标时也顺带构建（本机窗口要用）
if [ "$NEED_LOCAL_TOOLS" -eq 1 ]; then
  build_local_agent
fi

SKIPPED=()
if [ "$WIN_AMD64_MODE" = "none" ]; then
  case " ${TARGETS[*]} " in
    *" windows-amd64 "*) SKIPPED+=("windows-amd64") ;;
  esac
fi
if ! [ -x "$LLVM_MINGW_DIR/bin/aarch64-w64-mingw32-clang++" ]; then
  case " ${TARGETS[*]} " in
    *" windows-arm64 "*) SKIPPED+=("windows-arm64") ;;
  esac
fi
if [ ${#SKIPPED[@]} -gt 0 ]; then
  printf '\n\033[33m[build] 本次未产出：%s\033[0m\n' "${SKIPPED[*]}"
  for t in "${SKIPPED[@]}"; do
    case "$t" in
      windows-amd64) win_amd64_hint ;;
      windows-arm64) win_arm64_hint ;;
    esac
  done
  printf '\033[36m[build]\033[0m 其余目标已正常产出；装好工具链后重跑 ./build.sh，只会补编缺的目标，已完成的目标自动跳过。\n\n'
fi

log "完成，产物在 $DIST"