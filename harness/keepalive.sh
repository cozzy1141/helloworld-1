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
# relay 后端策略（colab-a…f）：以 relay-backends/*.json 为**模板**，真实端口以
# 状态侧映射为准（account-backends.json 的自动分配 + rotation.json 的手写端口
# + account_migrations 的目标端口）。只装模板不够：自动分配的账号和 primary
# 端口迁移只写在映射里，不覆盖策略就永远绑模板里的旧端口——L5R2 现场就是
# 迁移记了 done、19006 却从未监听（ECONNREFUSED 17 分钟以上）。
# relay_policy.py 幂等（内容相同不重写），所以每分钟调用不会让 relay 反复重载。
ROTATION_CONFIG="$HOME/.config/colab-lab/rotation.json"
if ! python3 "$ROOT/harness/relay_policy.py" \
    --policy-dir "$POLICY_DIR" \
    --src-dir "$ROOT/harness/relay-backends" \
    --template "$ROOT/harness/executor-colab.json" \
    --mapping "$STATE/account-backends.json" \
    --rotation-config "$ROTATION_CONFIG" >>"$LOG" 2>&1; then
  # 对不齐就退回旧的静态安装，保证不比原来更差（端口可能仍旧，但不会没策略）。
  echo "$(ts) relay policy reconcile failed -> 静态模板兜底" >>"$LOG"
  for _relay_policy in "$ROOT"/harness/relay-backends/*.json; do
    install -m 600 "$_relay_policy" "$POLICY_DIR/$(basename "$_relay_policy")"
  done
fi
policy_field() {
  python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));v=d.get(sys.argv[2]) or "";print(v)' "$POLICY" "$1" 2>/dev/null
}
TOKEN_FILE=$(policy_field token_file)
LEASE_FILE=$(policy_field lease_file)
TOKEN_FILE=${TOKEN_FILE/#\~/$HOME}
LEASE_FILE=${LEASE_FILE/#\~/$HOME}

# —— admin 保活：HTTP 为准，容器优先，宿主兜底 ——
#
# 健康以 HTTP 为准：只要 8790 上的 /api/session 返回 200，就说明有人在提供
# 服务（容器里还是宿主上都一样），不要再起一个。pgrep 只能看到命令行，看不
# 到端口到底通不通——旧模式（匹配 admin_app.py）就因为这个每分钟误报
# down -> start，还白白起一个因 8790 被占而 bind 失败的进程（admin.out 里
# 1135 次 Address already in use）。
#
# 容器是正经部署（compose：project colab + service colab-lab，容器名
# colab-colab-lab-1），宿主进程只是兜底：HTTP 不通时先看容器——退出了就
# docker start 拉起来；刚拉起来的容器给它机会，别立刻在宿主起副本抢端口
# （2026-11-28 教训：容器 crash-loop 时看门狗在宿主拉起 admin 占住 8790，
# 之后容器再也绑不上，只能人工 kill 宿主进程才能交还）。
# 待办（2026-11-28）：容器持续 crash-loop 时，宿主兜底 admin 会一直占住
# 8790，容器无法自行交还。自动交还有来回抖动风险，本次未做；部署时按
# “先 kill 宿主 admin 再重建容器”的顺序手动交还。
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8790/api/session 2>/dev/null || true)
if [ "$code" != 200 ]; then
  ADMIN_PID=$(pgrep -f "[h]arness admin --host 127.0.0.1 --port 8790" | head -1)
  if [ -n "$ADMIN_PID" ]; then
    echo "$(ts) admin pid=$ADMIN_PID unhealthy http=$code" >>"$LOG"
  else
    _cstat=$(docker inspect colab-colab-lab-1 --format '{{.State.Status}}' 2>/dev/null || true)
    _container_took_over=0
    case "$_cstat" in
      exited|created|dead)
        echo "$(ts) admin 容器 $_cstat -> docker start" >>"$LOG"
        if docker start colab-colab-lab-1 >/dev/null 2>&1; then
          for _i in $(seq 1 15); do
            sleep 2
            code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8790/api/session 2>/dev/null || true)
            [ "$code" = 200 ] && break
          done
          _cstat=$(docker inspect colab-colab-lab-1 --format '{{.State.Status}}' 2>/dev/null || true)
          case "$_cstat" in
            running|restarting) _container_took_over=1 ;;
          esac
        fi
        ;;
    esac
    if [ "$code" != 200 ] && [ "$_container_took_over" = 0 ]; then
      echo "$(ts) admin down -> start" >>"$LOG"
      [ -x "$BRIDGE_BIN" ] || echo "$(ts) WARN bridge 二进制不可执行：$BRIDGE_BIN（/dl 与租约 bootstrap 会失败）" >>"$LOG"
      [ -f "$TOKEN_FILE" ] || echo "$(ts) WARN relay token 缺失：创建租约会被拒绝" >>"$LOG"
      # 自动 ensure 默认开启（primary）：租约 TTL 到期后必须能自己重建，否则
      # relay 18881 会一直 agents=0，直到下次有人/有健康检查重启 admin。
      # 2026-11-23 事故：某个 admin 进程是"没带 --ensure-lease"的路径拉起的，
      # 租约 06:28 到期后 4 小时无人重建，执行端整段掉线。
      # 显式关闭写 COLAB_ENSURE_LEASES=off（或 none/0）；也接受
      # COLAB_ENSURE_LEASES="" （空串=关闭，仅 unset 才取默认 primary）。
      ENSURE_ARGS=()
      for acct in ${COLAB_ENSURE_LEASES-primary}; do
        case "$acct" in
          off|none|0) continue ;;
        esac
        ENSURE_ARGS+=(--ensure-lease "$acct")
      done
      # 执行端租约（CPU）所需参数；keepalive 拉起时必须一致，否则租约接口会被禁用。
      ( cd "$ROOT" && exec setsid nohup python3 -m harness admin --host 127.0.0.1 --port 8790 \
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
    fi
  fi
fi

# ——— 租约看门狗（非破坏性）———
# cron 每分钟跑一次。若"连续 2 分钟完全没有 holding 租约"（holding = starting /
# active / stopping，与 executor_lease.HOLDING_STATUSES 对齐），就调幂等接口
# /api/leases/ensure 重建租约。
#
# 为什么不用 kill 重启：starting 时 admin 正在 allocate/create_session/bootstrap
# （1~3 分钟），stopping 时 stop worker 正在 kill+unassign；此时 SIGTERM 会中断
# 这两条路径，远端 Colab runtime 变成孤儿占着槽位。所以这里只调接口，不动进程；
# 只有接口这条路本身走不通时才把情况写进日志，交由人处理。
ENSURE_ACCT=$(printf '%s' "${COLAB_ENSURE_LEASES-primary}" | awk '{print $1}')
case "$ENSURE_ACCT" in
  off|none|0) ENSURE_ACCT="" ;;
esac
if [ -n "$ENSURE_ACCT" ] && [ -x "$BRIDGE_BIN" ]; then
  NOHOLD_FILE="$LOG_DIR/keepalive-noholding.count"
  holding=$(python3 -I - "$LEASE_FILE" <<'PY' 2>/dev/null || echo unknown
import json, sys
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    print("unknown"); raise SystemExit
holding = {"starting", "active", "stopping"}
print("yes" if any(r.get("status") in holding for r in data.get("leases", [])) else "no")
PY
)
  if [ "$holding" = "yes" ]; then
    rm -f "$NOHOLD_FILE"
  elif [ "$holding" = "no" ]; then
    n=$(cat "$NOHOLD_FILE" 2>/dev/null || echo 0)
    case "$n" in ''|*[!0-9]*) n=0 ;; esac
    n=$((n + 1))
    echo "$n" >"$NOHOLD_FILE"
    if [ "$n" -ge 2 ]; then
      echo "$(ts) 无 holding 租约已持续 ${n} 分钟（$ENSURE_ACCT）-> /api/leases/ensure" >>"$LOG"
      out=$(cd "$ROOT" && timeout 60 python3 -I - "$ENSURE_ACCT" <<'PY' 2>&1
import json, sys
sys.path.insert(0, "harness")
import requests
from cred import Vault

account = sys.argv[1]
pw = Vault().get("admin/web-password")["text"]
s = requests.Session()
r = s.post("http://127.0.0.1:8790/api/login",
           json={"password": pw}, timeout=5)
if r.status_code != 200:
    print("login failed http=%s" % r.status_code); raise SystemExit(1)
# admin 跑在 --secure-cookie 下，Cookie 带 Secure：requests 不会在 http 上回传它。
# 显式把 name=value 放进请求头（本地 127.0.0.1，不出机器，不降级安全）。
cookie = r.headers.get("Set-Cookie", "").split(";", 1)[0]
if not cookie:
    print("login ok but no Set-Cookie"); raise SystemExit(1)
r = s.post("http://127.0.0.1:8790/api/leases/ensure",
           json={"account": account},
           headers={"X-Colab-Lab": "1", "Cookie": cookie}, timeout=30)
print("ensure http=%s body=%s" % (r.status_code, r.text[:200]))
raise SystemExit(0 if r.status_code < 300 else 1)
PY
)
      echo "$(ts) ensure 结果：$out" >>"$LOG"
      rm -f "$NOHOLD_FILE"
    fi
  fi
fi

# ——— Kaggle 租约控制器自启/看门狗 ———
# 宿主机重启后 admin/relay 能靠本脚本恢复，但 Kaggle 租约控制器原先没有任何
# 自启编排（裸进程），进程一没 kaggle.json 就停更，所有 Kaggle 槽位丢光。
# 唯一机制：cron -> keepalive.sh -> kaggle_autostart.py。
#   * 进程缺失 -> ALERT + 拉起（不依赖租约是否过期）
#   * 文件 mtime 陈旧 >15min -> ALERT + 回收重启
#   * 拉起失败按 60/120/300/600/900s 退避，健康后重置；不关闭/修改错峰参数
# 9>&-：绝不把 keepalive 的 flock fd 继承给控制器（否则后续 cron 全被锁死）。
KAGGLE_LEASE_FILE="${KAGGLE_LEASE_FILE:-$HOME/.config/bridge/kaggle-lease.json}"
if ! python3 "$ROOT/harness/kaggle_autostart.py" \
    --root "$ROOT" \
    --lease-file "$KAGGLE_LEASE_FILE" \
    --state-dir "$STATE" \
    --log "$LOG_DIR/kaggle-controller.log" \
    >>"$LOG" 2>&1 9>&-; then
  echo "$(ts) kaggle autostart guard failed (see $LOG)" >>"$LOG"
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
