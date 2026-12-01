#!/usr/bin/env bash
# OA-P1-14C wiring slice backtest: compile the wired bridge, credential resolver,
# vault, pinned pre-wiring bridge fixture and the test to a temp dir, then run
# with Node's built-in test runner. Same pattern as the 14c2 / 57A runners;
# no package.json edit and no new npm dependency.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-secret-vault-wiring-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/host-bridge.ts \
  src/execution/host-credentials.ts \
  src/execution/secret-vault.ts \
  tests/fixtures/oa-vault-wiring/host-bridge-baseline.ts \
  tests/oa_secret_vault_wiring.test.ts \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_secret_vault_wiring.test.js"
