#!/usr/bin/env bash
# 把 SnapDeploy 上的 bridge 执行端接成控制面的一个分流后端。
#
# 用法（在控制面 188.239.22.114 上跑）：
#   bash attach-snapdeploy.sh https://bridge-sd-pi.containers.snapdeploy.app \
#     --token <HMAC 共享密钥>
#
# 可选：
#   --priority N          默认 70（低于 ecs 100 / upc 80：兜底分流）
#   --max-concurrent N    默认 2（免费栈 512MB/0.25vCPU，且空闲会休眠）
#   --name NAME           默认 sd（后端名，须与镜像 bridge serve -name 一致）
#   --token <共享密钥>     必填：与镜像内置 / 服务端 BRIDGE_TOKEN 一致
#
# 环境变量：BRIDGE_CONFIG 指定配置路径，默认 ~/.config/bridge/backends.json
# 幂等：重复执行只更新 sd 这一条；改配置前自动备份。
set -euo pipefail

TARGET=${1:-}
[ -n "$TARGET" ] || { sed -n '2,16p' "$0"; exit 2; }
shift || true

PRIORITY=70
MAX_CONC=2
NAME=sd
TOKEN=""
CONFIG=${BRIDGE_CONFIG:-$HOME/.config/bridge/backends.json}

while [ $# -gt 0 ]; do
  case "$1" in
    --priority) PRIORITY=$2; shift 2 ;;
    --max-concurrent) MAX_CONC=$2; shift 2 ;;
    --name) NAME=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

[ -n "$TOKEN" ] || { echo "缺少 --token（与镜像 BRIDGE_TOKEN 一致）"; exit 2; }
URL=${TARGET%/}
[ -f "$CONFIG" ] || { echo "找不到 $CONFIG"; exit 1; }

echo "[1/3] 写入 $CONFIG"
BK="$CONFIG.bak.$(date +%Y%m%d-%H%M%S)"
cp "$CONFIG" "$BK"

python3 - "$CONFIG" "$URL" "$NAME" "$TOKEN" "$PRIORITY" "$MAX_CONC" <<'PY'
import json, os, sys
cfg_path, url, name, token, prio, conc = sys.argv[1:7]
with open(cfg_path) as f:
    cfg = json.load(f)
entry = {
    "name": name,
    "url": url,                    # SnapDeploy 无路径前缀，直接用 /v1/exec
    "token": token,                # SnapDeploy 镜像把 token 内置，无 token_file
    "priority": int(prio),
    "session": True,
    "exec": True,
    "max_concurrent": int(conc),
}
bs = [b for b in cfg.get("backends", []) if b.get("name") != name]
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

echo "[2/3] 健康检查 $URL/v1/health"
CODE=000
for i in $(seq 1 8); do
  CODE=$(curl -s -o /tmp/sd_health.json -w '%{http_code}' -m 15 "$URL/v1/health" || echo 000)
  [ "$CODE" = "200" ] && break
  echo "  ...等待（免费层空闲会休眠，唤醒约 30-60s）"
  sleep 8
done
if [ "$CODE" = "200" ]; then
  cat /tmp/sd_health.json; echo
  echo "OK 已接入。回退：恢复备份 $BK"
else
  echo "WARN 当前不可达（HTTP $CODE）——配置已写入但可能休眠未唤醒。备份: $BK"
fi
