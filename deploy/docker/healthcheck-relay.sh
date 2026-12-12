#!/bin/sh
# 分发端健康检查：每个注册端口的 /v1/health 都能响应才算健康（空载也是 200）。
#
# 单 group 部署沿用 RELAY_LISTEN；合并后的多 group 部署用逗号分隔的
# RELAY_HEALTH_PORTS（例如 18881；三组全开时为 18880,18881,18882，必须与 canonical 规格一致）。任何一个端口不通即判不健康，
# 避免“主 group 活着、colab group 悄悄没起来”被误报为正常。
set -eu
ports="${RELAY_HEALTH_PORTS:-}"
if [ -z "$ports" ]; then
	listen="${RELAY_LISTEN:-:8780}"
	ports="${listen##*:}"
	[ -n "$ports" ] || ports=8780
fi
old_ifs=$IFS
IFS=', '
for port in $ports; do
	[ -n "$port" ] || continue
	wget -q -T 2 -O /dev/null "http://127.0.0.1:${port}/v1/health" 2>/dev/null || {
		IFS=$old_ifs
		exit 1
	}
done
IFS=$old_ifs
