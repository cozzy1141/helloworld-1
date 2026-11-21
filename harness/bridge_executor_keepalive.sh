#!/bin/bash
# Colab bridge 执行端看门狗：provider 不在就拉起（cron 每分钟）。
# 与 deploy/offload-keepalive.sh 同款：flock 防重入、pidfile 判活、setsid 脱离会话。
# provider 自己写 pid，避免把包装 shell 的 $! 当成 python 进程。
set -u
REPO=/home/collin/colab-lab
STATE="$HOME/.local/state/colab-lab/bridge-executor"
PIDFILE="$STATE/provider.pid"
LOG="$STATE/keepalive.log"

mkdir -p "$STATE"
exec 9>"$STATE/keepalive.lock"
flock -n 9 || exit 0

pid=$(cat "$PIDFILE" 2>/dev/null || true)
if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
  exit 0
fi

cd "$REPO" || exit 1
setsid nohup python3 harness/bridge_executor.py \
  --account primary --accelerator T4 --name colab \
  >> "$STATE/provider.out" 2>&1 < /dev/null &
echo "$(date '+%F %T') started provider pid=$!" >> "$LOG"
