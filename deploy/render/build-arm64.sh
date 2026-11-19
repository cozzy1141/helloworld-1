#!/usr/bin/env bash
# 构建 SnapDeploy 可用的 arm64 bridge 镜像（含 pi），无需 qemu。
#
# 核心技巧：Dockerfile 里全部是 COPY，没有任何 RUN —— 所以不需要 qemu 执行 arm64 指令。
#   - bridge：Go 交叉编译的 arm64 静态二进制（CGO_ENABLED=0）
#   - node：从 arm64 官方镜像 COPY（node 二进制）
#   - pi：从 amd64 镜像 COPY node_modules（纯 JS + 自带 linux-arm64 预编译模块）
#   - token：内置进 entry.sh（SnapDeploy 的 deploy/image 无法在首启注入 env）
#
# 产物：docker save 的 tar，交给 deploy-snapdeploy.sh 上传。
#
# 用法：
#   BRIDGE_TOKEN=<共享密钥> bash build-arm64.sh [输出tar路径]
set -euo pipefail

OUT=${1:-/tmp/sd-full.tar}
TOKEN=${BRIDGE_TOKEN:-58db2bc0173d5e10916ee93c257a718e413726a9798f0e1e}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)   # bridge-go 根目录
CTX=/tmp/sd-build

echo "[1/4] 准备构建上下文 + 交叉编译 arm64 bridge"
rm -rf "$CTX" && mkdir -p "$CTX"
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go -C "$ROOT" build -trimpath \
  -ldflags "-s -w -X main.Version=1.1.2" -o "$CTX/bridge" ./cmd/bridge

echo "[2/4] 准备 node_modules（从完整镜像提取，纯 JS 跨平台）"
docker create --name sd_pi_ext ghcr.io/stickland1101/bridge-sd:latest >/dev/null
docker cp sd_pi_ext:/usr/local/lib/node_modules "$CTX/node_modules" >/dev/null 2>&1
docker rm sd_pi_ext >/dev/null

echo "[3/4] 生成 entry.sh（内置 token）与 Dockerfile"
cat > "$CTX/entry.sh" <<EOF
#!/bin/sh
export BRIDGE_TOKEN="$TOKEN"
export PORT="\${PORT:-8080}"
export HOME=/home/runner
export PATH="/usr/local/bin:/usr/bin:/bin"
ln -sf /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js /usr/local/bin/pi 2>/dev/null
chmod +x /usr/local/bin/pi 2>/dev/null
mkdir -p /home/runner /tmp /work 2>/dev/null
exec /usr/local/bin/bridge serve -name sd -roots /work,/tmp,/home/runner -max-jobs 2 -timeout 20m -max-output 8388608
EOF
chmod +x "$CTX/entry.sh"
cat > "$CTX/Dockerfile" <<'EOF'
FROM --platform=linux/arm64 python:3.12-slim-bookworm
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY node_modules /usr/local/lib/node_modules
COPY bridge /usr/local/bin/bridge
COPY entry.sh /entry.sh
ENV PORT=8080 HOME=/home/runner
WORKDIR /work
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/entry.sh"]
EOF

echo "[4/4] 构建并保存 arm64 镜像"
docker build --platform linux/arm64 -t sd-full:arm64 "$CTX" >/dev/null 2>&1
docker save sd-full:arm64 -o "$OUT"
echo "完成：$OUT ($(du -h "$OUT" | cut -f1))，platform=arm64"
