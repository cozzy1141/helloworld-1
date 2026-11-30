#!/usr/bin/env bash
# OA-P1-14C second slice: local secret vault backtest (pure WebCrypto, no new deps).
# Mirrors tests/run_oa_capability_snapshot_14c.sh: tsc emits to a temp dir with
# rewritten .ts import extensions, a {"type":"module"} package file is dropped
# next to it, and node_modules is symlinked from the repo. No package.json edits.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-secret-vault-14c2-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/secret-vault.ts \
  tests/oa_secret_vault_14c2.test.ts \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable || exit 1

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_secret_vault_14c2.test.js"
STATUS=$?
echo "SCRIPT_EXIT=$STATUS"
exit "$STATUS"
