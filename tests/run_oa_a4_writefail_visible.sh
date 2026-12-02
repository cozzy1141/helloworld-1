#!/usr/bin/env bash
# A4 R-b option B gate: write failures are visible (R-a / R-b / R-b2 / R-d′).
#
# New file for this lane (no existing test file is edited). Compiles the touched
# seams plus the visibility cases to a tree-specific OUT and runs them with
# node:test — same tsc+node pattern as run_oa_mcp_persist_visibility.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:?set OUT to a tree-specific build dir}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" tests/oa_a4_writefail_visible.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

exec node --test "$OUT/tests/oa_a4_writefail_visible.test.js"
