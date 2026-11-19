#!/usr/bin/env bash
# 从控制面摘掉 render 后端，恢复成只有 ecs + local。
#
#   bash detach.sh                       # 只删 render 这一条
#   bash detach.sh --restore <备份文件>   # 整份回滚到某个时间点
set -euo pipefail

CONFIG=${BRIDGE_CONFIG:-$HOME/.config/bridge/backends.json}
[ -f "$CONFIG" ] || { echo "找不到 $CONFIG"; exit 1; }

if [ "${1:-}" = "--restore" ] && [ -n "${2:-}" ]; then
  [ -f "$2" ] || { echo "备份不存在: $2"; exit 1; }
  cp "$CONFIG" "$CONFIG.bak.$(date +%Y%m%d-%H%M%S)"
  cp "$2" "$CONFIG"
  chmod 600 "$CONFIG"
  echo "已回滚到 $2"
  exit 0
fi

python3 - "$CONFIG" <<'PY'
import json, os, sys
p = sys.argv[1]
with open(p) as f:
    cfg = json.load(f)
before = [b.get("name") for b in cfg.get("backends", [])]
cfg["backends"] = [b for b in cfg.get("backends", []) if b.get("name") != "render"]
after = [b.get("name") for b in cfg["backends"]]
tmp = p + ".tmp"
with open(tmp, "w") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.replace(tmp, p)
os.chmod(p, 0o600)
print("  前: " + ", ".join(before))
print("  后: " + ", ".join(after))
PY
echo "已摘除 render。"
