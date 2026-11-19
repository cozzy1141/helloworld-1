#!/usr/bin/env bash
# 在 SnapDeploy 上部署一个 bridge serve 分流后端（走官方 /api/mobile 镜像上传流程）。
#
# 为什么这么复杂（背景，务必读）：
#   1. SnapDeploy 上传的 docker save 镜像必须是 linux/arm64；
#      本地沙箱无 qemu，无法用 RUN 构建 —— 所以用"纯 COPY"Dockerfile 构建 arm64 镜像。
#   2. deploy/image 端点会忽略 environmentVariables，且首次启动若无 BRIDGE_TOKEN
#      bridge 会 fail-closed 崩溃，容器进入 STARTING→FAILED 卡死，之后 PUT /env 也救不回。
#      —— 因此把 token 内置进镜像 entry.sh（export BRIDGE_TOKEN=...），首次启动即带密钥。
#   3. token 内置意味着镜像层含密钥：SnapDeploy 私有 registry 不外泄，但轮换 token 需重建镜像。
#
# 前提：
#   - SNAPDEPLOY_TOKEN：sd_pat_ 开头的 PAT（deploy scope）
#   - 本地已 build 好 arm64 镜像并 save 成 tar（见 build-arm64.sh / README）
#
# 用法：
#   SNAPDEPLOY_TOKEN=sd_pat_xxx bash deploy-snapdeploy.sh \
#     --tar /path/to/sd-full.tar --name bridge-sd-pi --port 8080
#
#   --apply 才真正部署；默认只做参数检查和额度/配额预演。
set -euo pipefail

API=https://snapdeploy.dev/api/mobile
TOKEN=${SNAPDEPLOY_TOKEN:-}
TAR=""
NAME="bridge-sd-pi"
PORT=8080
APPLY=0
CLIENT="mcp/bridge-setup"

usage() { sed -n '2,24p' "$0"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --tar) TAR=$2; shift 2 ;;
    --name) NAME=$2; shift 2 ;;
    --port) PORT=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

[ -n "$TOKEN" ] || { echo "缺少 SNAPDEPLOY_TOKEN"; exit 2; }
[ -f "$TAR" ] || { echo "缺少 --tar 镜像文件"; exit 2; }
SIZE=$(stat -c%s "$TAR")

hdr=(-H "X-API-Key: $TOKEN")

echo "[1/4] 账号与配额"
curl -s -m 20 "${hdr[@]}" "$API/bootstrap" | python3 -c "
import sys,json
d=json.load(sys.stdin); u=d.get('user',{}); cap=d.get('deployCap',{})
print('  user=',u.get('email'),'plan=',u.get('plan'))
print('  deploy remaining=',cap.get('remaining'),'/',cap.get('dailyLimit'))
print('  containers=',[c.get('name') for c in d.get('containers',[])])"

if [ "$APPLY" != "1" ]; then
  echo "dry-run 结束（加 --apply 真正部署）。tar=$TAR size=$SIZE name=$NAME port=$PORT"
  exit 0
fi

echo "[2/4] 获取镜像上传 URL"
UP=$(curl -s -m 20 "${hdr[@]}" "$API/deploy/image-upload-url?filename=${NAME}.tar&size=$SIZE")
UPLOAD_URL=$(echo "$UP" | python3 -c "import sys,json; print(json.load(sys.stdin)['uploadUrl'])")
S3KEY=$(echo "$UP" | python3 -c "import sys,json; print(json.load(sys.stdin)['s3Key'])")

echo "[3/4] 上传镜像（$((SIZE/1048576)) MB）"
curl -s -m 600 -X PUT -H "Content-Type: application/x-tar" --data-binary @"$TAR" \
  -o /tmp/sd_put -w "  HTTP=%{http_code} time=%{time_total}s\n" "$UPLOAD_URL"

echo "[4/4] 触发部署 $NAME"
DEP=$(curl -s -m 60 "${hdr[@]}" -H "Content-Type: application/json" -H "X-SnapDeploy-Client: $CLIENT" \
  -d "{\"s3Key\":\"$S3KEY\",\"containerName\":\"$NAME\",\"port\":$PORT,\"environmentVariables\":{\"PORT\":\"$PORT\"}}" \
  "$API/deploy/image")
echo "$DEP" | python3 -m json.tool | head -12
echo "完成。等容器稳定后：curl https://${NAME}.containers.snapdeploy.app/v1/health"
