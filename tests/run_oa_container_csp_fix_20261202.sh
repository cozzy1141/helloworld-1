#!/usr/bin/env bash
# OA-CSPFIX runner (`reports/oa-container-csp-fix-20261202.md` §F1/§F2).
# Same recipe as the other one-shot harnesses: tsc → {"type":"module"} → node --test.
# Only this test file is compiled/run; it reads `src/index.js` as text (no worker import),
# so the Worker bundle stays byte-identical apart from the CSP/badge edit under review.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-cspfix-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"
TEST_FILE="tests/oa_container_csp_fix_20261202.test.ts"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" "$TEST_FILE" \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable
TSC_STATUS=$?
if [ "$TSC_STATUS" -ne 0 ]; then
  echo "error: tsc failed for $TEST_FILE (exit $TSC_STATUS)" >&2
  exit "$TSC_STATUS"
fi

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
export OA_REPO_ROOT="$(pwd)"
exec node --test "$OUT/${TEST_FILE%.ts}.js"
