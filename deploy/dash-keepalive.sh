#!/usr/bin/env bash
# bridge dash 守护：由 cron 每分钟调用。
#
# 为什么要独立脚本：旧 crontab 直接写
#   pgrep -f "[b]ridge dash -listen ..." || (nohup .../bridge dash ... &)
# 但 cron 的 /bin/sh 命令行本身就包含 "bridge dash -listen ..."，
# pgrep -f 会匹配到 cron 自己 → 永远认为 dash 活着 → dash 死后不再拉起。
# 这里只检查端口，并且脚本文件名/路径不含被匹配的模式。
set -u
export PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
export BRIDGE_DASH_SNAPSHOTS_WRITE="${BRIDGE_DASH_SNAPSHOTS_WRITE:-1}"
export BRIDGE_DASH_DB_READ_ENABLE="${BRIDGE_DASH_DB_READ_ENABLE:-0}"
export BRIDGE_DASH_DB_READ_DISABLED="${BRIDGE_DASH_DB_READ_DISABLED:-0}"
# Evidence ledger wired even while ENABLE=0: applied requires a continuous
# >=30-frame/>=30min green window in this ledger. Residual allowlist
# defaults empty (diff must be 0 unless explicitly named).
export BRIDGE_DASH_DB_READ_SHADOW_LEDGER="${BRIDGE_DASH_DB_READ_SHADOW_LEDGER:-$HOME/.local/state/bridge/dash-db-read-shadow.jsonl}"
export BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW="${BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW:-}"
# Single-writer marker (RCA 2026-12-28): an unarmed fallback dash
# (ENABLE not truthy) must not write the shared marker -- default_off is
# "not authorised to speak", and overwriting applied=true with it was the
# clobber. Armed keepalive keeps the shared authoritative path. An
# explicit operator BRIDGE_DASH_DB_READ_MARKER always wins.
case "$(printf '%s' "$BRIDGE_DASH_DB_READ_ENABLE" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on)
    export BRIDGE_DASH_DB_READ_MARKER="${BRIDGE_DASH_DB_READ_MARKER:-$HOME/.local/state/bridge/dash-db-read-applied.json}" ;;
  *)
    export BRIDGE_DASH_DB_READ_MARKER="${BRIDGE_DASH_DB_READ_MARKER:-/tmp/bridge-dash-keepalive-applied.json}" ;;
esac
BIN=/home/collin/.local/bin/bridge
STATE="$HOME/.local/state/bridge"
LOG="$STATE/dash.log"
mkdir -p "$STATE"
exec 9>"/tmp/bridge-dash-keepalive.lock"
flock -n 9 || exit 0
ts() { date '+%F %T'; }

# 端口在监听就算活着；不解析 HTTP（dash 在 nginx 后面需要代理头）。
if (exec 3<>/dev/tcp/127.0.0.1/8765) 2>/dev/null; then
  exec 3>&-
  exec 9>&-
  exit 0
fi

echo "$(ts) dash down -> start" >>"$LOG"
( exec setsid nohup "$BIN" dash \
    -listen 127.0.0.1:8765 -interval "${BRIDGE_DASH_INTERVAL:-10}" -history 90 -procs 12 \
    -state "$STATE/dash-history.jsonl" -queue-state= \
    -events-file "$STATE/sessions.jsonl" -trust-proxy-auth \
    >>"$LOG" 2>&1 </dev/null ) 9>&- &
exec 9>&-
exit 0
