#!/bin/bash
# 保持 Claude offload 的本地常驻件：
#   控制面 codeg-mcp-relay (:18990) + 控制面 bridge mcp-bridge (:18995, WS)。
# 写死的 SSH -R 反向隧道（:18991/:18996 到旧执行端）与 path-mirror 调用已退役，
# 改由配置驱动的 executor-link（bridge executor-link run）承担，不再在这里复活写死主机。
# 由 cron（cron.service，独立于 codeg.service）每分钟拉起，codeg 重启不会带走。
set -u
STATE=/home/collin/.local/state/bridge
mkdir -p "$STATE"
LOCK="$STATE/offload-keepalive.lock"
exec 9>"$LOCK"
flock -n 9 || exit 0
LOG="$STATE/offload-keepalive.log"
log() { printf '%s %s\n' "$(date -Is)" "$*" >> "$LOG"; }

# Host key pinning（deploy/ssh-known-hosts.sh，与脚本同目录）：
# accept-new 已改为 StrictHostKeyChecking=yes + 已 pin 的 known_hosts。
# ensure 已 pin 时是 no-op；未 pin 时首次运行 keyscan 写入（0600）并校验指纹。
# pin 失败不静默回落 accept-new：本次 ssh 会因 yes 而失败，下次 cron 再试。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/ssh-known-hosts.sh" ]; then
  . "$SCRIPT_DIR/ssh-known-hosts.sh"
fi
pin_host_key() {
  if command -v ensure_known_hosts >/dev/null 2>&1; then
    ensure_known_hosts 8.219.203.228 22 || log "WARN host key pinning 失败（下次重试；本次 ssh 仍用 StrictHostKeyChecking=yes）"
  else
    log "WARN ssh-known-hosts.sh 未加载，跳过 host key pinning"
  fi
}
pin_host_key

pid_alive() { # pidfile pattern
  local pf=$1 pat=$2 p
  [ -s "$pf" ] || return 1
  p=$(cat "$pf" 2>/dev/null) || return 1
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null || return 1
  tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q -- "$pat" || return 1
  return 0
}

# 只查进程存活不够：SSH/relay 半死（假死）时进程还在、端口已不转发，
# 隧道会一直"活着但不可用"。这里补一层 TCP 连通性检查。
tcp_open() { # host port
  timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null
}

kill_pidfile() { # pidfile  description
  local pf=$1 what=$2 p
  [ -s "$pf" ] || return 0
  p=$(cat "$pf" 2>/dev/null) || return 0
  [ -n "$p" ] || return 0
  kill "$p" 2>/dev/null && log "killed stale $what pid=$p"
  rm -f "$pf"
}

if ! pid_alive "$STATE/mcp-relay.pid" 'codeg-mcp-relay' || ! tcp_open 127.0.0.1 18990; then
  # 进程不在，或还在但 18990 已不接连接（假死）：清掉再拉起。
  kill_pidfile "$STATE/mcp-relay.pid" relay
  nohup /home/collin/.local/bin/codeg-mcp-relay \
    >> "$STATE/mcp-relay.stdout" 2>&1 < /dev/null 9>&- &
  echo $! > "$STATE/mcp-relay.pid"
  log "started relay pid=$!"
fi

if ! pid_alive "$STATE/claude-transcript-sync.pid" 'claude-transcript-sync'; then
  nohup /home/collin/.local/bin/claude-transcript-sync \
    >> "$STATE/claude-transcript-sync.stdout" 2>&1 < /dev/null 9>&- &
  echo $! > "$STATE/claude-transcript-sync.pid"
  log "started transcript sync pid=$!"
fi

exec 9>&-
