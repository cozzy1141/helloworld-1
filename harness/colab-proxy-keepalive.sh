#!/bin/bash
# 稳定入口代理（方案 A）的 cron 看护：不在就拉起。
#
# 与 harness/keepalive.sh 同款：flock 防重入、setsid 脱离 cgroup、子进程 9>&-。
# 上线前先手动启动一次，确认 backends.json 已改到 127.0.0.1:19000，再加 cron。
set -u
umask 077
ROOT=$(cd "$(dirname "$0")/.." && pwd)
STATE="$HOME/.local/state/colab-lab"
LOG_DIR="$STATE/logs"
LOG="$LOG_DIR/colab-proxy.out"
mkdir -p "$STATE" "$LOG_DIR"; chmod 700 "$STATE" "$LOG_DIR" 2>/dev/null || true
exec 9>"$STATE/colab-proxy-keepalive.lock"
flock -n 9 || exit 0

if pgrep -f "[c]olab_proxy.py --listen 127.0.0.1:19000" >/dev/null; then
  exec 9>&-
  exit 0
fi

echo "$(date '+%F %T') colab proxy down -> start" >>"$STATE/keepalive.log"
(
  cd "$ROOT" || exit 1
  exec setsid nohup python3 -I harness/colab_proxy.py \
    --listen 127.0.0.1:19000 \
    --control "$STATE/colab-proxy.json" \
    --status "$STATE/colab-proxy-status.json" \
    --upstream colab-a=127.0.0.1:19002 \
    --upstream colab-b=127.0.0.1:19003 \
    --upstream colab-c=127.0.0.1:19004 \
    --upstream colab-d=127.0.0.1:19005 \
    --upstream colab-e=127.0.0.1:19006 \
    --upstream colab-f=127.0.0.1:19007 \
    --default-target colab-a \
    --log-dir "$LOG_DIR" --log-no-console \
    >>"$LOG" 2>&1 </dev/null
) 9>&- &
exec 9>&-
exit 0
