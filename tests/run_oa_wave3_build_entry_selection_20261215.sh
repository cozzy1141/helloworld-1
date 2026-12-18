#!/usr/bin/env bash
# OA-WAVE3-ENTRY-20261215: compile src + this regression test and run it.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/lane-oa-wave3-entry/build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_wave3_build_entry_selection_20261215.test.ts \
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
node --test "$OUT/tests/oa_wave3_build_entry_selection_20261215.test.js"
