#!/usr/bin/env bash
# Focused contract gate for OA-VERIFY57 capability-snapshot.
# Same convention as the other run_oa_*.sh harnesses: tsc emit -> node --test.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-verify57/capability-snapshot/build/focused}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

# Only the module under test and its pure contract dependency are emitted;
# the test imports nothing else from src.
"$TSC" src/execution/capability-snapshot.ts src/execution/host-bridge.ts \
  tests/oa_verify57_capability_snapshot_20261223.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable || exit 1

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_verify57_capability_snapshot_20261223.test.js"
