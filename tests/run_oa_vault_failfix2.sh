#!/usr/bin/env bash
# Vault FAIL fixes regression (OA vault failfix2, 2026-12-01).
#
# Compiles the whole src tree + tests/oa_vault_failfix2.test.tsx to a temp dir
# and runs it with Node. Mirrors tests/run_oa_vault_write_contract.sh; only FAKE
# placeholder credentials are used, no browser and no network.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-vault-failfix2-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_vault_failfix2.test.tsx \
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

node --test "$OUT/tests/oa_vault_failfix2.test.js"
