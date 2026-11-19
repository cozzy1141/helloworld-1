#!/usr/bin/env bash
# 打一个「可直接推到 Git 仓库」的目录，用于 Render Blueprint 一键部署。
#
#   bash deploy/render/pack.sh [输出目录]     # 默认 deploy/render/pkg
#
# 产物：bridge 二进制 + Dockerfile + render.yaml + README，不含任何密钥。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${1:-$ROOT/deploy/render/pkg}
[ -x "$ROOT/bridge" ] || { echo "缺少 $ROOT/bridge，请先 go build"; exit 1; }

rm -rf "$OUT"; mkdir -p "$OUT"
install -m 755 "$ROOT/bridge" "$OUT/bridge"
install -m 644 "$ROOT/deploy/render/Dockerfile" "$OUT/Dockerfile"
install -m 644 "$ROOT/deploy/render/render.yaml" "$OUT/render.yaml"

cat > "$OUT/.gitignore" <<'GI'
*.pem
*.key
token.txt
pkg/
GI

cat > "$OUT/README.md" <<'MD'
# bridge-runner (Render)

bridge 执行端。只接受 HMAC 签名请求，密钥通过环境变量 `BRIDGE_TOKEN` 注入，
本仓库不含任何密钥。

- 端口：读 `$PORT`（Render 默认 10000），绑 `0.0.0.0`
- 健康检查：`GET /v1/health`
- 默认并发：2（免费实例 512MB / 0.1 CPU）

部署：Render 控制台 New → Blueprint → 选本仓库，`BRIDGE_TOKEN` 填一个 ≥24 字符的随机串。
部署完成后在控制面执行：

```bash
bash deploy/render/attach.sh https://<服务名>.onrender.com --token <同一个 BRIDGE_TOKEN>
```
MD

echo "已打包: $OUT"
echo "下一步: cd $OUT && git init && git add -A && git commit -m init && git push <你的仓库>"
