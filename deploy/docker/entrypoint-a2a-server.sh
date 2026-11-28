#!/bin/sh
# A2A 服务端（a2a-server）容器入口，供 control 镜像的 a2a-server service 使用。
#
# 只做两件事：确定签名 key 文件、把启动参数交给 /usr/local/bin/a2a-server。
# 关键点：签名 key 用 -file-store-signing-key-file 传入，argv/ps 里只有文件路径，
# 不会出现 key 值；key 值由进程自己读文件、trim 空白，任何日志都不打印它。
#
# 参数来源：
#   - 优先透传 compose 的 command（"$@"）：这样 startup 参数写在 compose 里、可见；
#   - 未给 command 时，按 A2A_* 环境变量构造默认参数（便于 docker run 单独试跑）。
# key 文件不可读时，按既有设计退回临时随机 key（进程内签名 URL 重启即失效），
# 并打印显著 WARNING；生产部署务必让 key 文件经 state volume 可见。
set -eu

log() { printf '%s a2a-entrypoint: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# 容器内路径：state volume 已把宿主 ~/.local/state/bridge 以同路径挂进来。
keyfile="${A2A_SIGNING_KEY_FILE:-/home/bridge/.local/state/bridge/a2a-file-store-signing.key}"

if [ "$#" -gt 0 ]; then
  # compose command 已给出完整启动参数，原样保留。
  :
else
  addr="${A2A_ADDR:-127.0.0.1:18993}"
  backend="${A2A_BACKEND:-claude}"
  kind="${A2A_RUNTIME_KIND:-control}"
  rid="${A2A_RUNTIME_ID:-control-1}"
  taskdir="${A2A_TASK_STORE_DIR:-/home/bridge/.local/state/bridge/a2a/taskstore}"
  filedir="${A2A_FILE_STORE_DIR:-/home/bridge/.local/state/bridge/a2a/filestore}"
  set -- -addr "$addr" -backend "$backend" -runtime-kind "$kind" -runtime-id "$rid" \
      -task-store-dir "$taskdir" -file-store-dir "$filedir"
  [ -z "${A2A_RPC_PATH:-}" ]    || set -- "$@" -rpc-path "$A2A_RPC_PATH"
  [ -z "${A2A_PUBLIC_URL:-}" ]  || set -- "$@" -public-url "$A2A_PUBLIC_URL"
  [ -z "${A2A_CWD:-}" ]         || set -- "$@" -cwd "$A2A_CWD"
fi

if [ -n "$keyfile" ] && [ -r "$keyfile" ]; then
  set -- "$@" -file-store-signing-key-file "$keyfile"
  log "signing key: file $keyfile"
else
  log "WARNING: signing key file unreadable (${keyfile:-unset}); using ephemeral random key, signed URLs die on restart"
fi

exec /usr/local/bin/a2a-server "$@"
