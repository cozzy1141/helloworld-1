#!/usr/bin/env bash
# Idempotent installer for the collect-dash cron wiring (deploy/cron/bridge-collect-dash.cron).
#
# Usage:
#   sudo bash deploy/collect-dash-cron/install.sh --enable
#   sudo bash deploy/collect-dash-cron/install.sh --status
#   sudo bash deploy/collect-dash-cron/install.sh --disable
#   sudo bash deploy/collect-dash-cron/install.sh --enable --cron-dir DIR --log FILE  # tests/staging
#
# Only the managed file <cron-dir>/bridge-collect-dash is touched. Re-running
# --enable overwrites that file with the checked-in content (no duplicate line).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
NAME=bridge-collect-dash
SRC="$HERE/../cron/bridge-collect-dash.cron"
CRON_DIR=/etc/cron.d
LOG=/home/collin/.local/state/bridge/collect-dash.cron.log
ACTION=""

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --enable) ACTION=enable ;;
    --disable) ACTION=disable ;;
    --status) ACTION=status ;;
    --uninstall) ACTION=disable ;;
    --cron-dir) CRON_DIR=${2:?--cron-dir 需要目录}; shift ;;
    --cron-dir=*) CRON_DIR=${1#*=} ;;
    --log) LOG=${2:?--log 需要文件}; shift ;;
    --log=*) LOG=${1#*=} ;;
    --source) SRC=${2:?--source 需要文件}; shift ;;
    --source=*) SRC=${1#*=} ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

[ -n "$ACTION" ] || { usage >&2; exit 2; }
[ -r "$SRC" ] || { echo "找不到 cron 源文件: $SRC" >&2; exit 1; }

need_root_for_default_dir() {
  if [ "$CRON_DIR" = /etc/cron.d ] && [ "$(id -u)" != 0 ]; then
    echo "写入 $CRON_DIR 需要 root；或用 --cron-dir 指向可写目录。" >&2
    exit 1
  fi
}

command_line() {
  grep -vE '^[[:space:]]*(#|$|[A-Za-z_]+=)' "$SRC" | tail -n 1
}

case "$ACTION" in
  enable)
    need_root_for_default_dir
    install -d -m 0755 "$CRON_DIR"
    install -m 0644 "$SRC" "$CRON_DIR/$NAME"
    if [ ! -e "$LOG" ]; then
      mkdir -p "$(dirname "$LOG")"
      : >"$LOG"
    fi
    echo "已安装（幂等覆盖，不会重复）：$CRON_DIR/$NAME"
    command_line
    echo "日志：$LOG"
    ;;
  disable)
    need_root_for_default_dir
    rm -f "$CRON_DIR/$NAME"
    echo "已移除：$CRON_DIR/$NAME（日志保留：$LOG）"
    ;;
  status)
    echo "== cron =="
    if [ -f "$CRON_DIR/$NAME" ]; then
      if cmp -s "$SRC" "$CRON_DIR/$NAME"; then
        echo "installed: $CRON_DIR/$NAME (与仓库源一致)"
      else
        echo "drift: $CRON_DIR/$NAME 与仓库源不一致（重跑 --enable 覆盖）"
      fi
      command_line
    else
      echo "not installed: $CRON_DIR/$NAME"
    fi
    echo "== log =="
    if [ -f "$LOG" ]; then
      ls -l "$LOG"
      tail -n 3 "$LOG" || true
    else
      echo "(无日志：$LOG)"
    fi
    ;;
esac
