#!/bin/bash
# 保持 Claude offload 的 MCP stdio 隧道常驻：
#   控制面 codeg-mcp-relay (:18990) + 控制面 -> 执行端 SSH -R (:18991)
# 由 cron（cron.service，独立于 codeg.service）每分钟拉起，codeg 重启不会带走。
set -u
STATE=/home/collin/.local/state/bridge
mkdir -p "$STATE"
LOCK="$STATE/offload-keepalive.lock"
exec 9>"$LOCK"
flock -n 9 || exit 0
LOG="$STATE/offload-keepalive.log"
log() { printf '%s %s\n' "$(date -Is)" "$*" >> "$LOG"; }

pid_alive() { # pidfile pattern
  local pf=$1 pat=$2 p
  [ -s "$pf" ] || return 1
  p=$(cat "$pf" 2>/dev/null) || return 1
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null || return 1
  tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q -- "$pat" || return 1
  return 0
}

if ! pid_alive "$STATE/mcp-relay.pid" 'codeg-mcp-relay'; then
  nohup /home/collin/.local/bin/codeg-mcp-relay \
    >> "$STATE/mcp-relay.stdout" 2>&1 < /dev/null 9>&- &
  echo $! > "$STATE/mcp-relay.pid"
  log "started relay pid=$!"
fi

if ! pid_alive "$STATE/mcp-tunnel.pid" '18991'; then
  nohup ssh -N -o StrictHostKeyChecking=accept-new -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -R 127.0.0.1:18991:127.0.0.1:18990 root@8.219.203.228 \
    >> "$STATE/mcp-tunnel.log" 2>&1 < /dev/null 9>&- &
  echo $! > "$STATE/mcp-tunnel.pid"
  log "started tunnel pid=$!"
fi

if ! pid_alive "$STATE/claude-transcript-sync.pid" 'claude-transcript-sync'; then
  nohup /home/collin/.local/bin/claude-transcript-sync \
    >> "$STATE/claude-transcript-sync.stdout" 2>&1 < /dev/null 9>&- &
  echo $! > "$STATE/claude-transcript-sync.pid"
  log "started transcript sync pid=$!"
fi

# 执行端绝对路径镜像：把控制面拼写（/home/collin）bind 到执行端工作区，
# 让 CLI 原生 Bash/Read/Write/Edit 也能直接用控制面绝对路径。脚本幂等；
# serve 重启后 namespace 会重建，这里每分钟自动补上。
if [ -f /home/collin/bridge/deploy/exec-path-mirror.sh ]; then
  ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=8 \
    -o ControlMaster=auto -o ControlPath=/tmp/offload-keepalive-%r@%h:%p \
    -o ControlPersist=120 \
    root@8.219.203.228 'bash -s' \
    < /home/collin/bridge/deploy/exec-path-mirror.sh \
    >> "$STATE/exec-path-mirror.log" 2>&1 || true
fi

exec 9>&-
