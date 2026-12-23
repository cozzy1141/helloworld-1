#!/usr/bin/env bash
# relay 流级 zstd 进程级 smoke：真实 bridge relay + bridge serve + 真实 HTTP
# 转发（/metrics 200 次），对 off/shadow/on 三态读 /v1/stats 的 wire 计数。
# unit/build/vet 不算；这里必须看到计数增长与 on 模式隧道字节下降。
set -euo pipefail
cd "$(dirname "$0")/../.."

TMP=$(mktemp -d /tmp/relay-zstd-smoke-XXXXXX)
BIN="$TMP/bridge"
TOKEN="smoke-token-0123456789abcdef"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${PIDS[@]:-}"; do wait "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT
go build -o "$BIN" ./cmd/bridge

free_ports() {
  python3 - <<'PY'
import socket
socks = []
for _ in range(2):
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    socks.append(s)
print(socks[0].getsockname()[1], socks[1].getsockname()[1])
PY
}

run_mode() {
  local mode=$1
  read -r RELAY_PORT BACKEND_PORT < <(free_ports)
  local dir="$TMP/$mode"
  mkdir -p "$dir"
  RELAY_TOKEN=$TOKEN "$BIN" relay -listen "127.0.0.1:$RELAY_PORT" \
    -backend "agent=127.0.0.1:$BACKEND_PORT" -relay-zstd "$mode" >"$dir/relay.log" 2>&1 &
  local rpid=$!
  PIDS+=("$rpid")
  BRIDGE_TOKEN=$TOKEN "$BIN" serve -connect "ws://127.0.0.1:$RELAY_PORT/v1/tunnel/register" \
    -name agent -roots /tmp >"$dir/serve.log" 2>&1 &
  local spid=$!
  PIDS+=("$spid")
  for _ in $(seq 1 100); do curl -fsS -o /dev/null "http://127.0.0.1:$RELAY_PORT/v1/health" && break || true; sleep 0.1; done
  local code=000
  for _ in $(seq 1 100); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$BACKEND_PORT/v1/health" || true)
    [ "$code" = 200 ] && break
    sleep 0.1
  done
  if [ "$code" != 200 ]; then
    echo "mode=$mode backend never became ready (last=$code)" >&2
    tail -20 "$dir/relay.log" "$dir/serve.log" >&2
    return 1
  fi
  for _ in $(seq 1 200); do curl -s -o /dev/null "http://127.0.0.1:$BACKEND_PORT/metrics"; done
  curl -s "http://127.0.0.1:$RELAY_PORT/v1/stats" >"$dir/stats.json"
  MODE=$mode STATS="$dir/stats.json" python3 - <<'PY'
import json, os, sys
w = json.load(open(os.environ["STATS"]))["wire"]
mode = os.environ["MODE"]
print(f"-- {mode} --")
print(json.dumps(w, indent=2))
def need(cond, msg):
    if not cond:
        print(f"FAIL[{mode}]: {msg}", file=sys.stderr)
        sys.exit(1)
need(w["mode"] == mode, f"mode field {w['mode']}")
need(w["control_in"] > 0 and w["control_out"] > 0, "control faces missing")
need(w["tunnel_in"] > 0 and w["tunnel_out"] > 0, "tunnel faces missing")
if mode == "off":
    need(w["tunnel_in"] == w["control_out"] and w["tunnel_out"] == w["control_in"], "off must mirror faces")
    need(w["zstd_streams"] == 0 and w["shadow_compressed_in"] == 0, "off must not compress/measure")
elif mode == "shadow":
    need(w["tunnel_in"] == w["control_out"] and w["tunnel_out"] == w["control_in"], "shadow must not change wire")
    need(w["zstd_streams"] == 0 and w["zstd_frames_in"] == 0, "shadow must not negotiate")
    need(0 < w["shadow_compressed_in"] < w["payload_in"], "shadow estimate missing/not smaller")
    need(0 < w["shadow_compressed_out"] <= w["payload_out"], "shadow out estimate missing")
else:
    need(w["zstd_streams"] > 0, "no negotiated stream")
    need(w["zstd_frames_in"] > 0, "no compressed response frames")
    need(w["tunnel_in"] < w["control_out"], "response wire did not drop")
    need(w["tunnel_out"] <= w["control_in"], "request wire expanded")
    need(w["decode_errors"] == 0, "decode errors")
print(f"PASS[{mode}]")
PY
  cleanup
  PIDS=()
}

run_mode off
run_mode shadow
run_mode on
echo "smoke logs: $TMP"
