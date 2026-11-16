#!/usr/bin/env bash
# 线上验证：关键路径 + 线上冒烟回测（不批量注入历史数据，不污染生产库）
set -euo pipefail
cd "$(dirname "$0")/.."
: "${LOG_QUERY_KEY:?请设置 LOG_QUERY_KEY}"
BASE="${BASE:-https://agent.stickland.top}"

echo "==> 关键路径可达性"
for p in / /logs.html /assets/index-c73e13ee40.js /assets/index-7282b95bd7.css \
         /assets/pi-tiktoken.js /assets/pi-logger-c5fd8d090d.js /assets/pi-log-viewer.js \
         /favicon.1e6bda1f.ico /robots.txt /sandbox /preview /container; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$BASE$p")
  printf '  %-38s %s\n' "$p" "$code"
done

echo "==> 线上冒烟回测"
python3 tests/backtest.py --base "$BASE" --mode online --key "$LOG_QUERY_KEY" \
  --settle 4 --out reports/backtest-online
