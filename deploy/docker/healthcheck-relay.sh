#!/bin/sh
# 分发端健康检查：注册端点 /v1/health 能响应即健康（空载也是 200）。
set -eu
listen="${RELAY_LISTEN:-:8780}"
port="${listen##*:}"
[ -n "$port" ] || port=8780
wget -q -T 2 -O /dev/null "http://127.0.0.1:${port}/v1/health" 2>/dev/null
