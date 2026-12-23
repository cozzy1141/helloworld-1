#!/usr/bin/env bash
# ETH-RX-GHPAGES acceptance: fail-first for repeated same-URL full pulls,
# then PASS_TO_PASS for artifact legacy, four-repo read/write, spawn and
# lane_notify surfaces.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
cd "$ROOT"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/eth-rx-ghpages.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

echo "== FAIL_TO_PASS: same URL short window must not repeat a full pull =="
go test ./internal/artifact -run 'TestEnsureHTTP' -count=1 -v

echo "== PASS_TO_PASS: artifact legacy behavior =="
go test ./internal/artifact -count=1

echo "== PASS_TO_PASS: four-repo lease read/write =="
go test ./internal/credbroker -run '^TestExactRepoFourRepoLeaseReadWriteE2E$' -count=1 -v

echo "== PASS_TO_PASS: deploy-canary four_repo_read registration =="
go test ./internal/bridgedb ./internal/stateowner -count=1

echo "== PASS_TO_PASS: spawn real entrypoint =="
go build -o "$TMP/acp-remote" ./cmd/acp-remote
"$TMP/acp-remote" -h >/dev/null 2>&1
echo "spawn acp-remote -h rc=0"

echo "== PASS_TO_PASS: lane_notify real inbox write =="
go run ./scripts/acceptance/task-tracking-s0-20261222/probe_lane_notify -root "$TMP/lane-inbox" | tail -n 1
test -n "$(find "$TMP/lane-inbox" -name '*.json' -type f -print -quit)"
echo "lane_notify inbox file present"

echo "ETH-RX-GHPAGES-DONE"
