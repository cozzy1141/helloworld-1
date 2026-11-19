#!/usr/bin/env bash
# 一键把执行端部署到 HuggingFace Space。
#
# 前置：账号需要 PRO（免费账号只能建 Static Space，跑不了 Docker）。
# 用法：
#   HF_TOKEN=hf_xxx bash deploy/deploy-hf.sh
#
# 说明：Space 必须是 public（免费额度下无法建私有 Space），
# 因此密钥只通过 Space Secret 注入，绝不出现在仓库文件里。
set -euo pipefail

SPACE_NAME=${SPACE_NAME:-bridge-runner}
: "${HF_TOKEN:?需要设置 HF_TOKEN}"

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN="$ROOT/deploy/bundle/bridge"
[ -x "$BIN" ] || { echo "缺少 $BIN，请先构建"; exit 1; }

echo "[1/6] 创建 Space（public + docker）"
code=$(curl -s -o /tmp/hf_create.json -w '%{http_code}' -X POST \
  https://huggingface.co/api/repos/create \
  -H "Authorization: Bearer $HF_TOKEN" -H "Content-Type: application/json" \
  -d "{\"type\":\"space\",\"name\":\"$SPACE_NAME\",\"private\":false,\"sdk\":\"docker\"}")
if [ "$code" != "200" ]; then
  echo "  创建失败（若已存在可忽略）:"
  cat /tmp/hf_create.json; echo
fi

REPO="https://user:$HF_TOKEN@huggingface.co/spaces/$(echo "$HF_TOKEN" | xargs -I{} curl -s -H "Authorization: Bearer {}" https://huggingface.co/api/whoami-v2 | python3 -c 'import sys,json;print(json.load(sys.stdin)["name"])')/$SPACE_NAME"

echo "[2/6] 准备提交内容"
TMP=$(mktemp -d)
cp "$BIN" "$TMP/bridge"
cp "$ROOT/space/Dockerfile" "$TMP/Dockerfile"
cat > "$TMP/README.md" <<'MD'
---
title: Bridge Runner
emoji: 🌉
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# bridge-runner

通用执行端。只接受 HMAC 签名请求，密钥通过 Space Secret `BRIDGE_TOKEN` 注入。
健康检查：`GET /v1/health`
MD
cat > "$TMP/.gitignore" <<'GI'
*.pem
*.key
token.txt
GI

echo "[3/6] 生成并写入 Space Secret BRIDGE_TOKEN"
TOKEN=${BRIDGE_TOKEN:-$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')}
curl -s -X POST "https://huggingface.co/api/spaces/$(curl -s -H "Authorization: Bearer $HF_TOKEN" \
  https://huggingface.co/api/whoami-v2 | python3 -c 'import sys,json;print(json.load(sys.stdin)["name"])')/$SPACE_NAME/secrets" \
  -H "Authorization: Bearer $HF_TOKEN" -H "Content-Type: application/json" \
  -d "{\"key\":\"BRIDGE_TOKEN\",\"value\":\"$TOKEN\",\"description\":\"bridge HMAC 共享密钥\"}" \
  -o /dev/null -w "  secret HTTP=%{http_code}\n" || true
echo "  请把下面这行保存到控制面（只会显示这一次）："
echo "  $TOKEN" > "$ROOT/deploy/bundle/hf_token.txt"
echo "  BRIDGE_TOKEN=$TOKEN"

echo "[4/6] 推送"
cd "$TMP"
git init -q && git checkout -q -b main
git add -A
git -c user.email=deploy@local -c user.name=deploy commit -qm "deploy bridge runner"
git remote add origin "$REPO"
git push -q -f origin main

echo "[5/6] 等待构建（最多 10 分钟）"
USER_NAME=$(curl -s -H "Authorization: Bearer $HF_TOKEN" https://huggingface.co/api/whoami-v2 | python3 -c 'import sys,json;print(json.load(sys.stdin)["name"])')
URL="https://$USER_NAME-$SPACE_NAME.hf.space"
for i in $(seq 1 60); do
  s=$(curl -s -H "Authorization: Bearer $HF_TOKEN" "https://huggingface.co/api/spaces/$USER_NAME/$SPACE_NAME" \
      | python3 -c 'import sys,json;print(json.load(sys.stdin).get("runtime",{}).get("stage",""))' 2>/dev/null || echo "")
  echo "  [$i] stage=$s"
  [ "$s" = "RUNNING" ] && break
  [ "$s" = "BUILD_ERROR" ] || [ "$s" = "CONFIG_ERROR" ] && { echo "  构建失败，去 Space 页面看日志"; exit 1; }
  sleep 10
done

echo "[6/6] 健康检查"
curl -fsS --max-time 20 "$URL/v1/health" && echo
echo "完成。把该 URL 与 token 写入控制面 backends.json（priority 高于 ecs）。"
