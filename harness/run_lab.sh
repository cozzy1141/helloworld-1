#!/usr/bin/env bash
# 一键起 lab 后台 + Cloudflare tunnel。重复运行会先停掉旧进程。
# setsid 是必须的：否则父 shell 的进程组被回收时会把这两个常驻进程一起带走。
# 用法： ./harness/run_lab.sh [PORT]     默认 8790
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${1:-8790}"
METRICS="${LAB_METRICS_PORT:-20242}"
LOG_DIR="${LAB_LOG_DIR:-${COLAB_LAB_LOG_DIR:-$HOME/.local/state/colab-lab/logs}}"
mkdir -p "$LOG_DIR"; chmod 700 "$LOG_DIR" 2>/dev/null || true
BRIDGE_BIN="${BRIDGE_BIN:-$HOME/.local/bin/bridge}"

stop() {  # 只杀本脚本起的进程，模式里带方括号避免 pkill 打到自己
  pkill -f "[a]dmin_app.py --port ${PORT}" 2>/dev/null || true
  pkill -f "[c]loudflared tunnel --no-autoupdate --metrics 127.0.0.1:${METRICS}" 2>/dev/null || true
  sleep 0.5
}

# 先取 tunnel token，再停旧进程：取 token 失败时保持现有 tunnel 不动，
# 而不是先把线上隧道杀掉再发现起不来。
TOK=$(python3 - <<'PY'
import sys; sys.path.insert(0, "harness")
import deploy_cf as d
tok, acc = d._creds(); api = d.Api(tok)
t = d.find_tunnel(api, acc, d.TUNNEL_NAME)
print(api.need("GET", f"/accounts/{acc}/cfd_tunnel/{t['id']}/token")["result"])
PY
)

stop
# 与 keepalive.sh 同一套语义：默认（unset）对 primary 自动 ensure，
# COLAB_ENSURE_LEASES=off/none/0（或空串）关闭。租约 TTL 到期后无人重建，
# relay 18881 就会一直 agents=0（2026-11-23 事故）。
ENSURE_ARGS=()
for acct in ${COLAB_ENSURE_LEASES-primary}; do
  case "$acct" in off|none|0) continue ;; esac
  ENSURE_ARGS+=(--ensure-lease "$acct")
done

setsid nohup python3 harness/admin_app.py --port "$PORT" --trust-proxy --secure-cookie \
      --bridge-bin "$BRIDGE_BIN" \
      --bridge-public-url https://colab.uglycat.cc \
      --relay-token-file "$HOME/.config/bridge/colab.token" \
      --lease-state-file "$HOME/.config/bridge/colab-lease.json" \
      --lease-relay-url wss://colab.uglycat.cc/v1/tunnel/register \
      --lease-ttl 39600 \
      ${ENSURE_ARGS[@]+"${ENSURE_ARGS[@]}"} \
      --log-dir "$LOG_DIR" --log-no-console \
      > "${LOG_DIR}/admin.log" 2>&1 &
echo "admin      pid=$! port=$PORT log=${LOG_DIR}/admin.jsonl (stderr: admin.log)"

TUNNEL_TOKEN="$TOK" setsid nohup cloudflared tunnel --no-autoupdate --metrics "127.0.0.1:${METRICS}" run \
      > "${LOG_DIR}/cloudflared.log" 2>&1 &
echo "cloudflared pid=$! metrics=127.0.0.1:${METRICS} log=${LOG_DIR}/cloudflared.log"

sleep 6
curl -s --noproxy '*' --max-time 5 -o /dev/null -w "local  -> %{http_code}\n" "http://127.0.0.1:${PORT}/api/session" || true
python3 harness/deploy_cf.py status --hostname colab.uglycat.cc --hostname colab.stickland.top || true
