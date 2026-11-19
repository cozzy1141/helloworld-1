#!/usr/bin/env bash
# 把 Render 上的执行端接成控制面的一个分流后端。
#
# 用法（在控制面 188.239.22.114 上跑）：
#   bash attach.sh https://bridge-runner.onrender.com
#   bash attach.sh rnd_YOUR_API_KEY                    # 有 RENDER_API_KEY 时自动解析 URL
#   bash attach.sh https://xxx.onrender.com --priority 90 --max-concurrent 4
#
# 可选环境变量：
#   RENDER_API_KEY   有则自动解析服务 URL、下发 BRIDGE_TOKEN、触发重新部署
#   BRIDGE_CONFIG    默认 ~/.config/bridge/backends.json
#   RENDER_TOKEN     指定共享密钥；不指定则复用/新建 ~/.config/bridge/render.token
#
# 幂等：重复执行只会更新 render 这一条，其他后端不动；每次改配置前自动备份。
set -euo pipefail

TARGET=${1:-}
[ -n "$TARGET" ] || { sed -n '2,14p' "$0"; exit 2; }
shift || true

PRIORITY=80            # 低于 ecs(100)：ecs 饱和或不可用才分流到 render
MAX_CONC=2             # 免费实例 512MB / 0.1CPU，别开大
CONFIG=${BRIDGE_CONFIG:-$HOME/.config/bridge/backends.json}
TOKEN_FILE=$HOME/.config/bridge/render.token
API=https://api.render.com/v1

while [ $# -gt 0 ]; do
  case "$1" in
    --priority) PRIORITY=$2; shift 2 ;;
    --max-concurrent) MAX_CONC=$2; shift 2 ;;
    --token) RENDER_TOKEN=$2; shift 2 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

[ -f "$CONFIG" ] || { echo "找不到 $CONFIG"; exit 1; }

# ---------- 1. 解析目标 ----------
if [[ "$TARGET" == http* ]]; then
  URL=${TARGET%/}
  SID=""
elif [[ "$TARGET" =~ ^(rnd_|srv-) ]]; then
  SID=$TARGET
  : "${RENDER_API_KEY:?给了服务 ID 就需要 RENDER_API_KEY 才能解析出 URL}"
  echo "[1/5] 解析服务 $SID"
  DETAIL=$(curl -fsS -H "Authorization: Bearer $RENDER_API_KEY" "$API/services/$SID")
  URL=$(printf '%s' "$DETAIL" | python3 -c '
import sys, json
d = json.load(sys.stdin)
d = d.get("service", d)
url = (d.get("serviceDetails") or {}).get("url") or d.get("url") or ""
print(url.rstrip("/"))')
  [ -n "$URL" ] || { echo "  无法从 API 响应里拿到 URL，请直接传 https://..."; exit 1; }
  echo "  -> $URL"
else
  echo "目标既不是 URL 也不是 Render 服务 ID: $TARGET"; exit 2
fi

# ---------- 2. 共享密钥 ----------
if [ -z "${RENDER_TOKEN:-}" ] && [ -f "$TOKEN_FILE" ]; then
  RENDER_TOKEN=$(cat "$TOKEN_FILE")
fi
if [ -z "${RENDER_TOKEN:-}" ]; then
  RENDER_TOKEN=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  echo "[2/5] 新建共享密钥"
else
  echo "[2/5] 复用已有共享密钥 $TOKEN_FILE"
fi
umask 077
mkdir -p "$(dirname "$TOKEN_FILE")"
printf '%s' "$RENDER_TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

# ---------- 3. 有 API Key 就顺手把密钥和部署推上去 ----------
if [ -n "$SID" ] && [ -n "${RENDER_API_KEY:-}" ]; then
  echo "[3/5] 下发 BRIDGE_TOKEN 到 Render 并触发部署"
  EXISTING=$(curl -fsS -H "Authorization: Bearer $RENDER_API_KEY" "$API/services/$SID/env-vars" || echo '[]')
  BODY=$(printf '%s' "$EXISTING" | python3 -c '
import sys, json
try:
    arr = json.load(sys.stdin)
except Exception:
    arr = []
out, seen = [], set()
for item in arr:
    ev = item.get("envVar", item)
    k = ev.get("key")
    if not k or k == "BRIDGE_TOKEN":
        continue
    out.append({"key": k, "value": ev.get("value", "")})
    seen.add(k)
out.append({"key": "BRIDGE_TOKEN", "value": sys.argv[1]})
print(json.dumps(out))' "$RENDER_TOKEN")
  curl -fsS -X PUT "$API/services/$SID/env-vars" \
    -H "Authorization: Bearer $RENDER_API_KEY" -H "Content-Type: application/json" \
    -d "$BODY" -o /dev/null
  echo "  环境变量已更新"
  curl -fsS -X POST "$API/services/$SID/deploys" \
    -H "Authorization: Bearer $RENDER_API_KEY" -H "Content-Type: application/json" \
    -d '{"clearCache":"do_not_clear"}' -o /dev/null && echo "  已触发部署（构建约 3-8 分钟）"
else
  echo "[3/5] 跳过远端配置（未提供 RENDER_API_KEY）"
  echo "  请确认 Render 服务的环境变量 BRIDGE_TOKEN=$RENDER_TOKEN"
fi

# ---------- 4. 写控制面配置 ----------
echo "[4/5] 写入 $CONFIG"
BK="$CONFIG.bak.$(date +%Y%m%d-%H%M%S)"
cp "$CONFIG" "$BK"

# 唤醒命令：免费实例 15 分钟无流量就睡，这个 curl 既是唤醒也是等待。
WAKE="for i in \$(seq 1 20); do curl -fsS -m 5 $URL/v1/health >/dev/null 2>&1 && break; sleep 3; done"

python3 - "$CONFIG" "$URL" "$TOKEN_FILE" "$PRIORITY" "$MAX_CONC" "$WAKE" <<'PY'
import json, os, sys
cfg_path, url, token_file, prio, conc, wake = sys.argv[1:7]
with open(cfg_path) as f:
    cfg = json.load(f)
entry = {
    "name": "render",
    "url": url,
    "token_file": token_file,
    # 不写 tls_pin：Render 用托管证书（公网 CA），钉扎会在证书轮换时把自己锁死。
    # 认证强度由 HMAC-SHA256 保证，传输由 Render 边缘 TLS 保证。
    "priority": int(prio),
    "session": True,
    "exec": True,
    "max_concurrent": int(conc),
    "wake_cmd": wake,
}
bs = [b for b in cfg.get("backends", []) if b.get("name") != "render"]
bs.append(entry)
bs.sort(key=lambda b: -int(b.get("priority", 0)))
cfg["backends"] = bs
tmp = cfg_path + ".tmp"
with open(tmp, "w") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.replace(tmp, cfg_path)
os.chmod(cfg_path, 0o600)
print("  后端顺序: " + " > ".join(f"{b['name']}({b.get('priority')})" for b in bs))
PY

# ---------- 5. 验证 ----------
echo "[5/5] 健康检查 $URL/v1/health"
CODE=000
for i in $(seq 1 12); do
  CODE=$(curl -s -o /tmp/render_health.json -w '%{http_code}' -m 8 "$URL/v1/health" || echo 000)
  [ "$CODE" = "200" ] && break
  sleep 5
done
if [ "$CODE" = "200" ]; then
  cat /tmp/render_health.json; echo
  echo "OK 已接入。回退: bash $(dirname "$0")/detach.sh"
else
  echo "WARN 当前不可达（HTTP $CODE）——免费实例冷启动或构建未完成，"
  echo "     配置已写入但不会分流；修好后重跑本脚本验证即可。"
  echo "     立即回退: bash $(dirname "$0")/detach.sh --restore $BK"
fi
