#!/usr/bin/env bash
# Targeted dark-mode suite: compile src + the darkmode test to a temp dir and
# run it with Node (same harness shape as run_oa_wave3_app_backtest.sh).
# OA_REPO_ROOT points at the real repo so public/ boot-shell audits read the
# live files; src/ is also copied next to the build for parity with the
# full-suite harness.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-darkmode-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_darkmode_20261205.test.tsx \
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
node --test "$OUT/tests/oa_darkmode_20261205.test.js"
