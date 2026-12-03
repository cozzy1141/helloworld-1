#!/usr/bin/env bash
# Lane gate for OA-HISTORY-SLICE: history list/restore/delete entry points on
# real persistence (durable store + localStorage mirror) and the secret surface.
# Same convention as tests/run_oa_idb_wiring.sh: tsc emits ES modules to a temp
# dir, node:test runs them. No new dependency.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-history-wiring-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" "${SRC[@]}" tests/oa_history_wiring_20261203.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable || exit 1

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
# The secret-surface test hashes the source bytes, which live in the repo.
cp -r src "$OUT/"

OA_REPO_ROOT="$(pwd)" node --test "$OUT/tests/oa_history_wiring_20261203.test.js"
