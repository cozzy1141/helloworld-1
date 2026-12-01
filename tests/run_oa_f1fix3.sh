#!/usr/bin/env bash
# F1 round-3 focused gate: compile the SecretSink / redaction / SessionStore /
# history / search seam plus the truncation+rotation regressions, then run with
# Node's built-in test runner. Same tsc+node pattern as the other OA harnesses.
# OUT must be tree-specific (no shared build dir between trees).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:?set OUT to a tree-specific build dir}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" tests/f1fix3_truncation_rotation.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

exec node --test "$OUT/tests/f1fix3_truncation_rotation.test.js"
