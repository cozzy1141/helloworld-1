#!/usr/bin/env bash
# Acceptance for UNICOM-MCP-FAILOVER-DONE (2026-12-24).
#
# Production shape (desensitized): unicom-win resident selected with a
# known-bad codeg-mcp wrapper (primary+fallback install exit=1); old code
# ended outcome=fatal error_code=mcp_tunnel_failed without a short breaker
# or candidate switch, and the lane settled cancelled/no-external.
#
# The fixture is injected with `go test -overlay` so the exact same test can
# be run against the pre-fix tree (RED) and the fixed tree (GREEN). It drives
# the real runTargets decision path against real fake-lease HTTP servers;
# only the wrapper install/verify exec is synthesized by a proxy, so the
# test host never writes /usr/local/bin/codeg-mcp.
#
# Usage: scripts/acceptance-unicom-mcp-tunnel-failover-20261224.sh <repo-dir>
set -euo pipefail
repo_arg="${1:?usage: $0 <repo-dir>}"
repo="$(cd "$repo_arg" && pwd)"
script_dir="$(cd "$(dirname "$0")" && pwd)"
fixture="$script_dir/acceptance/unicom-mcp-tunnel-failover-20261224/mcp_tunnel_failover_fixture_test.go.fixture"
[ -f "$fixture" ] || { echo "fixture missing: $fixture" >&2; exit 2; }
tmp="$(mktemp -d "${TMPDIR:-/tmp}/acc-unicom-mcp-failover-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
overlay="$tmp/overlay.json"
python3 - "$fixture" "$repo/cmd/acp-remote/zz_acceptance_mcp_failover_test.go" "$overlay" <<'PY'
import json, sys
fixture, target, out = sys.argv[1:4]
json.dump({"Replace": {target: fixture}}, open(out, "w"))
PY
fail=0; pass=0
run_case() {
  local name="$1"; shift
  local log="$tmp/$name.log"; local rc=0
  set +e; "$@" >"$log" 2>&1; rc=$?; set -e
  echo "=== CASE $name rc=$rc ==="
  grep -E '^(=== RUN|--- (PASS|FAIL)|PASS|FAIL|ok  )' "$log" || tail -20 "$log"
  if [ "$rc" -eq 0 ]; then echo "=== RESULT $name PASS ==="; pass=$((pass+1)); else echo "=== RESULT $name FAIL rc=$rc ==="; fail=$((fail+1)); fi
}
case_go() {
  local pattern="$1"
  (cd "$repo" && go test -overlay "$overlay" ./cmd/acp-remote -run "$pattern" -count=1 -v)
}
echo "repo=$repo head=$(git -C "$repo" rev-parse --short HEAD) branch=$(git -C "$repo" symbolic-ref --short -q HEAD || echo detached)"
# fail-first -> green: single bad-wrapper candidate must not fatal; dual must
# switch and keep the broken backend in the short breaker.
run_case f2p_mcp_single_nonfatal case_go '^TestAcceptanceMCPTunnelSingleCandidateNonFatalBackoff$'
run_case f2p_mcp_dual_failover case_go '^TestAcceptanceMCPTunnelDualCandidateFailsOverAndBreakersFirst$'
# pass-to-pass: explicit terminal no-silent-degrade and next-lease semantics.
run_case p2p_mcp_terminal_explicit case_go '^TestMCPTunnelFailureTerminalExplicitNoLocalFallback$'
run_case p2p_mcp_next_lease case_go '^TestMCPTunnelFailureStepsToNextLease$'
run_case p2p_spawn_breaker_unit case_go '^(TestArtifactBreakerShortTTLSkipAndExpiry|TestRemoteTargetsSkipsOpenArtifactBreaker|TestSpawnBudgetF2CanceledContextNeverNextOrBreaker)$'
echo "=== SUMMARY pass=$pass fail=$fail ==="
[ "$fail" -eq 0 ]
