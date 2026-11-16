#!/usr/bin/env bash
# CI 专用部署脚本（GitHub Actions 调用）
# 凭据全部来自环境变量（Actions Secrets），不依赖本地 .secrets 目录：
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, LOG_QUERY_KEY
set -euo pipefail
cd "$(dirname "$0")/.."

: "${CLOUDFLARE_API_TOKEN:?请设置 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?请设置 CLOUDFLARE_ACCOUNT_ID}"
: "${LOG_QUERY_KEY:?请设置 LOG_QUERY_KEY}"

ACC="$CLOUDFLARE_ACCOUNT_ID"
API="https://api.cloudflare.com/client/v4/accounts/$ACC"

echo "==> [1/4] 记录部署前生效版本（回滚点）"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/one-agent/deployments" \
  | python3.11 -c "
import json,sys
d=json.load(sys.stdin)
deps=(d.get('result') or {}).get('deployments') or []
print('   回滚点版本:', deps[0]['versions'][0]['version_id'] if deps else '未知')
"

echo "==> [2/4] 写入查询密钥 secret"
printf '%s' "$LOG_QUERY_KEY" | npx wrangler secret put LOG_QUERY_KEY 2>&1 | tail -3

echo "==> [3/4] 部署 Worker + 静态资源"
npx wrangler deploy 2>&1 | tail -20

echo "==> [4/4] 记录部署后版本"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/one-agent/deployments" \
  | python3.11 -c "
import json,sys
d=json.load(sys.stdin); deps=(d.get('result') or {}).get('deployments') or []
print('   新生效版本:', deps[0]['versions'][0]['version_id'] if deps else '未知')
"
echo "==> CI 部署完成"
