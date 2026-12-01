#!/usr/bin/env bash
# A4 R-b / R-b2 gate: MCP config write-failure visibility registration.
#
# Compiles the MCP seam plus the visibility backtest to a tree-specific OUT and
# runs it with node:test. Same tsc+node pattern as run_oa_vault_write_contract.sh;
# OUT is never shared with another tree.
#
# The cases in this file are intentional known-residual lock-ins (see the file
# header): they are green today because the residual is *pinned*, not fixed.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:?set OUT to a tree-specific build dir}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" tests/oa_mcp_persist_visibility.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

exec node --test "$OUT/tests/oa_mcp_persist_visibility.test.js"
