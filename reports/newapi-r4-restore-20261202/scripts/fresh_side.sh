#!/usr/bin/env bash
# TESTCHAIN-R4 有服务侧一次性环境（本 lane 自写；装置参数沿用 reports/nq02-const-verify-20261202 §6.2 已登记口径）
# fresh state → schema → seed → wrangler dev → 探测 /api/status
# 用法: fresh_side.sh <tree_dir> <state_dir> <port> <inspector_port>
set -uo pipefail
T=$1; ST=$2; PORT=$3; IP=$4
export WRANGLER_SEND_METRICS=false CI=1
cd "$T" || exit 1
rm -rf "$ST" .wrangler
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to "$ST" --file schema.sql -y >/dev/null 2>&1 || { echo "SCHEMA-FAIL"; exit 1; }
python3 -c "import sys;sys.path.insert(0,'scripts');import seed;open('$ST.seed.sql','w').write(seed.build_sql('AdminPass123!'))" || exit 1
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to "$ST" --file "$ST.seed.sql" -y >/dev/null 2>&1 || { echo "SEED-FAIL"; exit 1; }
nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port "$PORT" --inspector-port "$IP" --persist-to "$ST" \
 --var GITHUB_OAUTH_MOCK:1 --var OAUTH_MOCK:1 --var EMAIL_VERIFY_ENABLED:true --var EMAIL_MOCK:1 \
 --var JWT_SECRET:dev-only-insecure-secret-change-me --var COOKIE_SECURE:false \
 --var SSRF_PROTECTION_ENABLED:false --var SSRF_ALLOW_PRIVATE_IP:true > "/tmp/wr-$PORT.log" 2>&1 &
for i in $(seq 1 45); do sleep 2; code=$(timeout 3 curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/status" 2>/dev/null); [ "$code" = "200" ] && { echo "UP port=$PORT in $((i*2))s"; exit 0; }; done
echo "DOWN port=$PORT"; tail -5 "/tmp/wr-$PORT.log"; exit 1
