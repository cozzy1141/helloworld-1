#!/usr/bin/env bash
# 本地 dash（含任务历史/排队票据），用户级、仅回环、无认证。
#
# 线上 8765 是 root 容器里的旧 dash；这个实例在 8767 提供同一份快照，
# 额外包含 /api/tasks 与 queue 票据。浏览器/SSH 隧道指向 127.0.0.1:8767 即可。
set -u

BRIDGE="${BRIDGE_BIN:-$HOME/.local/bin/bridge}"
STATE="${BRIDGE_STATE_DIR:-$HOME/.local/state/bridge}"
PIDFILE="$STATE/dash-tasks.pid"
LOG="$STATE/dash-tasks.log"
LISTEN="${BRIDGE_DASH_TASKS_LISTEN:-127.0.0.1:8767}"
AUTH_FILE="${BRIDGE_DASH_AUTH_FILE:-$STATE/dash-tasks.auth}"

mkdir -p "$STATE"

alive() {
  [ -f "$PIDFILE" ] || return 1
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

case "${1:-start}" in
  --status|status)
    if alive; then
      echo "running pid=$(cat "$PIDFILE") listen=$LISTEN"
      if [ -s "$AUTH_FILE" ]; then
        curl -fsS -u "$(cat "$AUTH_FILE")" "http://$LISTEN/api/tasks?n=1" >/dev/null 2>&1 && echo "api=ok" || echo "api=fail"
      else
        curl -fsS "http://$LISTEN/api/tasks?n=1" >/dev/null 2>&1 && echo "api=ok" || echo "api=fail"
      fi
      exit 0
    fi
    echo "stopped"
    exit 1 ;;
  --stop|stop)
    if alive; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
      rm -f "$PIDFILE"
      echo "stopped"
    else
      echo "not running"
    fi
    exit 0 ;;
esac

if alive; then
  exit 0
fi
DASH_AUTH=()
[ -s "$AUTH_FILE" ] && DASH_AUTH=(-auth "$(cat "$AUTH_FILE")")
setsid nohup "$BRIDGE" dash -listen "$LISTEN" -interval 5 -procs 8 \
  -tasks "$STATE/tasks.jsonl" -exec-queue "$STATE/exec-queue.json" \
  -events-file "$STATE/sessions.jsonl" \
  -relay-control "$STATE/relay-control.json" -relay-status "$STATE/relay-status.json" \
  "${DASH_AUTH[@]}" >>"$LOG" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$PIDFILE"
sleep 1
if kill -0 "$pid" 2>/dev/null; then
  echo "$(date -Is) started pid=$pid listen=$LISTEN" >>"$LOG"
else
  echo "$(date -Is) failed to start (see log)" >>"$LOG"
  rm -f "$PIDFILE"
  exit 1
fi
