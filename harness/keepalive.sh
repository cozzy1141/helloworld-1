#!/usr/bin/env bash
# colab-lab 常驻进程守护：由 cron 每分钟调用。
#
# 为什么要 cron：codeg 的 agent shell 在 codeg.service cgroup 里，setsid 也逃不出
# cgroup；codeg 一重启，从 agent shell 起的 admin/cloudflared 会被一起杀掉。
# cron 的进程在 cron.service cgroup，独立于 codeg。
#
# flock 的两个坑（2026-11-21 线上踩过，服务因此整整 8 分钟没自愈）：
#   1. 子进程会继承 fd 9，admin/cloudflared 是常驻进程 → 锁永远不释放，
#      后面的 cron 每次都 `flock -n` 失败直接退出，等于看护彻底失效。
#      所以每个 spawn 都带 `9>&-`，显式在子进程里关掉锁的 fd。
#   2. 用 `( cmd & )` 起后台任务时父 bash 可能停在 do_wait 不退出。这里改成
#      `exec setsid ...` 让子 shell 直接变成目标进程，脚本末尾显式 exit 0。
set -u
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
# 控制面可写的 bridge 二进制（shim 也用它）；/usr/local/bin 归 root，不在这里动。
BRIDGE_BIN="${BRIDGE_BIN:-$HOME/.local/bin/bridge}"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
STATE="$HOME/.local/state/colab-lab"
mkdir -p "$STATE"; chmod 700 "$STATE"
LOG_DIR="$STATE/logs"
mkdir -p "$LOG_DIR"; chmod 700 "$LOG_DIR" 2>/dev/null || true
LOG="$STATE/keepalive.log"
exec 9>"$STATE/keepalive.lock"
flock -n 9 || exit 0
ts() { date '+%F %T'; }

# ——— 执行端策略：唯一事实来源 ———
# 本仓库只负责声明“Colab 这个执行端有什么”（隧道地址、密钥文件、租约文件、
# roots、会话上限），控制面需要的 backends.json / sched.json / relay 参数
# 全部由 bridge 推导：`bridge executor apply` + `bridge executor relay`。
# 所以本脚本不再出现 18881 / 19002 这些控制面端口，也不再自己拼 relay 命令。
POLICY_DIR="$HOME/.config/bridge/executors"
POLICY="$POLICY_DIR/colab.json"
mkdir -p "$POLICY_DIR"; chmod 700 "$POLICY_DIR"
install -m 600 "$ROOT/harness/executor-colab.json" "$POLICY"
policy_field() {
  python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));v=d.get(sys.argv[2]) or "";print(v)' "$POLICY" "$1" 2>/dev/null
}
TOKEN_FILE=$(policy_field token_file)
LEASE_FILE=$(policy_field lease_file)
TOKEN_FILE=${TOKEN_FILE/#\~/$HOME}
LEASE_FILE=${LEASE_FILE/#\~/$HOME}

ADMIN_PID=$(pgrep -f "[a]dmin_app.py --port 8790" | head -1)
if [ -z "$ADMIN_PID" ]; then
  echo "$(ts) admin down -> start" >>"$LOG"
  [ -x "$BRIDGE_BIN" ] || echo "$(ts) WARN bridge 二进制不可执行：$BRIDGE_BIN（/dl 与租约 bootstrap 会失败）" >>"$LOG"
  [ -f "$TOKEN_FILE" ] || echo "$(ts) WARN relay token 缺失：创建租约会被拒绝" >>"$LOG"
  # 自动拉起是 opt-in：COLAB_ENSURE_LEASES="primary second" 时，后台每
  # --ensure-interval 秒检查一次，没有 active/starting 租约才分配。
  ENSURE_ARGS=()
  for acct in ${COLAB_ENSURE_LEASES:-}; do
    ENSURE_ARGS+=(--ensure-lease "$acct")
  done
  # 执行端租约（CPU）所需参数；keepalive 拉起时必须一致，否则租约接口会被禁用。
  ( cd "$ROOT" && exec setsid nohup python3 harness/admin_app.py --port 8790 \
      --trust-proxy --secure-cookie \
      --bridge-bin "$BRIDGE_BIN" \
      --bridge-public-url https://colab.uglycat.cc \
      --relay-token-file "$TOKEN_FILE" \
      --lease-state-file "$LEASE_FILE" \
      --lease-relay-url "$(policy_field tunnel)" \
      --lease-ttl 39600 \
      ${ENSURE_ARGS[@]+"${ENSURE_ARGS[@]}"} \
      --log-dir "$LOG_DIR" --log-no-console \
      >>"$LOG_DIR/admin.out" 2>&1 </dev/null ) 9>&- &
else
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8790/api/session 2>/dev/null || true)
  [ "$code" = 200 ] || echo "$(ts) admin pid=$ADMIN_PID unhealthy http=$code" >>"$LOG"
fi

if ! pgrep -f "[c]loudflared tunnel --no-autoupdate --metrics 127.0.0.1:20242" >/dev/null; then
  TOK=$(cd "$ROOT" && timeout 40 python3 -I - 9>&- <<'PY' 2>/dev/null
import sys
sys.path.insert(0,'harness')
import deploy_cf as d
tok, acc = d._creds(); api = d.Api(tok)
t = d.find_tunnel(api, acc, d.TUNNEL_NAME)
print(api.need("GET", f"/accounts/{acc}/cfd_tunnel/{t['id']}/token")["result"])
PY
)
  if [ -n "${TOK:-}" ]; then
    echo "$(ts) tunnel down -> start" >>"$LOG"
    ( TUNNEL_TOKEN="$TOK" exec setsid nohup cloudflared tunnel --no-autoupdate \
        --metrics 127.0.0.1:20242 run >>"$LOG_DIR/cloudflared.log" 2>&1 </dev/null ) 9>&- &
  else
    echo "$(ts) tunnel down, token fetch failed" >>"$LOG"
  fi
  unset TOK
fi

# ——— 执行端接入 ———
# apply 幂等：配置已一致时一个字节都不写，所以每分钟跑没有代价。
if ! "$BRIDGE_BIN" executor apply -name colab >>"$LOG_DIR/executor-apply.log" 2>&1; then
  echo "$(ts) executor apply failed (见 $LOG_DIR/executor-apply.log)" >>"$LOG"
fi

# relay 已迁到 Docker（bridge-colab-relay 容器），容器 --restart 负责保活。
# 二进制部署只保证 relay 能跑；保活由部署方自行附加，不内置在二进制里。

exec 9>&-
exit 0
