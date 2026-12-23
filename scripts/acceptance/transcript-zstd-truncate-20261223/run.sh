#!/usr/bin/env bash
# Acceptance for transcript zstd + tool_call_update truncation.
#
# Fail-first contract: the baseline run MUST fail (plaintext full surface),
# and the optimized run MUST pass. Before the implementation exists the
# optimized run fails, so this script is red; afterwards it is green.
set -uo pipefail
set -o pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/transcript-zstd-accept.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
PROBE=./scripts/acceptance/transcript-zstd-truncate-20261223/probe

echo "== baseline (expected RED: plaintext full) =="
set +e
go run "$PROBE" -mode baseline -dir "$TMP/base" -lanes 20 | tee "$TMP/base.out"
brc=${PIPESTATUS[0]}
set -e
if [ "$brc" -eq 0 ]; then
  echo "FAIL: baseline unexpectedly passed the traffic budget" >&2
  exit 1
fi
echo "baseline rc=$brc (expected non-zero)"

echo "== optimized (must be GREEN) =="
if ! go run "$PROBE" -mode optimized -dir "$TMP/opt" -lanes 20 -window 60s; then
  echo "FAIL: optimized transcript surface did not pass" >&2
  exit 1
fi
echo "ACCEPTANCE-GREEN"
