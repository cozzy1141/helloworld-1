#!/usr/bin/env bash
# OA-P0-57A app-level host-health pin: compile the byte-exact 57A fixture
# sources and the test with tsc, then use Node's built-in test runner.
# Mirrors tests/run_oa_host_bridge_57a.sh; no package.json or dependency change.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-host-health-pin-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  tests/fixtures/oa-browser-evidence/source/execution/host-bridge.ts \
  tests/fixtures/oa-browser-evidence/source/app/host-health.ts \
  tests/oa_host_health_pin_20261130.test.ts \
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

node --test "$OUT/tests/oa_host_health_pin_20261130.test.js"
