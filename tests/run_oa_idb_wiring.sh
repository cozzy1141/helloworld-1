#!/usr/bin/env bash
# Node-side gate for the async SnapshotStorage <- IndexedDB wiring.
# No new npm dependency: tsc (already present) emits ES modules, node:test runs them.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-idb-wiring-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/capability-snapshot.ts \
  src/execution/idb-adapter.ts \
  src/execution/secret-vault.ts \
  src/execution/snapshot-storage-async.ts \
  tests/oa_idb_wiring.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable || exit 1

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_idb_wiring.test.js"
