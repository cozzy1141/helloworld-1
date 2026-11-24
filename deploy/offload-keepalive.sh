#!/bin/bash
# 保持 Claude offload 的 MCP stdio 隧道常驻：
#   控制面 codeg-mcp-relay (:18990) + 控制面 -> 执行端 SSH -R (:18991)
#   控制面 bridge mcp-bridge (:18995, WS) + SSH -R (:18996)，供执行端
#   acp-remote 的 codeg-mcp wrapper 经本机隧道直连控制面，绕过公网 relay
#   （公网 wss://colab.uglycat.cc 拒绝来自执行端出口 IP 的握手，403）。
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

# 执行端反向端口：从远端 root 侧连 127.0.0.1:18991，验证 -R 转发真的落地。
remote_tcp_open() { # host port
  timeout 8 ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${SSH_KNOWN_HOSTS_FILE:-$HOME/.ssh/known_hosts}" -o BatchMode=yes \
    -o ConnectTimeout=5 -o ControlMaster=auto \
    -o ControlPath=/tmp/offload-keepalive-%r@%h:%p -o ControlPersist=120 \
    "root@$1" "timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/$2'" 2>/dev/null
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

if ! pid_alive "$STATE/mcp-tunnel.pid" '18991' || ! remote_tcp_open 8.219.203.228 18991 || ! remote_tcp_open 8.219.203.228 18996; then
  # SSH -N 进程活着但反向端口不转发（半开/假死）也要重建，否则永远卡在"进程在"。
  kill_pidfile "$STATE/mcp-tunnel.pid" tunnel
  nohup ssh -N -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${SSH_KNOWN_HOSTS_FILE:-$HOME/.ssh/known_hosts}" -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -R 127.0.0.1:18991:127.0.0.1:18990 \
    -R 127.0.0.1:18996:127.0.0.1:18995 root@8.219.203.228 \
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
  ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${SSH_KNOWN_HOSTS_FILE:-$HOME/.ssh/known_hosts}" -o BatchMode=yes -o ConnectTimeout=8 \
    -o ControlMaster=auto -o ControlPath=/tmp/offload-keepalive-%r@%h:%p \
    -o ControlPersist=120 \
    root@8.219.203.228 'bash -s' \
    < /home/collin/bridge/deploy/exec-path-mirror.sh \
    >> "$STATE/exec-path-mirror.log" 2>&1 || true
fi

exec 9>&-
