#!/usr/bin/env bash
# OA vault provider-key write path targeted suite (OA-VAULT-KEYFIX).
# Compiles src + tests/oa_vault_providerkey_write.test.ts to a temp dir and runs it.
# Sentinel strings only; no browser, no network, no real credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-vault-providerkey-write-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_vault_providerkey_write.test.ts \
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

node --test "$OUT/tests/oa_vault_providerkey_write.test.js"
