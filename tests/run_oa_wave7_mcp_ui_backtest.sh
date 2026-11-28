#!/usr/bin/env bash
# Wave 7 MCP UX backtest: compile the whole src tree + the MCP UI test to a
# temp dir and run it with Node. Mirrors tests/run_oa_wave3_app_backtest.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-wave7-mcp-ui-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/mcp_ui.test.ts \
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

node --test "$OUT/tests/mcp_ui.test.js"
