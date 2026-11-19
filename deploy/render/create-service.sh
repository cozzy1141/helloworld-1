#!/usr/bin/env bash
# 在 Render 上创建执行端服务（镜像型），建成后自动接进控制面。
#
#   RENDER_API_KEY=rnd_xxx bash create-service.sh
#
# 依赖：控制面能 ssh 到 ECS 取运行时分发密钥（~/.ssh/ecs_control_ed25519）。
#
# 镜像用公共的 node:22-bookworm（自带 node 22 / python3 / ssh / tar），
# 启动时从 ECS 拉 25MB 运行时包（bridge 二进制 + pi），解包后 exec。
# 这样不需要私有镜像仓库，也不需要把代码推到 Git。
set -euo pipefail

: "${RENDER_API_KEY:?需要 RENDER_API_KEY（Render 控制台 Account Settings 生成）}"
API=https://api.render.com/v1
NAME=${RENDER_NAME:-bridge-runner}
REGION=${RENDER_REGION:-singapore}
PLAN=${RENDER_PLAN:-free}
ECS_HOST=${ECS_HOST:-8.219.203.228}
TOKEN_FILE=$HOME/.config/bridge/render.token

# 1. 工作区
OWNER=${RENDER_OWNER_ID:-$(curl -fsS -H "Authorization: Bearer $RENDER_API_KEY" "$API/owners?limit=1" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["owner"]["id"])')}
echo "[1/5] 工作区 $OWNER"

# 2. 共享密钥
mkdir -p "$(dirname "$TOKEN_FILE")"; umask 077
[ -f "$TOKEN_FILE" ] || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE"
BRIDGE_TOKEN=$(cat "$TOKEN_FILE")
echo "[2/5] BRIDGE_TOKEN 就绪（$TOKEN_FILE）"

# 3. 运行时分发密钥（放在 ECS，容器启动时用它拉包）
BUNDLE_KEY=$(ssh -i "$HOME/.ssh/ecs_control_ed25519" -o StrictHostKeyChecking=no \
  -o ConnectTimeout=10 "root@$ECS_HOST" 'cat /opt/bundle/bundle_key')
[ -n "$BUNDLE_KEY" ] || { echo "取不到 ECS 上的 bundle_key，先跑 deploy/render/mkbundle.sh"; exit 1; }
echo "[3/5] 运行时分发密钥就绪"

# 4. 建服务
echo "[4/5] 创建服务 $NAME"
set +e
python3 - "$RENDER_API_KEY" "$OWNER" "$NAME" "$REGION" "$PLAN" "$BRIDGE_TOKEN" "$BUNDLE_KEY" "$ECS_HOST" <<'PY'
import json, sys, urllib.request, urllib.error
key, owner, name, region, plan, token, bkey, ecs = sys.argv[1:9]

boot = (
    "bash -c 'set -e; "
    "printf \"%s\\n\" \"$BUNDLE_KEY\" > /tmp/bk; chmod 600 /tmp/bk; "
    f"ssh -i /tmp/bk -p 22 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "
    f"bundle@{ecs} > /tmp/rt.tgz; "
    "mkdir -p /tmp/rt /work; tar xzf /tmp/rt.tgz -C /tmp/rt; "
    "export PATH=/tmp/rt/pi/bin:$PATH; "
    "exec /tmp/rt/bridge serve -name render -roots /work,/tmp,/home/runner "
    "-max-jobs 2 -timeout 20m -max-output 8388608'"
)
body = {
    "type": "web_service",
    "name": name,
    "ownerId": owner,
    "image": {"ownerId": owner, "imagePath": "docker.io/library/node:22-bookworm"},
    "autoDeployTrigger": "off",
    "envVars": [{"key": "BRIDGE_TOKEN", "value": token}, {"key": "BUNDLE_KEY", "value": bkey}],
    "serviceDetails": {
        "env": "image", "plan": plan, "region": region,
        "healthCheckPath": "/v1/health", "dockerCommand": boot,
    },
}
req = urllib.request.Request(f"https://api.render.com/v1/services", data=json.dumps(body).encode(),
                            headers={"Authorization": "Bearer " + key, "Content-Type": "application/json",
                                     "Accept": "application/json"}, method="POST")
try:
    r = urllib.request.urlopen(req, timeout=60)
    d = json.load(r)
    print("  created id=" + d.get("service", d).get("id", "?"))
except urllib.error.HTTPError as e:
    msg = e.read().decode()
    if e.code == 402:
        print("  ✗ Render 拒绝了创建：需要先在 https://dashboard.render.com/billing 绑定支付方式")
        print("    （Render 对新账号一律要求绑卡，free 实例不扣费，但没卡不能建任何服务）")
        sys.exit(3)
    if e.code == 409:
        print("  服务已存在，直接复用")
        sys.exit(0)
    print(f"  ✗ HTTP {e.code}: {msg[:300]}")
    sys.exit(1)
PY
RC=$?
[ "$RC" = "0" ] || exit "$RC"

# 5. 取 URL 并接入
echo "[5/5] 等待服务就绪并接入控制面"
for i in $(seq 1 40); do
  URL=$(curl -fsS -H "Authorization: Bearer $RENDER_API_KEY" "$API/services?name=$NAME&limit=1" 2>/dev/null \
    | python3 -c 'import sys,json
d=json.load(sys.stdin)
if not d: print(""); raise SystemExit
s=d[0].get("service",d[0])
print((s.get("serviceDetails") or {}).get("url") or "")' 2>/dev/null || true)
  [ -n "$URL" ] && break
  sleep 6
done
[ -n "$URL" ] || { echo "  拿不到服务 URL，去控制台看一眼"; exit 1; }
echo "  URL=$URL"
bash "$(dirname "$0")/attach.sh" "$URL" --token "$BRIDGE_TOKEN"
