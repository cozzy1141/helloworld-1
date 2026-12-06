#!/usr/bin/env bash
# OA-LAB-DV1 runner (reports/oa-lab-dv1-20261206.md).
# Same recipe as the other one-shot harnesses: tsc -> {"type":"module"} -> node --test.
# The test reads src/index.js as text, drives LAB_HTML in jsdom with a fake
# WebContainer factory, and runs the extracted static server.js under node.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-lab-dv1-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"
TEST_FILE="tests/oa_lab_dv1_20261206.test.ts"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" "$TEST_FILE" \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable
TSC_STATUS=$?
if [ "$TSC_STATUS" -ne 0 ]; then
  echo "error: tsc failed for $TEST_FILE (exit $TSC_STATUS)" >&2
  exit "$TSC_STATUS"
fi

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
export OA_REPO_ROOT="$(pwd)"
exec node --test "$OUT/${TEST_FILE%.ts}.js"
