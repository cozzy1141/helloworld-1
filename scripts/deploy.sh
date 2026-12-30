#!/usr/bin/env bash
# newapi 部署脚本：迁移 D1 → 注入 secret → 部署 Worker+Assets → 记录版本
# 凭据来自环境变量，不写入仓库。
set -euo pipefail
cd "$(dirname "$0")/.."

# 前置守卫集中在 scripts/deploy_preflight.sh（可单测）：CLOUDFLARE_API_TOKEN /
# CLOUDFLARE_ACCOUNT_ID / JWT_SECRET 任一未注入或为空即中止；变量值不打印。
bash scripts/deploy_preflight.sh

ACC="$CLOUDFLARE_ACCOUNT_ID"
API="https://api.cloudflare.com/client/v4/accounts/$ACC"

echo "==> [1/5] 迁移远程 D1 schema"
npx wrangler d1 execute newapi-db --remote --file=schema.sql -y 2>&1 | tail -4
# CREATE TABLE IF NOT EXISTS 不会给已存在的表加列；用幂等迁移补齐（如 tokens.expired_time）
python3 scripts/migrate.py --remote

echo "==> [2/5] 确保 JWT_SECRET secret 存在（幂等：已存在则不轮换，避免边缘传播竞态）"
if npx wrangler secret list 2>/dev/null | grep -qi 'JWT_SECRET'; then
  echo "   JWT_SECRET 已存在，跳过（保持会话签名稳定）"
else
  printf '%s' "$JWT_SECRET" | npx wrangler secret put JWT_SECRET 2>&1 | tail -2
fi

echo "==> [3/5] 记录部署前版本（回滚点）"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/newapi/deployments" \
  | python3 -c "
import json,sys
d=json.load(sys.stdin); deps=(d.get('result') or {}).get('deployments') or []
print('   回滚点:', deps[0]['versions'][0]['version_id'] if deps else '未知')
" 2>/dev/null || echo '   ( Worker 尚不存在，首次部署 )'

echo "==> [4/5] 部署 Worker + 静态资源"
# Build provenance: inject the checked-out commit as a public Worker var so
# GET /api/status can prove which revision is live. CI may pass it explicitly
# (NEWAPI_COMMIT_SHA); otherwise derive it from git HEAD. Deploying from an
# extracted tarball without .git falls back to "unknown" rather than failing.
COMMIT_SHA="${NEWAPI_COMMIT_SHA:-}"
if [ -z "$COMMIT_SHA" ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  COMMIT_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
fi
COMMIT_SHA="${COMMIT_SHA:-unknown}"
echo "   build commit: $COMMIT_SHA"
npx wrangler deploy --var NEWAPI_COMMIT_SHA:"$COMMIT_SHA" 2>&1 | tail -18

echo "==> [5/5] 记录部署后版本"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/newapi/deployments" \
  | python3 -c "
import json,sys
d=json.load(sys.stdin); deps=(d.get('result') or {}).get('deployments') or []
print('   生效版本:', deps[0]['versions'][0]['version_id'] if deps else '未知')
" 2>/dev/null || true
echo "==> 部署完成"
