#!/usr/bin/env bash
# one-agent · pi-log 部署脚本（幂等，可重复执行）
# 凭据一律从环境变量读取，不写入代码/配置：
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, LOG_QUERY_KEY
set -euo pipefail
cd "$(dirname "$0")/.."

: "${CLOUDFLARE_API_TOKEN:?请设置 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?请设置 CLOUDFLARE_ACCOUNT_ID}"
: "${LOG_QUERY_KEY:?请设置 LOG_QUERY_KEY（日志查询密钥）}"

ACC="$CLOUDFLARE_ACCOUNT_ID"
API="https://api.cloudflare.com/client/v4/accounts/$ACC"
mkdir -p reports .secrets

echo "==> [1/5] 记录部署前状态（回滚点）"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/one-agent/deployments" \
  > .secrets/predeploy-deployments.json
python3 - <<'PY'
import json
d=json.load(open('.secrets/predeploy-deployments.json'))
deps=(d.get('result') or {}).get('deployments') or []
if deps:
    v=deps[0]['versions'][0]['version_id']
    open('.secrets/rollback-version.txt','w').write(v)
    print('   当前生效版本（回滚点）:',v)
else:
    print('   警告：未读到 deployment，请人工确认回滚版本')
PY

echo "==> [2/5] 校验本地打包"
./node_modules/.bin/wrangler deploy --dry-run --outdir /tmp/one-agent-dryrun >/dev/null
echo "   dry-run 通过"

echo "==> [3/5] 写入查询密钥 secret"
printf '%s' "$LOG_QUERY_KEY" | ./node_modules/.bin/wrangler secret put LOG_QUERY_KEY 2>&1 | tail -4

echo "==> [4/5] 部署 Worker + 静态资源"
./node_modules/.bin/wrangler deploy 2>&1 | tail -25

echo "==> [5/5] 记录部署后版本"
curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/workers/scripts/one-agent/deployments" \
  > .secrets/postdeploy-deployments.json
python3 - <<'PY'
import json
d=json.load(open('.secrets/postdeploy-deployments.json'))
for dep in ((d.get('result') or {}).get('deployments') or [])[:1]:
    print('   新生效版本:', dep['versions'][0]['version_id'])
PY
echo "==> 部署完成，请运行 scripts/verify_online.sh 验证"
