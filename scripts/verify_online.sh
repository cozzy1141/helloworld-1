#!/usr/bin/env bash
# 线上验证：关键路径 + 入口/bundle 校验 + 线上冒烟回测（不批量注入历史数据，不污染生产库）
set -euo pipefail
cd "$(dirname "$0")/.."
: "${LOG_QUERY_KEY:?请设置 LOG_QUERY_KEY}"
BASE="${BASE:-https://agent.stickland.top}"

echo "==> 关键路径可达性"
for p in / /logs.html /assets/pi-tiktoken.js /assets/pi-logger-c5fd8d090d.js \
         /assets/pi-log-viewer.js /favicon.1e6bda1f.ico /robots.txt /sandbox /preview /container; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$BASE$p")
  printf '  %-38s %s\n' "$p" "$code"
done

# 入口不再写死文件名（旧谱系那个硬编码入口资产已移除）：
# 从线上 index.html 解析 type="module" 主入口，要求它已切到本次发布的
# wave3-app-*.js，并且该 bundle 内不再有旧默认网关/旧标题字样。
echo "==> 线上入口与 bundle 校验"
index_html=$(curl -sS --max-time 30 "$BASE/")
entry=$(printf '%s\n' "$index_html" \
  | grep 'type="module"' \
  | grep -oE 'src="/assets/[^"]+\.js"' \
  | head -1 \
  | sed -E 's#src="/assets/##; s#"$##')
if [ -z "$entry" ]; then
  echo "线上 index.html 里没有找到 type=\"module\" 主 JS 入口" >&2
  exit 1
fi
printf '  线上入口: /assets/%s\n' "$entry"
case "$entry" in
  wave3-app-*.js) ;;
  *)
    echo "线上入口仍是旧谱系（期望 wave3-app-*.js，实际 $entry）：Wave 3 bundle 未上线" >&2
    exit 1
    ;;
esac

local_entry=$(python3 scripts/wave3_entry.py resolve --index public/index.html)
printf '  本地入口: /assets/%s\n' "$local_entry"
if [ "$entry" != "$local_entry" ]; then
  echo "线上入口与本地构建入口不一致：线上 $entry / 本地 $local_entry（部署未生效）" >&2
  exit 1
fi

bundle_code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 60 "$BASE/assets/$entry")
printf '  %-38s %s\n' "/assets/$entry" "$bundle_code"
if [ "$bundle_code" != "200" ]; then
  echo "线上入口 bundle 不可达：/assets/$entry -> $bundle_code" >&2
  exit 1
fi
bundle=$(curl -sS --max-time 60 "$BASE/assets/$entry")
for stale in moxuna WorkBuddy; do
  if printf '%s' "$bundle" | grep -qi "$stale"; then
    echo "线上 bundle 仍含 $stale（旧包未替换）" >&2
    exit 1
  fi
done
echo "  线上 bundle 无 moxuna/WorkBuddy 命中"

echo "==> 线上冒烟回测"
python3 tests/backtest.py --base "$BASE" --mode online --key "$LOG_QUERY_KEY" \
  --settle 4 --out reports/backtest-online
