#!/usr/bin/env bash
# colab-lab 容器入口：把参数原样交给统一入口 `python3 -m harness`。
# 默认跑 admin 后台（见 Dockerfile CMD）；`docker run` 后面的命令会替换 CMD，
# 也可以直接跑别的工具，例如：docker run ... colab-lab env-report。
set -euo pipefail
cd /app
if [ "$#" -eq 0 ]; then
  set -- admin --host 0.0.0.0 --port 8790
fi

# Kaggle 控制器自启固化在容器内（2026-12-20）：重建容器/重启宿主后不再依赖
# 手工在宿主机 crontab 里 docker exec。默认 auto：只在 admin 且租约文件存在时
# 启动（没有 Kaggle 卷的普通部署不会多跑进程）；COLAB_LAB_KAGGLE_AUTOSTART=1/0
# 可强制开关。loop 自带单实例锁，宿主机遗留 cron 同时存在也不会双拉控制器。
KAGGLE_AUTOSTART_MODE="${COLAB_LAB_KAGGLE_AUTOSTART:-auto}"
KAGGLE_LEASE_FILE="${KAGGLE_LEASE_FILE:-$HOME/.config/bridge/kaggle-lease.json}"
START_KAGGLE_AUTOSTART=0
case "$KAGGLE_AUTOSTART_MODE" in
  1|true|yes|on) START_KAGGLE_AUTOSTART=1 ;;
  0|false|no|off) START_KAGGLE_AUTOSTART=0 ;;
  auto)
    if [ -e "$KAGGLE_LEASE_FILE" ]; then START_KAGGLE_AUTOSTART=1; fi
    ;;
esac
if [ "$START_KAGGLE_AUTOSTART" = 1 ] && [ "${1:-}" = "admin" ]; then
  STATE_DIR="${COLAB_LAB_STATE:-$HOME/.local/state/colab-lab}"
  mkdir -p "$STATE_DIR/logs"
  chmod 700 "$STATE_DIR" "$STATE_DIR/logs" 2>/dev/null || true
  nohup python3 -m harness kaggle-autostart --loop \
      --root /app \
      --lease-file "$KAGGLE_LEASE_FILE" \
      --state-dir "$STATE_DIR" \
      --log "$STATE_DIR/logs/kaggle-controller.log" \
      --interval "${KAGGLE_AUTOSTART_INTERVAL_S:-60}" \
      >>"$STATE_DIR/logs/kaggle-autostart.out" 2>&1 </dev/null &
fi

exec python3 -m harness "$@"
