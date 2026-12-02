#!/usr/bin/env bash
# Independent S5=A green-side verification (lane oa-mcp-s5-verify-20261202).
# Compiles the tested `worker/src/mcp.ts` and runs THIS lane's own assertions.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT="${OUT:-/tmp/oa-mcp-s5-verify-green}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"; mkdir -p "$OUT"
"$TSC" \
  worker/src/mcp.ts worker/src/allowlist.ts worker/src/ratelimit.ts \
  tests/api-collection/s5-verify-green.test.ts \
  --outDir "$OUT" --rootDir . --target ES2022 --module ESNext \
  --moduleResolution Bundler --strict --skipLibCheck \
  --rewriteRelativeImportExtensions --types node --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
node --test "$OUT/tests/api-collection/s5-verify-green.test.js"
