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
echo "回滚后请验证 https://agent.stickland.top/ 与 /assets/index-e293f269eb.js"
