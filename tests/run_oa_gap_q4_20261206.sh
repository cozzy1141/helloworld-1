#!/usr/bin/env bash
# OA-GAP-Q4 directional suite: compile src + the Q4 tests (turn-level
# compaction/steering + Wave3 jsdom live path + F4 overflow shell face)
# to a temp dir and run them with Node. Same harness shape as
# run_oa_obs1_stopretry_20261205.sh.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-gap-q4-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_gap_q4_compaction_steering.test.ts \
  tests/oa_gap_q4_wave3_live.test.tsx \
  tests/oa_gapq4_f4_overflow.test.tsx \
  tests/oa_gap_q4q1_composite_prepare_next_turn.test.ts \
  tests/oa_obs1_stopretry_20261205.test.tsx \
  --outDir "$OUT" --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --jsx react-jsx \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable
TSC_STATUS=$?
if [ "$TSC_STATUS" -ne 0 ]; then
  echo "warning: tsc reported issues (exit $TSC_STATUS); see above." >&2
fi

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
cp -r src "$OUT/src" 2>/dev/null || true

export OA_REPO_ROOT="$(pwd)"
node --test \
  "$OUT/tests/oa_gap_q4_compaction_steering.test.js" \
  "$OUT/tests/oa_gap_q4_wave3_live.test.js" \
  "$OUT/tests/oa_gapq4_f4_overflow.test.js" \
  "$OUT/tests/oa_gap_q4q1_composite_prepare_next_turn.test.js" \
  "$OUT/tests/oa_obs1_stopretry_20261205.test.js"
