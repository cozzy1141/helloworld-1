#!/bin/sh
# 分发端（relay）容器入口。
#
# 只做三件事：读密钥、把环境变量拼成 relay 参数、exec 成 PID 1。
# 密钥支持明文 RELAY_TOKEN 或 RELAY_TOKEN_FILE（Docker secret / 挂载文件）。
#
# 合并模式优先：策略目录里有带 listen.relay 的策略时，直接跑合并 relay
# （executor relay -all），不再走旧的单后端 relay。见下。
set -eu

log() { printf '%s relay-entrypoint: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# --- 合并模式优先：策略目录里有 listen.relay 即为合并部署 ---
# 2026-11-29 事故：旧入口丢弃 Cmd、只跑单后端 relay，从不加载 colab group；
# 用它重建 bridge-relay 后 19002-19005 与 18881 全灭。入口必须认出合并部署
# 并让路，而不是静默降级。策略目录可由 RELAY_POLICY_DIR 覆盖；控制/状态
# 文件路径可由 RELAY_CONTROL / RELAY_STATUS 覆盖。合并模式下密钥走各策略
# 的 token_file，不需要 RELAY_TOKEN。
POLICY_DIR="${RELAY_POLICY_DIR:-/home/bridge/.config/bridge/executors}"
if [ -d "$POLICY_DIR" ] && grep -rq '"relay"[[:space:]]*:[[:space:]]*[0-9]' "$POLICY_DIR"/*.json 2>/dev/null; then
  CONTROL="${RELAY_CONTROL:-/home/bridge/.local/state/bridge/relay-control.json}"
  STATUS="${RELAY_STATUS:-/home/bridge/.local/state/bridge/relay-status.json}"
  set -- executor relay -all -dir "$POLICY_DIR" -control "$CONTROL" -status "$STATUS"
  if [ -n "${RELAY_MAX_CONNS:-}" ]; then
    set -- "$@" -max-conns "$RELAY_MAX_CONNS"
  fi
  log "merged policies found in $POLICY_DIR, starting executor relay -all"
  exec /usr/local/bin/bridge "$@"
fi

token="${RELAY_TOKEN:-}"
if [ -z "$token" ] && [ -n "${RELAY_TOKEN_FILE:-}" ]; then
  [ -r "$RELAY_TOKEN_FILE" ] || die "RELAY_TOKEN_FILE not readable: $RELAY_TOKEN_FILE"
  token=$(tr -d '\r\n' < "$RELAY_TOKEN_FILE")
fi
[ -n "$token" ] || die "set RELAY_TOKEN or RELAY_TOKEN_FILE (>=24 chars)"
[ "${#token}" -ge 24 ] || die "RELAY_TOKEN too short: ${#token} chars (need >=24)"
export RELAY_TOKEN="$token"

listen="${RELAY_LISTEN:-:8780}"
backends="${RELAY_BACKENDS:-${RELAY_BACKEND:-agent=:19001}}"

set -- relay -listen "$listen" -token-env RELAY_TOKEN
if [ -n "${RELAY_MAX_CONNS:-}" ]; then
  set -- "$@" -max-conns "$RELAY_MAX_CONNS"
fi

# 后端列表接受逗号、分号、空白分隔；每个 name=addr 透传一个 -backend。
old_ifs=$IFS
IFS=', ;'
count=0
for spec in $backends; do
  [ -n "$spec" ] || continue
  case "$spec" in
    *=*) ;;
    *) IFS=$old_ifs; die "bad RELAY_BACKENDS entry '$spec' (want name=addr)" ;;
  esac
  set -- "$@" -backend "$spec"
  count=$((count + 1))
done
IFS=$old_ifs
[ "$count" -gt 0 ] || die "RELAY_BACKENDS is empty"

log "starting listen=$listen backends=$count max_conns=${RELAY_MAX_CONNS:-default} token_len=${#token}"
exec /usr/local/bin/bridge "$@"
