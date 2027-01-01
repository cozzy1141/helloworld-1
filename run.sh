#!/usr/bin/env bash
# 一键全流程：建索引（增量）→ 回捞源码 → 导出 → 统计
# 用法: ./run.sh [fetch_limit] [rate] [concurrency]
#
# 关于 enrich（详情页补 tags/浏览量/更新数）：**已移出本热路径**。
# 验证流水线（validate/）对 enrich 字段 0 引用，它只影响「按标签搜策略」和
# 导出的 tags/views 两列，所以不再每批都跑（每批约 130s，纯浪费）。
# 需要补详情时手工跑一次（enrich 走 www.tradingview.com，与 fetch 的
# pine-facade 是不同 host 的限速桶，可与下一批 fetch 并行；别和 discover 同时挤）：
#   .venv/bin/python tv_crawl.py --rate 2.0 --concurrency 4 --jitter 0 enrich --limit 200
# 服务端 `python3 tv_api.py` 的 /jobs/enrich 端点也仍然可用。
#
# --jitter 0：HostLimiter 的抖动是**单边加在间隔上**的（gap = 1/rate + U(0, jitter)），
# rate=2.0、jitter=0.3 时平均间隔 0.65s、有效速率只有 1.54/s。归零后回到 2/s
# （50 条约 32s → 25s）。要恢复随机性就去掉这个参数。
set -euo pipefail
cd "$(dirname "$0")"
LIMIT="${1:-200}"
RATE="${2:-2.0}"
CONC="${3:-4}"

# 依赖装在 .venv（见方案第 0 步）；系统 python 没有 httpx/pandas，优先用 venv。
PY="${PY:-}"
if [[ -z "$PY" ]]; then
  if [[ -x .venv/bin/python ]]; then PY=.venv/bin/python; else PY=python3; fi
fi

FLAGS=(--rate "$RATE" --concurrency "$CONC" --jitter 0)

"$PY" tv_crawl.py "${FLAGS[@]}" discover --type strategies --sort recent_extended
"$PY" tv_crawl.py "${FLAGS[@]}" fetch --limit "$LIMIT"
"$PY" tv_crawl.py export --format jsonl,csv --strategy-only
"$PY" tv_crawl.py stats
