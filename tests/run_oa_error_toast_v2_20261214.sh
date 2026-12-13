#!/usr/bin/env bash
# OA-ERROR-TOAST-V2 (2026-12-14): compile src + the regression test to a temp
# dir and run it with Node. Same harness shape as run_oa_obs1_stopretry_20261205.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/lane-oa-error-toast-v2/build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_error_toast_v2_20261214.test.tsx \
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

node --test "$OUT/tests/oa_error_toast_v2_20261214.test.js"
