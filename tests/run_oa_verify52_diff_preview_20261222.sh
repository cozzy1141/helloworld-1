#!/usr/bin/env bash
# Focused real-DOM gate for OA-VERIFY52-DIFF-PREVIEW.
# Same convention as the other run_oa_*.sh harnesses: tsc emit -> node --test.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/lane-oa-verify52-61e3e43b/build/focused}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" "${SRC[@]}" tests/oa_verify52_diff_preview_20261222.test.tsx \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable || exit 1

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_verify52_diff_preview_20261222.test.js"
