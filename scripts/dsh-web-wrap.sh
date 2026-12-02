#!/bin/sh
# 包一层 dsh web：记录每次退出的退出码/信号，便于排查"dsh-web 经常挂掉"
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LOG="$ROOT/data/logs/dsh-web-exit.log"
mkdir -p "$(dirname "$LOG")"
START=$(date -u +%FT%TZ)
dsh web
code=$?
printf '%s start=%s dsh web exited code=%s\n' "$(date -u +%FT%TZ)" "$START" "$code" >> "$LOG"
exit "$code"
