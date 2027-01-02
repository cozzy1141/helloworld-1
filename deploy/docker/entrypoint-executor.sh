#!/bin/bash
# 执行端（serve）容器入口。
#
# 执行端只发起一条到 relay 的出站 WSS，不监听入站端口。
# 入口负责：读密钥、按环境变量拼参数、准备 workspace/child-home、
# 可选 chown workspace，最后以非 root 用户 exec 成 PID 1。
set -euo pipefail

log() { printf '%s executor-entrypoint: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

token="${BRIDGE_TOKEN:-}"
if [ -z "$token" ] && [ -n "${BRIDGE_TOKEN_FILE:-}" ]; then
  [ -r "$BRIDGE_TOKEN_FILE" ] || die "BRIDGE_TOKEN_FILE not readable: $BRIDGE_TOKEN_FILE"
  token=$(tr -d '\r\n' < "$BRIDGE_TOKEN_FILE")
fi
[ -n "$token" ] || die "set BRIDGE_TOKEN or BRIDGE_TOKEN_FILE (>=24 chars)"
[ "${#token}" -ge 24 ] || die "BRIDGE_TOKEN too short: ${#token} chars (need >=24)"
export BRIDGE_TOKEN="$token"

connect="${BRIDGE_CONNECT:-${BRIDGE_RELAY_URL:-}}"
[ -n "$connect" ] || die "set BRIDGE_CONNECT (e.g. wss://relay.example.com/v1/tunnel/register)"
case "$connect" in
  ws://*|wss://*) ;;
  *) die "BRIDGE_CONNECT must start with ws:// or wss:// (got '$connect')" ;;
esac

workdir="${BRIDGE_WORKDIR:-/work}"
child_home="${BRIDGE_CHILD_HOME:-$workdir/.home}"

args=(
  serve
  -connect "$connect"
  -name "${BRIDGE_NAME:-agent}"
  -roots "${BRIDGE_ROOTS:-/work,/tmp}"
  -token-env BRIDGE_TOKEN
  -child-home "$child_home"
)

add_opt() { # flag value
  [ -n "${2:-}" ] || return 0
  args+=("$1" "$2")
}
bool_opt() { # flag env-value -> -flag=true|false（避免 Go bool flag 吃掉下一条参数）
  local flag="$1" v="${2:-}"
  [ -n "$v" ] || return 0
  case "$v" in
    1|true|yes|on)   v=true ;;
    0|false|no|off)  v=false ;;
    *) die "$flag expects true/false (got '$v')" ;;
  esac
  args+=("$flag=$v")
}
add_opt -reconnect-delay      "${BRIDGE_RECONNECT_DELAY:-}"
add_opt -max-jobs             "${BRIDGE_MAX_JOBS:-}"
add_opt -max-sessions         "${BRIDGE_MAX_SESSIONS:-}"
add_opt -session-idle         "${BRIDGE_SESSION_IDLE:-}"
add_opt -session-detach-grace "${BRIDGE_SESSION_DETACH_GRACE:-}"
add_opt -session-suspend-ttl  "${BRIDGE_SESSION_SUSPEND_TTL:-}"
add_opt -session-queue-wait   "${BRIDGE_SESSION_QUEUE_WAIT:-}"
add_opt -session-mem-warmup   "${BRIDGE_SESSION_MEM_WARMUP:-}"
add_opt -session-max-ceiling  "${BRIDGE_SESSION_MAX_CEILING:-}"
add_opt -timeout              "${BRIDGE_TIMEOUT:-}"
add_opt -max-output           "${BRIDGE_MAX_OUTPUT:-}"
add_opt -exec-linger          "${BRIDGE_EXEC_LINGER:-}"
add_opt -env-passthrough      "${BRIDGE_ENV_PASSTHROUGH:-}"
bool_opt -session             "${BRIDGE_SESSION:-}"
bool_opt -read-only           "${BRIDGE_READ_ONLY:-}"

mkdir -p "$workdir" "$child_home" 2>/dev/null || true

# loader：executor.yaml manifest 对账装 agent/mcp/skill 到卷（默认 pi 零下载；
# claude/opencode 启用后装卷）。失败 fail-closed，不半启动。
export BRIDGE_AGENT_HOME="${BRIDGE_AGENT_HOME:-$workdir/.bridge-agents}"
if [ -f /usr/local/bin/executor_loader.py ]; then
  python3 /usr/local/bin/executor_loader.py || die "executor loader reconcile failed (see image_pi_only_loader_reject)"
fi
# opencode（manifest 装卷后）：spec 把 -adapter 指向 /work/opencode，同步之。
if [ -x "$BRIDGE_AGENT_HOME/opencode/opencode" ]; then
  cp "$BRIDGE_AGENT_HOME/opencode/opencode" "/work/opencode.tmp.$$" \
    && chmod 0755 "/work/opencode.tmp.$$" && mv "/work/opencode.tmp.$$" /work/opencode \
    || log "WARN: opencode sync to /work/opencode failed"
fi

if [ "$(id -u)" = 0 ]; then
  # 只在显式要求时递归 chown workspace：宿主机目录可能很大，默认不动。
  # 注意：镜像默认 USER bridge，本分支只有在 compose 显式 user: "0:0"
  # （并放开 CAP_SETUID/CAP_SETGID 供 su-exec 降权）时才可达。
  if [ "${BRIDGE_CHOWN_WORK:-0}" = "1" ]; then
    log "chown -R bridge:bridge $workdir (BRIDGE_CHOWN_WORK=1)"
    chown -R bridge:bridge "$workdir" || die "chown $workdir failed"
  fi
  chown bridge:bridge /home/bridge "$child_home" 2>/dev/null || true
  export HOME=/home/bridge
  log "starting as bridge(uid=$(id -u bridge)) connect=$connect name=${BRIDGE_NAME:-agent} roots=${BRIDGE_ROOTS:-/work,/tmp} child_home=$child_home"
  exec su-exec bridge:bridge /usr/local/bin/bridge "${args[@]}"
else
  export HOME="${HOME:-/tmp}"
  # 非 root 改不了属主，但要让问题在启动日志里就暴露：workspace 属主不对会让
  # 会话 chdir/解包 EACCES（表现为 `fork/exec /usr/bin/env: permission denied`），
  # 排查代价很高。这里只做一次浅层可读性检查，不递归。
  if [ -d "$workdir" ] && [ ! -w "$workdir" ]; then
    log "WARN: $workdir 对 uid=$(id -u) 不可写；在宿主上执行 chown -R $(id -u):$(id -g) $workdir"
  else
    for d in "$workdir"/*; do
      [ -e "$d" ] || continue
      if [ ! -r "$d" ] || { [ -d "$d" ] && [ ! -x "$d" ]; }; then
        log "WARN: $d 对 uid=$(id -u) 不可读/不可进入；在宿主上执行 chown -R $(id -u):$(id -g) $workdir"
        break
      fi
    done
  fi
  log "starting as uid=$(id -u) (no su-exec) connect=$connect name=${BRIDGE_NAME:-agent} roots=${BRIDGE_ROOTS:-/work,/tmp} child_home=$child_home"
  exec /usr/local/bin/bridge "${args[@]}"
fi
