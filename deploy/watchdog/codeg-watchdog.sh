#!/usr/bin/env bash
# codeg 看门狗（控制面）：检测 codeg 的 3080 /hello，异常时拉起 codeg.service。
#
# 为什么需要它：systemd 的 Restart=always 救不了 `systemctl stop` —— 人工 stop 后
# 没有 start 就会一直停着（2026-11-20 发生过一次）。只有外部看门狗能兜住。
#
# 为什么要连续失败 N 次才动手：codeg 在内存高压/GC 时偶发一次 3s 超时并不代表
# 服务死了，但一次 systemctl restart 会把所有在跑的 ACP 会话（pi/claude agent）
# 全部杀掉，用户侧就是「对话跑到一半断流、UI 停在 Prompting」。2026-11-21
# 之前单次失败即重启，一天内误杀过十余次在途任务。
#
# 可测试性：所有外部命令与路径都用环境变量注入，便于本地 mock 回测。
#   HEALTH_URL     - 健康探测地址（默认 http://127.0.0.1:3080/hello）
#   SERVICE        - 要拉起的服务名（默认 codeg.service）
#   MAINT_FLAG     - 维护 flag 路径（默认 /run/codeg-maintenance）
#   FAIL_FILE      - 连续失败计数文件（默认 /run/codeg-watchdog.fails）
#   FAIL_THRESHOLD - 连续失败多少次才重启（默认 3，约 90s）
#   TIMEOUT        - 单次探测超时秒数（默认 5）
#   CURL_BIN       - curl 路径（默认 curl）
#   SYSTEMCTL_BIN  - systemctl 路径（默认 systemctl）
#   LOGGER_BIN     - logger 路径（默认 logger）
#   DRY_RUN=1      - 只判定、不真正重启（回测用）
set -uo pipefail

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3080/hello}"
SERVICE="${SERVICE:-codeg.service}"
MAINT_FLAG="${MAINT_FLAG:-/run/codeg-maintenance}"
FAIL_FILE="${FAIL_FILE:-/run/codeg-watchdog.fails}"
FAIL_THRESHOLD="${FAIL_THRESHOLD:-3}"
CURL_BIN="${CURL_BIN:-curl}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
LOGGER_BIN="${LOGGER_BIN:-logger}"
TIMEOUT="${TIMEOUT:-5}"
DRY_RUN="${DRY_RUN:-0}"

TAG="codeg-watchdog"
log() { "$LOGGER_BIN" -t "$TAG" "$*" 2>/dev/null || echo "[$TAG] $*"; }

# 1) 维护窗口：人工升级/回滚时 touch 这个 flag，看门狗跳过，避免与人工操作打架。
if [ -e "$MAINT_FLAG" ]; then
  log "maintenance flag present, skip"
  exit 0
fi

# 2) 健康探测：-f 让 4xx/5xx 也判失败；超时防止卡死。
#    连接被拒绝等硬失败也一样计入连续次数——区分「偶发慢」与「真的挂了」。
if "$CURL_BIN" -fsS -m "$TIMEOUT" "$HEALTH_URL" >/dev/null 2>&1; then
  rm -f "$FAIL_FILE" 2>/dev/null || true
  exit 0
fi

# 3) 不健康：累计连续失败次数。未达阈值只记录，不动手。
fails=0
[ -f "$FAIL_FILE" ] && fails=$(cat "$FAIL_FILE" 2>/dev/null || echo 0)
case "$fails" in ''|*[!0-9]*) fails=0;; esac
fails=$((fails+1))
echo "$fails" > "$FAIL_FILE" 2>/dev/null || true

if [ "$fails" -lt "$FAIL_THRESHOLD" ]; then
  log "3080 unhealthy (${HEALTH_URL}), streak=$fails/$FAIL_THRESHOLD — 先观察，不重启"
  exit 0
fi

# 4) 连续失败达到阈值 → 拉起。DRY_RUN 下只记录不动手。
log "3080 unhealthy (${HEALTH_URL}), streak=$fails/$FAIL_THRESHOLD, restarting ${SERVICE}"
if [ "$DRY_RUN" = "1" ]; then
  log "DRY_RUN: would restart ${SERVICE}"
  exit 0
fi
if "$SYSTEMCTL_BIN" restart "$SERVICE"; then
  rm -f "$FAIL_FILE" 2>/dev/null || true
  log "restart ${SERVICE} OK"
else
  log "restart ${SERVICE} FAILED"
fi
