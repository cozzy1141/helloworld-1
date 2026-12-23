#!/usr/bin/env bash
# relay 流级 zstd 验收：压缩比、双向流式、断连/半帧、已压缩直通、延迟预算，
# 以及 relay E2E 的 flag 三态 / 旧客户端明文互通 / per-face 计数。
# 结算时独立复跑；UNKNOWN 不算 PASS。
set -euo pipefail
cd "$(dirname "$0")/../.."

echo "== relayzstd codec acceptance =="
go test -count=1 -v -run '^TestAcceptance' ./internal/relayzstd

echo "== relay E2E acceptance =="
go test -count=1 -v -run '^TestRelayZstd' ./internal/relay

echo "== PASS_TO_PASS: relay/tunnel/relayctl baseline =="
go test -count=1 ./internal/relay ./internal/tunnel ./internal/relayctl
