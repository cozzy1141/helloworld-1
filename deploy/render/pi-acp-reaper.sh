#!/usr/bin/env bash
# pi-acp-reaper —— 回收孤儿 pi-acp 会话进程
#
# 背景：bridge 把 pi 计算卸到了远端容器，但每个会话在本地仍有一个 pi-acp
#       转发进程。会话正常结束或远端 WS 断连后，pi-acp 常常不退出，变成
#       无子进程的孤儿，累积吃内存（本次内存爆炸的根因）。
#
# 判定（保守，宁可漏杀不可误杀）：
#   - 目标进程命令行必须匹配 pi-acp
#   - 运行超过 MIN_AGE 秒（避免误杀刚启动、还没 fork shim 的）
#   - 没有任何存活子进程（活跃会话的 pi-acp 一定挂着 bridge shim 子进程）
#   - 排除脚本自身
#   - 可选：BRIDGE_REAPER_PROTECT_PIDS 里的 PID 永不回收（逗号分隔）
set -u

MIN_AGE="${PI_REAPER_MIN_AGE:-180}"          # 宽限期，默认3分钟
LOG="/home/collin/.local/state/ecs-router/reaper.log"
PROTECT="${BRIDGE_REAPER_PROTECT_PIDS:-}"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

mkdir -p "$(dirname "$LOG")"
log(){ printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }

me=$$
reaped=0
scanned=0

# 用完整路径匹配，避免误伤；pgrep -f 结果排除自身
for pid in $(ps -eo pid=,args= 2>/dev/null | awk '/node .*npm-global\/bin\/pi-acp$/ {print $1}'); do
  [ "$pid" = "$me" ] && continue
  et=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$et" ] || continue
  [ "$et" -ge "$MIN_AGE" ] || continue

  # 存活子进程数（排除 zombie）
  live_kids=$(ps --ppid "$pid" -o stat= 2>/dev/null | awk '$0 !~ /^Z/ {n++} END{print n+0}')
  [ "$live_kids" -eq 0 ] || continue

  # 保护名单
  skip=0
  IFS=',' read -ra PL <<< "$PROTECT"
  for p in "${PL[@]}"; do [ "$p" = "$pid" ] && skip=1; done
  [ "$skip" = "1" ] && continue

  cmd=$(ps -o args= -p "$pid" 2>/dev/null | cut -c1-90)
  scanned=$((scanned+1))
  if [ "$DRY" = "1" ]; then
    log "DRY-RUN would-reap pid=$pid et=${et}s kids=0 | $cmd"
  else
    kill -TERM "$pid" 2>/dev/null || true
    sleep 1
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    log "REAPED pid=$pid et=${et}s | $cmd"
    reaped=$((reaped+1))
  fi
done

if [ "$DRY" = "1" ]; then
  log "DRY-RUN done candidates=$scanned"
  echo "DRY-RUN candidates=$scanned (see $LOG)"
else
  log "DONE reaped=$reaped"
  echo "REAPED=$reaped"
fi
