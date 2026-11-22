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

if [ "$(id -u)" = 0 ]; then
  # 只在显式要求时递归 chown workspace：宿主机目录可能很大，默认不动。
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
  log "starting as uid=$(id -u) (no su-exec) connect=$connect name=${BRIDGE_NAME:-agent}"
  exec /usr/local/bin/bridge "${args[@]}"
fi
