#!/usr/bin/env bash
# 紧急回滚：把 one-agent 流量切回部署前的 Worker 版本。
# 用法：CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... ./scripts/rollback.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?}"
: "${CLOUDFLARE_ACCOUNT_ID:?}"
ACC="$CLOUDFLARE_ACCOUNT_ID"
V="$(cat .secrets/rollback-version.txt 2>/dev/null || true)"
if [ -z "$V" ]; then echo "未找到回滚版本，请用 API 列出 versions 后手工指定"; exit 1; fi
echo "回滚到版本 $V"
curl -sS -X POST \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"strategy\":\"percentage\",\"versions\":[{\"version_id\":\"$V\",\"percentage\":100}]}" \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/one-agent/deployments" | head -c 800
echo ""
echo "回滚后验证首页及其当前 hashed Wave 3 bundle："
html="$(curl -fsS https://agent.stickland.top/)"
asset="$(printf '%s' "$html" | grep -oE '/assets/wave3-app-[^\" ]+\.js' | head -1)"
test -n "$asset" || { echo "回滚后未找到 wave3-app 入口" >&2; exit 1; }
curl -fsS -o /dev/null "https://agent.stickland.top$asset"
printf '回滚后入口可访问: %s\n' "$asset"
