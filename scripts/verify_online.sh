#!/usr/bin/env bash
# 线上冒烟 + 回测：先核对 /api/status 的 commit 标记，再对已部署的 Worker 跑完整回测套件
set -euo pipefail
cd "$(dirname "$0")/.."
: "${ADMIN_PASSWORD:?请设置 ADMIN_PASSWORD}"
BASE="${BASE:-https://newapi.stickland.top}"
echo "==> 线上回测: $BASE"

# ---- commit 标记核查 -------------------------------------------------------
# 正确的核查路由就是 Worker 自己的 /api/status（wrangler.toml 的 main = src/index.js，
# 路由定义见 src/index.js handleStatus，字段来源 src/build_info.js 的
# NEWAPI_COMMIT_SHA Worker var）。newapi.stickland.top 由 scripts/bind-domain.sh
# 绑定；其他域名（如 gptload.stickland.top）返回 ROUTE_NOT_FOUND 与本仓部署无关。
#
# 期望值优先级：NEWAPI_COMMIT_SHA（CI 显式传入）→ 当前检出 commit → 不比对具体值，
# 只要求不是 unknown/缺失。检查失败即视为「部署没落地或 commit 注入断了」。
echo "==> 线上 commit 标记核查: $BASE/api/status"
EXPECTED_COMMIT="${NEWAPI_COMMIT_SHA:-}"
if [ -z "$EXPECTED_COMMIT" ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  EXPECTED_COMMIT="$(git rev-parse HEAD 2>/dev/null || true)"
fi
export EXPECTED_COMMIT

# 新部署在多边缘生效有延迟：最多重试 6 次（约 30s）再判失败。
status_ok=0
for attempt in 1 2 3 4 5 6; do
  if curl -sS --max-time 15 "$BASE/api/status" | python3 -c '
import json, os, sys

expected = (os.environ.get("EXPECTED_COMMIT") or "").strip()
try:
    body = json.load(sys.stdin)
except Exception as exc:
    sys.exit(f"   /api/status 不是合法 JSON: {exc}")
data = body.get("data") if isinstance(body, dict) else None
if not isinstance(data, dict):
    sys.exit("   /api/status 缺少 data 字段")
commit = str(data.get("commit") or "").strip()
if not commit or commit == "unknown":
    sys.exit("   data.commit 缺失或为 unknown：部署未回传 commit（NEWAPI_COMMIT_SHA 注入未生效或部署没落地）")
if expected and commit != expected:
    sys.exit(f"   data.commit={commit} 与期望 {expected} 不一致：线上不是这次检出的代码")
print(f"   OK data.commit={commit}")
'; then
    status_ok=1
    break
  fi
  echo "   ...第 ${attempt}/6 次核查未通过，8s 后重试"
  sleep 8
done
if [ "$status_ok" != "1" ]; then
  echo "==> commit 标记核查失败：线上 /api/status 没有本次部署的 commit" >&2
  exit 1
fi

python3 tests/backtest.py --mode online --base "$BASE" --admin-password "$ADMIN_PASSWORD"
