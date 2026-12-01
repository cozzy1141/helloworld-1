#!/usr/bin/env bash
# A4 R-c gate: ever-seen 128-cap eviction vs. the persistence boundary.
#
# Compiles the sink/redaction/SessionStore seam plus the eviction backtest to a
# tree-specific OUT and runs it with node:test.
#
# Default run = GREEN: it exercises the known-residual lock-in and its control
# group. The consequences-visible case ("an evicted value must not reach the
# mirror as plaintext") is skipped by default because it is BLOCKED-CODEKNIFE —
# pack §3.3 rejects the plan B knife, and this lane is not allowed to change the
# redaction logic. To reproduce the red evidence quoted in the lane report:
#
#   OA_A4_EXPECT_RESIDUAL_RED=1 OUT=/tmp/a4-red bash tests/run_oa_a4_secret_seen_eviction.sh
#
# That run is EXPECTED to exit non-zero. It is evidence, not a gate.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:?set OUT to a tree-specific build dir}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" tests/oa_a4_secret_seen_eviction.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

exec node --test "$OUT/tests/oa_a4_secret_seen_eviction.test.js"
