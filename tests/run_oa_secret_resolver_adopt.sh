#!/usr/bin/env bash
# OA-P1-14C third slice: compile the provider credential seam, the reusable
# resolver/vault/bridge, the baseline fixture and the new test to a temp dir,
# then run with Node's built-in test runner. No package.json edit, no new npm
# dependency; mirrors tests/run_oa_secret_vault_wiring.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-secret-resolver-adopt-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/host-bridge.ts \
  src/execution/host-credentials.ts \
  src/execution/secret-vault.ts \
  src/providers/credential.ts \
  tests/fixtures/oa-resolver-adopt/provider-baseline.ts \
  tests/oa_secret_resolver_adopt.test.ts \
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

node --test "$OUT/tests/oa_secret_resolver_adopt.test.js"
