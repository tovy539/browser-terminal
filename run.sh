#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
source "${ROOT}/scripts/lib.sh"

RUN_DIR="${ROOT}/.run"
PID_FILE="${RUN_DIR}/server.pid"
LOG_FILE="${RUN_DIR}/server.log"
DEV_PID_FILE="${RUN_DIR}/dev.pid"
DEV_LOG_FILE="${RUN_DIR}/dev.log"

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-3000}"
VITE_PORT="${VITE_PORT:-5173}"
HTTPS="${HTTPS:-1}"
TLS_KEY="${TLS_KEY:-${ROOT}/certs/server.key}"
TLS_CERT="${TLS_CERT:-${ROOT}/certs/server.crt}"
ACCESS_PASSWORD_FILE="${ACCESS_PASSWORD_FILE:-${ROOT}/.access_password}"
# 默认开启 2FA；设置 DISABLE_2FA=1 后登录只校验密码
DISABLE_2FA="${DISABLE_2FA:-0}"
export DISABLE_2FA

ensure_access_password() {
  if [[ -n "${ACCESS_PASSWORD:-}" ]]; then
    export ACCESS_PASSWORD
    return
  fi
  if [[ -f "${ACCESS_PASSWORD_FILE}" ]]; then
    ACCESS_PASSWORD="$(tr -d '\n\r' < "${ACCESS_PASSWORD_FILE}")"
    export ACCESS_PASSWORD
    return
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    echo "Set ACCESS_PASSWORD or create ${ACCESS_PASSWORD_FILE}"
    exit 1
  fi
  ACCESS_PASSWORD="$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 12)"
  printf '%s' "${ACCESS_PASSWORD}" >"${ACCESS_PASSWORD_FILE}"
  chmod 600 "${ACCESS_PASSWORD_FILE}"
  export ACCESS_PASSWORD
  echo "已生成访问密码，保存在 ${ACCESS_PASSWORD_FILE}"
  echo "访问密码: ${ACCESS_PASSWORD}"
}

ensure_tls_certs() {
  if [[ "${HTTPS}" == "0" ]]; then
    return
  fi
  if [[ -f "${TLS_CERT}" && -f "${TLS_KEY}" ]]; then
    return
  fi
  echo "TLS certificate not found, generating..."
  "${ROOT}/scripts/gen-cert.sh"
}


cd "${ROOT}"

mkdir -p "${RUN_DIR}"

# ---------------------------------------------------------------------------
# 进程 / 端口探测
#
# 以前只看 .run/server.pid，一旦这个文件丢了（手工启动过、清过 .run、
# 上次启动失败留下死 pid、pid 被系统复用……）就会出现：
#   "Service is not running."      ← 其实老服务还占着端口
#   "Starting ..." → 新实例 EADDRINUSE 直接崩
#   "Started (PID xxx)"            ← 被"老服务"的 HTTP 响应骗了，误报成功
# 现在改成三路探测（pid 文件 / 端口占用者 / 命令行扫描），一律以
# "端口到底被谁监听着"为准；启动后也必须确认端口是这次新起的进程在听。
# ---------------------------------------------------------------------------

pid_alive() {
  [[ -n "${1:-}" && "${1:-0}" != "0" ]] && kill -0 "${1}" 2>/dev/null
}

proc_cmdline() {
  local pid="$1"
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    tr '\0' ' ' <"/proc/${pid}/cmdline" 2>/dev/null || true
  else
    ps -o args= -p "${pid}" 2>/dev/null || true
  fi
}

proc_cwd() {
  readlink "/proc/${1}/cwd" 2>/dev/null || true
}

proc_exe() {
  readlink "/proc/${1}/exe" 2>/dev/null || true
}

# 启动链是 npm/npx -> sh -> node(.bin/tsx) -> 真实服务进程，这里只认
# node 系可执行文件；避免把命令行里恰好含 "server/index.ts" 的普通 shell 当成服务
is_node_like() {
  local exe
  exe="$(proc_exe "${1}")"
  [[ -z "${exe}" ]] && return 0  # 非 Linux（读不到 /proc）：不做这层限制
  case "$(basename "${exe}")" in
    node | nodejs | npm | npx | env | setsid) return 0 ;;
    *) return 1 ;;
  esac
}

proc_pgid() {
  ps -o pgid= -p "${1}" 2>/dev/null | tr -d ' '
}

# 监听某端口的进程 PID（ss 优先，退回 lsof）
port_owner_pids() {
  local port="$1" out=""
  if command -v ss >/dev/null 2>&1; then
    out="$(ss -ltnp 2>/dev/null | awk -v p=":${port}" '$4 ~ p"$" {print}' \
      | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true)"
  fi
  if [[ -z "${out}" ]] && command -v lsof >/dev/null 2>&1; then
    out="$(lsof -nP -iTCP:"${port}" -sTCP:LISTEN -t 2>/dev/null | sort -u || true)"
  fi
  printf '%s\n' "${out}" | sed '/^$/d'
}

port_in_use() {
  [[ -n "$(port_owner_pids "${1}")" ]]
}

# 是不是"本目录的终端服务"：命令行 + 工作目录双重确认，
# 避免 PID 被复用后把无关进程当成服务（老版本会直接 kill 掉它）
is_our_server() {
  local pid="$1" cmd cwd
  pid_alive "${pid}" || return 1
  is_node_like "${pid}" || return 1
  cmd="$(proc_cmdline "${pid}")"
  [[ "${cmd}" == *"server/index.ts"* ]] || return 1
  cwd="$(proc_cwd "${pid}")"
  [[ -z "${cwd}" || "${cwd}" == "${ROOT}" ]] || return 1
  return 0
}

is_our_dev() {
  local pid="$1" cmd cwd
  pid_alive "${pid}" || return 1
  is_node_like "${pid}" || return 1
  cmd="$(proc_cmdline "${pid}")"
  [[ "${cmd}" == *"concurrently"* || "${cmd}" == *"run dev"* ]] || return 1
  cwd="$(proc_cwd "${pid}")"
  [[ -z "${cwd}" || "${cwd}" == "${ROOT}" ]] || return 1
  return 0
}

# 正在跑的生产实例：pid 文件 ∪ 端口占用者（都经过命令行校验）
find_server_pids() {
  local pid
  local -a found=()
  if [[ -f "${PID_FILE}" ]]; then
    pid="$(cat "${PID_FILE}" 2>/dev/null || true)"
    is_our_server "${pid}" && found+=("${pid}")
  fi
  # 只看"监听这个端口的进程"：同一份代码目录里可能同时跑着别的端口的实例，
  # 那些不该被 PORT=xxxx stop 误伤
  for pid in $(port_owner_pids "${PORT}"); do
    is_our_server "${pid}" && found+=("${pid}")
  done
  select_group_leaders "${found[@]:-}"
}

# 同一实例会命中多个进程（npm 外壳、tsx 转发、真正监听的 node）：
# 按进程组收敛成一个代表，输出和操作都只针对实例本身
select_group_leaders() {
  local pid pgid
  local -a out=()
  local seen=" "
  for pid in "$@"; do
    pid_alive "${pid}" || continue
    pgid="$(proc_pgid "${pid}")"
    [[ -n "${pgid}" ]] || pgid="${pid}"
    [[ "${seen}" == *" ${pgid} "* ]] && continue
    seen="${seen}${pgid} "
    # 优先用组首（setsid 启动的实例，组首就是启动外壳），它挂着整棵进程树
    if is_our_server "${pgid}" || is_our_dev "${pgid}"; then
      out+=("${pgid}")
    else
      out+=("${pid}")
    fi
  done
  if [[ "${#out[@]}" -gt 0 ]]; then
    printf '%s\n' "${out[@]}" | sort -un
  fi
}

find_dev_pids() {
  local pid
  local -a found=()
  if [[ -f "${DEV_PID_FILE}" ]]; then
    pid="$(cat "${DEV_PID_FILE}" 2>/dev/null || true)"
    is_our_dev "${pid}" && found+=("${pid}")
  fi
  select_group_leaders "${found[@]:-}"
}

is_running() { [[ -n "$(find_server_pids)" ]]; }
is_dev_running() { [[ -n "$(find_dev_pids)" ]]; }

# 递归终止进程及其全部后代（进程组杀不掉时的兜底）
kill_process_tree() {
  local pid="$1"
  local child
  for child in $(ps -o pid= --ppid "${pid}" 2>/dev/null); do
    kill_process_tree "${child}"
  done
  kill "${pid}" 2>/dev/null || true
}

# 停掉给定 pid 所在的实例：先整组 TERM（setsid 启动的实例整组一起退），
# 再补树杀，等进程真正消失，顽固的升级为 KILL。
# 组号等于当前 shell 的组时只按树杀，避免把脚本自己带走。
stop_instances() {
  local mypgid seen_groups=" " seen_pids=" "
  local pid pgid

  mypgid="$(proc_pgid $$)"

  for pid in "$@"; do
    pid_alive "${pid}" || continue
    [[ "${seen_pids}" == *" ${pid} "* ]] && continue
    seen_pids="${seen_pids}${pid} "

    pgid="$(proc_pgid "${pid}")"
    [[ -n "${pgid}" ]] || pgid="${pid}"
    if [[ "${seen_groups}" == *" ${pgid} "* ]]; then
      continue
    fi
    seen_groups="${seen_groups}${pgid} "

    echo "Stopping service (PID ${pid}, process group ${pgid})..."
    if [[ "${pgid}" =~ ^[0-9]+$ && "${pgid}" != "${mypgid}" ]]; then
      kill -TERM -- "-${pgid}" 2>/dev/null || true
    fi
    kill_process_tree "${pid}"
  done

  # 等进程退干净（最多 10 秒）
  local i
  for ((i = 0; i < 50; i++)); do
    local alive=0
    for pid in "$@"; do
      pid_alive "${pid}" && alive=1 && break
    done
    [[ "${alive}" -eq 0 ]] && break
    sleep 0.2
  done

  # 还没退：整组 KILL
  for pgid in ${seen_groups}; do
    [[ "${pgid}" =~ ^[0-9]+$ && "${pgid}" != "${mypgid}" ]] || continue
    kill -KILL -- "-${pgid}" 2>/dev/null || true
  done
  for pid in "$@"; do
    pid_alive "${pid}" && kill -KILL "${pid}" 2>/dev/null || true
  done
}

# 端口被谁占着的一句话描述（给报错用）
describe_port_owner() {
  local pid cmd
  for pid in $(port_owner_pids "${1}"); do
    cmd="$(proc_cmdline "${pid}")"
    cmd="${cmd% }"
    printf 'PID %s: %.100s\n' "${pid}" "${cmd:-（读不到命令行）}"
  done
}

ensure_runtime_deps() {
  if [[ ! -d "${ROOT}/node_modules" ]]; then
    echo "Missing node_modules. Run: ./build.sh  (or npm install)"
    exit 1
  fi
}

require_prod_build() {
  if [[ ! -f "${ROOT}/dist/client/index.html" ]]; then
    echo "Production build not found. Run first: ./build.sh"
    exit 1
  fi
}

http_ok() {
  local port="$1"
  local scheme="https"
  [[ "${HTTPS}" == "0" ]] && scheme="http"
  curl -sk -o /dev/null --max-time 2 "${scheme}://127.0.0.1:${port}/" 2>/dev/null
}

# 启动是否真的成功：进程还活着 + 端口确实由这次启动的进程组监听 + HTTP 能响应。
# 只等 HTTP 会被"上一个还没死的实例"骗到，从而误报 Started。
wait_for_ready() {
  local pid="$1" tries="${2:-80}"
  local pgid i owner ok
  pgid="$(proc_pgid "${pid}")"
  for ((i = 0; i < tries; i++)); do
    if ! pid_alive "${pid}"; then
      return 1
    fi
    ok=0
    for owner in $(port_owner_pids "${PORT}"); do
      if [[ -n "${pgid}" && "$(proc_pgid "${owner}")" == "${pgid}" ]]; then
        ok=1
        break
      fi
    done
    if [[ "${ok}" -eq 1 ]] && http_ok "${PORT}"; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

wait_for_port_free() {
  local port="$1" tries="${2:-40}"
  local i
  for ((i = 0; i < tries; i++)); do
    if ! port_in_use "${port}"; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

# 启动前的端口检查：自己的实例→顺带修好 pid 文件；别人的进程→直接说清楚
# 返回 0 = 端口空闲可以启动；1 = 已有实例在跑；2 = 被别的进程占用
check_port_before_start() {
  local owners pid cmd pgid
  owners="$(port_owner_pids "${PORT}")"
  [[ -z "${owners}" ]] && return 0

  for pid in ${owners}; do
    if is_our_server "${pid}"; then
      pgid="$(proc_pgid "${pid}")"
      if [[ -n "${pgid}" ]] && is_our_server "${pgid}"; then
        pid="${pgid}"
      fi
      echo "${pid}" >"${PID_FILE}"
      echo "Service already running on port ${PORT} (PID ${pid}); ${PID_FILE} was out of date and has been fixed."
      return 1
    fi
  done

  echo "Port ${PORT} is already in use by another process:"
  describe_port_owner "${PORT}" | sed 's/^/  /'
  echo "Stop it first, or use another port: PORT=xxxx ./run.sh start"
  return 2
}

# 启动失败时把日志尾巴打出来，并针对最常见的 EADDRINUSE 给出提示
report_start_failure() {
  echo "Failed to start on ${HOST}:${PORT}. Log: ${LOG_FILE}"
  if [[ -f "${LOG_FILE}" ]] && tail -n 40 "${LOG_FILE}" | grep -q "EADDRINUSE"; then
    echo "  Cause: port ${PORT} was taken by another process while starting."
    echo "  Now listening:"
    describe_port_owner "${PORT}" | sed 's/^/    /'
  fi
  echo "  Last log lines:"
  tail -n 15 "${LOG_FILE}" 2>/dev/null | sed 's/^/    /'
}

cmd_start() {
  local mode="${1:-prod}"

  if [[ "${mode}" == "dev" ]]; then
    cmd_dev_start
    return
  fi

  local state=0
  check_port_before_start || state=$?
  if [[ "${state}" -eq 1 ]]; then
    print_http_urls "${PORT}" "Open"
    exit 0
  elif [[ "${state}" -eq 2 ]]; then
    exit 1
  fi

  ensure_runtime_deps
  require_prod_build
  ensure_tls_certs
  ensure_access_password

  echo "Starting production server on ${HOST}:${PORT} (HTTPS=${HTTPS})..."
  nohup setsid env NODE_ENV=production \
    HOST="${HOST}" PORT="${PORT}" HTTPS="${HTTPS}" \
    TLS_KEY="${TLS_KEY}" TLS_CERT="${TLS_CERT}" \
    ACCESS_PASSWORD="${ACCESS_PASSWORD}" \
    npx tsx server/index.ts >>"${LOG_FILE}" 2>&1 &
  local pid=$!
  echo "${pid}" >"${PID_FILE}"
  sleep 0.5

  if ! pid_alive "${pid}"; then
    report_start_failure
    rm -f "${PID_FILE}"
    exit 1
  fi

  if wait_for_ready "${pid}"; then
    echo "Started (PID ${pid}). Log: ${LOG_FILE}"
  else
    if pid_alive "${pid}"; then
      echo "PID ${pid} is alive but is not serving port ${PORT} yet."
      echo "Log: ${LOG_FILE}"
    else
      report_start_failure
      rm -f "${PID_FILE}"
      exit 1
    fi
  fi
  print_http_urls "${PORT}" "Open"
}

cmd_dev_start() {
  if is_dev_running; then
    echo "Dev service already running (PID $(cat "${DEV_PID_FILE}" 2>/dev/null || echo '?'))."
    exit 0
  fi
  if is_running; then
    echo "Production service is running. Stop it first: ./run.sh stop"
    exit 1
  fi

  local port
  for port in "${VITE_PORT}" "${PORT}"; do
    if port_in_use "${port}"; then
      echo "Port ${port} is already in use by another process:"
      describe_port_owner "${port}" | sed 's/^/  /'
      exit 1
    fi
  done

  ensure_runtime_deps
  ensure_tls_certs
  ensure_access_password

  echo "Starting dev (Vite :${VITE_PORT} + API/WS :${PORT}, HTTPS=${HTTPS}) on ${HOST}..."
  nohup setsid env HOST="${HOST}" PORT="${PORT}" HTTPS="${HTTPS}" \
    TLS_KEY="${TLS_KEY}" TLS_CERT="${TLS_CERT}" VITE_PORT="${VITE_PORT}" \
    ACCESS_PASSWORD="${ACCESS_PASSWORD}" \
    npm run dev >>"${DEV_LOG_FILE}" 2>&1 &
  local pid=$!
  echo "${pid}" >"${DEV_PID_FILE}"
  sleep 1

  if is_dev_running; then
    echo "Dev started (PID ${pid}). Log: ${DEV_LOG_FILE}"
    print_http_urls "${VITE_PORT}" "Frontend"
    echo "WebSocket/backend port: ${PORT}"
    print_http_urls "${PORT}" "Backend (HTTP/WS)"
  else
    echo "Failed to start dev. See ${DEV_LOG_FILE}"
    tail -n 15 "${DEV_LOG_FILE}" 2>/dev/null | sed 's/^/  /'
    rm -f "${DEV_PID_FILE}"
    exit 1
  fi
}

cmd_stop() {
  local stopped=0
  local -a pids=()

  if [[ -f "${DEV_PID_FILE}" ]] || is_dev_running; then
    # shellcheck disable=SC2207
    pids=($(find_dev_pids))
    if [[ "${#pids[@]}" -gt 0 ]]; then
      stop_instances "${pids[@]}"
      wait_for_port_free "${VITE_PORT}" 20 || true
      wait_for_port_free "${PORT}" 20 || true
      rm -f "${DEV_PID_FILE}"
      stopped=1
    fi
  fi

  # shellcheck disable=SC2207
  pids=($(find_server_pids))
  if [[ "${#pids[@]}" -gt 0 ]]; then
    stop_instances "${pids[@]}"
    if ! wait_for_port_free "${PORT}" 40; then
      echo "Port ${PORT} is still in use after stopping:"
      describe_port_owner "${PORT}" | sed 's/^/  /'
      rm -f "${PID_FILE}"
      exit 1
    fi
    rm -f "${PID_FILE}"
    stopped=1
  else
    rm -f "${PID_FILE}"
  fi

  if [[ "${stopped}" -eq 0 ]]; then
    # pid 文件没了但端口还占着：说清楚是谁，而不是一句 "not running"
    if port_in_use "${PORT}"; then
      echo "Service is not tracked by ${PID_FILE}, but port ${PORT} is in use by:"
      describe_port_owner "${PORT}" | sed 's/^/  /'
      echo "Nothing was stopped (that process is not this checkout's server)."
      exit 1
    fi
    echo "Service is not running."
  else
    echo "Stopped."
  fi
}

cmd_restart() {
  local mode="${1:-prod}"
  cmd_stop
  # stop 之后端口必须真的空了；还被别人占着就别再起一个注定 EADDRINUSE 的实例
  if port_in_use "${PORT}"; then
    echo "Port ${PORT} is still in use, refusing to start:"
    describe_port_owner "${PORT}" | sed 's/^/  /'
    exit 1
  fi
  cmd_start "${mode}"
}

cmd_status() {
  local -a pids=()
  # shellcheck disable=SC2207
  pids=($(find_server_pids))
  if [[ "${#pids[@]}" -gt 0 ]]; then
    local pid pgid
    pid="${pids[0]}"
    pgid="$(proc_pgid "${pid}")"
    echo "Production: running (PID ${pid}, ${HOST}:${PORT})"
    # pid 文件过期时顺手修正，下次 stop/restart 就不用再猜
    if [[ -n "${pgid}" ]] && is_our_server "${pgid}"; then
      echo "${pgid}" >"${PID_FILE}"
    else
      echo "${pid}" >"${PID_FILE}"
    fi
    if [[ "${#pids[@]}" -gt 1 ]]; then
      echo "  (detected ${#pids[@]} server processes: ${pids[*]})"
    fi
    print_http_urls "${PORT}" "URLs"
    return
  fi

  # shellcheck disable=SC2207
  pids=($(find_dev_pids))
  if [[ "${#pids[@]}" -gt 0 ]]; then
    echo "Dev: running (PID ${pids[0]}, Vite :${VITE_PORT}, WS :${PORT})"
    print_http_urls "${VITE_PORT}" "Frontend"
    return
  fi

  if port_in_use "${PORT}"; then
    echo "Not running (but port ${PORT} is in use by another process):"
    describe_port_owner "${PORT}" | sed 's/^/  /'
    exit 1
  fi
  echo "Not running."
  exit 1
}

cmd_qr() {
  cd "${ROOT}"
  if [[ ! -x "${ROOT}/node_modules/.bin/tsx" ]]; then
    echo "Dependencies not installed; run: npm install" >&2
    exit 1
  fi
  "${ROOT}/node_modules/.bin/tsx" "${ROOT}/scripts/2fa-qr.ts"
}

usage() {
  cat <<EOF
Usage: $(basename "$0") <command> [options]

Commands:
  start [prod|dev]   Start service (prod requires ./build.sh first)
  stop               Stop prod or dev service
  restart [prod|dev] Restart service
  status             Show running state and access URLs
  qr, 2fa-qr         Print current 2FA otpauth URI and terminal QR code

Environment:
  HOST        Bind address (default: 0.0.0.0)
  PORT        Backend port (default: 3000)
  VITE_PORT   Dev frontend port (default: 5173)
  HTTPS       1 = TLS (default), 0 = plain HTTP/WS
  TLS_KEY     Private key path (default: certs/server.key)
  TLS_CERT    Certificate path (default: certs/server.crt)
  DISABLE_2FA 1 = disable 2FA, password-only login (default: 0)

Examples:
  ./build.sh && ./run.sh start
  ./run.sh start dev
  HTTPS=0 ./run.sh start          # 不使用 HTTPS
  ./scripts/gen-cert.sh           # IP 变化后重新生成证书
  HOST=0.0.0.0 PORT=8080 ./run.sh restart
  ./run.sh qr                    # 打印 2FA 二维码（用验证器扫码）
  DISABLE_2FA=1 ./run.sh restart # 临时关闭 2FA，只校验密码
EOF
}

main() {
  local cmd="${1:-}"
  shift || true

  case "${cmd}" in
    start)
      cmd_start "${1:-prod}"
      ;;
    stop)
      cmd_stop
      ;;
    restart)
      cmd_restart "${1:-prod}"
      ;;
    status)
      cmd_status
      ;;
    qr|2fa-qr)
      cmd_qr
      ;;
    -h|--help|help|"")
      usage
      [[ -z "${cmd}" ]] && exit 1
      ;;
    *)
      echo "Unknown command: ${cmd}"
      usage
      exit 1
      ;;
  esac
}

main "$@"
