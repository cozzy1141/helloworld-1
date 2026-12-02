#!/usr/bin/env bash
# V2 RED BASELINE: build the same assertions against main 1048ba0's mcp.ts.
# The baseline source is extracted with `git show` (no checkout of main), then
# compiled in a throwaway tree. Nothing here is committed except this script.
set -euo pipefail
cd "$(dirname "$0")/../.."

BASE="${BASE:-1048ba020f5e45a29de7d7efb8b4546ba9f6b914}"
TMP="${TMP:-/tmp/oa-mcp-s5-verify-baseline-src}"
OUT="${OUT:-/tmp/oa-mcp-s5-verify-baseline-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$TMP" "$OUT"; mkdir -p "$TMP/worker/src" "$TMP/tests/api-collection" "$OUT"
git show "$BASE:worker/src/mcp.ts" > "$TMP/worker/src/mcp.ts"
git show "$BASE:worker/src/allowlist.ts" > "$TMP/worker/src/allowlist.ts"
git show "$BASE:worker/src/ratelimit.ts" > "$TMP/worker/src/ratelimit.ts"
git show "$BASE:worker/src/d1log.ts" > "$TMP/worker/src/d1log.ts"
cp tests/api-collection/s5-verify-baseline.test.ts "$TMP/tests/api-collection/"

"$TSC" \
  "$TMP/worker/src/mcp.ts" "$TMP/worker/src/allowlist.ts" "$TMP/worker/src/ratelimit.ts" "$TMP/worker/src/d1log.ts" \
  "$TMP/tests/api-collection/s5-verify-baseline.test.ts" \
  --outDir "$OUT" --rootDir "$TMP" --target ES2022 --module ESNext \
  --moduleResolution Bundler --strict --skipLibCheck \
  --rewriteRelativeImportExtensions --types node --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
node --test "$OUT/tests/api-collection/s5-verify-baseline.test.js"
