#!/usr/bin/env bash
# I4 real-MCP-server integration harness.
#
# Compiles the *real* browser client + Worker proxy sources to a temp dir and
# runs them against a standalone official-SDK MCP server process. No mocks.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO"

OUT="${I4_BUILD_OUT:-/tmp/i4-integration-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src worker -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/fixtures/i4-integration/harness.ts \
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
ln -sfn "$REPO/node_modules" "$OUT/node_modules"

exec node "$OUT/tests/fixtures/i4-integration/harness.js"
