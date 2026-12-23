#!/usr/bin/env bash
# Broker packfile invariant acceptance.
#
# Contract: the broker only mints, authorizes and enforces ref_allow; packfile
# bytes never cross it (direct fetch, ref-only push).
#
#   ./run.sh --self-test   # current shape: PASS_TO_PASS pass, FAIL_TO_PASS fails
#   ./run.sh --strict      # target shape: every subtest must pass
#
# Exit codes: 0 expectation met, 1 expectation not met, 2 setup failure.
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
MODE=self-test
case "${1:-}" in
  ""|--self-test) MODE=self-test ;;
  --strict) MODE=strict ;;
  -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

cd "$ROOT" || exit 2
OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT

echo "== broker packfile invariant ($MODE) =="
echo "cmd: go test -tags packinvariant ./internal/credbroker/ -run '^TestPackfileInvariant$' -count=1 -v"
go test -tags packinvariant ./internal/credbroker/ -run '^TestPackfileInvariant$' -count=1 -v -timeout 240s 2>&1 | tee "$OUT"
rc=${PIPESTATUS[0]}

if [ "$MODE" = self-test ]; then
  fail=0
  [ "$rc" -ne 0 ] || { echo "SELF-TEST: expected the current shape to FAIL, got rc=0" >&2; fail=1; }
  grep -q -- '--- PASS: TestPackfileInvariant/DirectFetchRC0' "$OUT" || { echo "SELF-TEST: DirectFetchRC0 did not pass" >&2; fail=1; }
  grep -q -- '--- PASS: TestPackfileInvariant/PushViaBrokerRefUpdate' "$OUT" || { echo "SELF-TEST: PushViaBrokerRefUpdate did not pass" >&2; fail=1; }
  grep -q -- '--- FAIL: TestPackfileInvariant/BrokerForwardedPackBytesZero' "$OUT" || { echo "SELF-TEST: BrokerForwardedPackBytesZero did not fail (invariant may now hold; rerun --strict)" >&2; fail=1; }
  if [ "$fail" -ne 0 ]; then
    echo "SELF_TEST_RC=1"
    exit 1
  fi
  echo "SELF_TEST_OK current-shape FAIL_TO_PASS is red, PASS_TO_PASS is green"
  exit 0
fi

if [ "$rc" -ne 0 ]; then
  echo "STRICT_RC=1 invariant not satisfied (BLOCKED-DEP until the cred change lands)" >&2
  exit 1
fi
echo "STRICT_OK broker forwarded no pack bytes"
