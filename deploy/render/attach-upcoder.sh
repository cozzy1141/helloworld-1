#!/usr/bin/env bash
# 把 UPCoder 上的 bridge 执行端接成控制面的一个分流后端。
#
# 用法（在控制面 188.239.22.114 上跑）：
#   bash attach-upcoder.sh https://<name>.apps-6.websson.cloud/gradio
#
# 可选：
#   --priority N          默认 80（低于 ecs 100：ecs 饱和或停机才分流）
#   --max-concurrent N    默认 2（免费栈 4C8G，保守起步）
#   --token <共享密钥>     不指定则复用 ~/.config/bridge/upcoder.token（不存在则新建）
#   --env PATH=...        下发到远端执行进程的 PATH（可重复；pi/node 在非标准路径时需要）
#
# 环境变量：BRIDGE_CONFIG 指定配置路径，默认 ~/.config/bridge/backends.json
# 幂等：重复执行只更新 upc 这一条；改配置前自动备份。
set -euo pipefail

TARGET=${1:-}
[ -n "$TARGET" ] || { sed -n '2,16p' "$0"; exit 2; }
shift || true

PRIORITY=80
MAX_CONC=2
TOKEN=""
ENVS=()
CONFIG=${BRIDGE_CONFIG:-$HOME/.config/bridge/backends.json}
TOKEN_FILE=$HOME/.config/bridge/upcoder.token

while [ $# -gt 0 ]; do
  case "$1" in
    --priority) PRIORITY=$2; shift 2 ;;
    --max-concurrent) MAX_CONC=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    --env) ENVS+=("$2"); shift 2 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

URL=${TARGET%/}
[ -f "$CONFIG" ] || { echo "找不到 $CONFIG"; exit 1; }

# 共享密钥：优先命令行，其次已有 token 文件，最后新建
if [ -z "$TOKEN" ] && [ -f "$TOKEN_FILE" ]; then
  TOKEN=$(cat "$TOKEN_FILE")
fi
if [ -z "$TOKEN" ]; then
  TOKEN=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  echo "[1/3] 新建共享密钥 -> $TOKEN_FILE"
else
  echo "[1/3] 复用共享密钥 $TOKEN_FILE"
fi
umask 077
mkdir -p "$(dirname "$TOKEN_FILE")"
printf '%s' "$TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

# ENVS -> JSON object
ENV_JSON=$(printf '%s\n' "${ENVS[@]:-}" | python3 -c '
import sys, json
d = {}
for line in sys.stdin:
    line = line.rstrip("\n")
    if not line: continue
    k, sep, v = line.partition("=")
    if sep: d[k] = v
print(json.dumps(d))')

echo "[2/3] 写入 $CONFIG"
BK="$CONFIG.bak.$(date +%Y%m%d-%H%M%S)"
cp "$CONFIG" "$BK"

python3 - "$CONFIG" "$URL" "$TOKEN_FILE" "$PRIORITY" "$MAX_CONC" "$ENV_JSON" <<'PY'
import json, os, sys
cfg_path, url, token_file, prio, conc, env_json = sys.argv[1:7]
with open(cfg_path) as f:
    cfg = json.load(f)
env = json.loads(env_json) if env_json.strip() else {}
entry = {
    "name": "upc",
    "url": url,
    "token_file": token_file,
    # 不写 tls_pin：UPCoder 用托管证书，钉扎会在证书轮换时锁死；认证由 HMAC 保证。
    "priority": int(prio),
    "session": True,
    "exec": True,
    "max_concurrent": int(conc),
}
if env:
    entry["env"] = env
bs = [b for b in cfg.get("backends", []) if b.get("name") != "upc"]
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

echo "[3/3] 健康检查 $URL/v1/health"
CODE=000
for i in $(seq 1 6); do
  CODE=$(curl -s -o /tmp/upc_health.json -w '%{http_code}' -m 8 "$URL/v1/health" || echo 000)
  [ "$CODE" = "200" ] && break
  sleep 3
done
if [ "$CODE" = "200" ]; then
  cat /tmp/upc_health.json; echo
  echo "OK 已接入。回退: python3 -c '...' 或恢复备份 $BK"
else
  echo "WARN 当前不可达（HTTP $CODE）——配置已写入但不分流。备份: $BK"
fi
