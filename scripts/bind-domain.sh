#!/usr/bin/env bash
# 将 newapi.stickland.top 绑定到 newapi Worker（自定义域，一次执行即可，幂等）
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?}"
: "${CLOUDFLARE_ACCOUNT_ID:?}"
ACC="$CLOUDFLARE_ACCOUNT_ID"
ZONE="f812619172e00882c6b4f5e269a2959f"   # stickland.top
HOST="newapi.stickland.top"

echo "==> 绑定自定义域 $HOST -> worker newapi"
curl -sS -X PUT \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/domains" \
  -d "{\"zone_id\":\"$ZONE\",\"hostname\":\"$HOST\",\"service\":\"newapi\",\"environment\":\"production\"}" \
  | python3 -c "
import json,sys
d=json.load(sys.stdin)
print('success:',d.get('success'))
if not d.get('success'): print('errors:',json.dumps(d.get('errors'),ensure_ascii=False))
else: print('hostname:',(d.get('result') or {}).get('hostname'))
"
