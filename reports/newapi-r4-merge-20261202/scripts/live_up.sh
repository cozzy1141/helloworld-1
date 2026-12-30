#!/usr/bin/env bash
# R4 合入 lane：本地活服务装置（G3 回测用）
# 与 2046 fresh_side.sh 的差异：不使用 --persist-to，让 `wrangler dev` 与
# tests/backtest.py 的自动 reseed（scripts/seed.py --local，默认 .wrangler/state）
# 指向同一 D1 状态。
# 用法: live_up.sh <tree_dir> <port> <inspector_port>
set -uo pipefail
T=$1; PORT=$2; IP=$3
export WRANGLER_SEND_METRICS=false CI=1
cd "$T" || exit 1
rm -rf .wrangler
./node_modules/.bin/wrangler d1 execute newapi-db --local --file schema.sql -y >/dev/null 2>&1 \
  || { echo "SCHEMA-FAIL"; exit 1; }
nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port "$PORT" --inspector-port "$IP" \
 --var GITHUB_OAUTH_MOCK:1 --var OAUTH_MOCK:1 --var EMAIL_VERIFY_ENABLED:true --var EMAIL_MOCK:1 \
 --var JWT_SECRET:dev-only-insecure-secret-change-me --var COOKIE_SECURE:false \
 --var SSRF_PROTECTION_ENABLED:false --var SSRF_ALLOW_PRIVATE_IP:true > "/tmp/wr-$PORT.log" 2>&1 &
for i in $(seq 1 45); do
  sleep 2
  code=$(timeout 3 curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/status" 2>/dev/null)
  [ "$code" = "200" ] && { echo "UP port=$PORT in $((i*2))s"; exit 0; }
done
echo "DOWN port=$PORT"; tail -5 "/tmp/wr-$PORT.log"; exit 1
