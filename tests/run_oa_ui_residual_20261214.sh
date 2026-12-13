#!/usr/bin/env bash
# OA-UI-RESIDUAL-20261214 (2026-12-14): compile src + the lane test to a temp
# dir and run it with Node. Same harness shape as the other run_oa_*.sh scripts.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/lane-oa-ui-residual/build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_ui_residual_20261214.test.tsx \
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

node --test "$OUT/tests/oa_ui_residual_20261214.test.js"
