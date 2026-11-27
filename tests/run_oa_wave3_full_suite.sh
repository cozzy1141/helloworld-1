#!/usr/bin/env bash
# Full TypeScript suite (all src + all tests) for the Wave 3 gate.
#
# Mirrors the per-wave harnesses: tsc emits to a temp dir, a {"type":"module"}
# package.json is dropped next to the output, and node_modules is symlinked from
# the repo. Non-TS fixtures the tests read at runtime are copied in.
#
# The one-shot tsc emits despite a few PRE-EXISTING test-only type nits
# (providers_metering missing `at`, two untyped .mjs imports, a D1 mock shape).
# Those are outside the project tsconfig (which passes); runtime is authoritative
# here, so the compile step is non-fatal but reported.
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-full-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
mapfile -t TST < <(find tests -maxdepth 1 -type f \( -name '*.ts' -o -name '*.tsx' \) | sort)

"$TSC" "${SRC[@]}" "${TST[@]}" \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable
TSC_STATUS=$?
if [ "$TSC_STATUS" -ne 0 ]; then
  echo "warning: tsc reported issues (exit $TSC_STATUS); see above. Project gates live in tsconfig(.app).json." >&2
fi

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
cp -r skills eslint-rules scripts "$OUT/"
cp -r src/. "$OUT/src/"

export OA_REPO_ROOT="$OUT"
exec node --test "$OUT/tests/"*.test.js