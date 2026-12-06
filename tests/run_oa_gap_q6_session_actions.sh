#!/usr/bin/env bash
# OA-GAP-Q6 session actions: compile src + the Q6 regression tests to a
# temp dir and run them with Node. Same harness shape as the other
# run_oa_*.sh one-shot runners (full suite: run_oa_wave3_full_suite.sh).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-gap-q6-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_gap_q6_session_actions.test.ts \
  tests/oa_gap_q6_session_actions_ui.test.tsx \
  tests/session_manager.test.ts \
  tests/session_tree.test.tsx \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --jsx react-jsx \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
cp -r skills eslint-rules scripts "$OUT/" 2>/dev/null || true
cp -r src/. "$OUT/src/"

export OA_REPO_ROOT="$OUT"
node --test \
  "$OUT/tests/oa_gap_q6_session_actions.test.js" \
  "$OUT/tests/oa_gap_q6_session_actions_ui.test.js" \
  "$OUT/tests/session_manager.test.js" \
  "$OUT/tests/session_tree.test.js"
