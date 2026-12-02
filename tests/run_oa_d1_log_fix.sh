#!/usr/bin/env bash
# OA D1 log fix (audit 1834 F2/F3/F4) — targeted harness.
#
# Same recipe as tests/run_oa_wave3_full_suite.sh (tsc emit + {"type":"module"} +
# node_modules symlink) but narrowed to the two files of this cut, so the red and
# green sides are directly comparable:
#
#   red   side: `git stash`-free — run against main@9ec43933 (before the fix)
#   green side: run on oa-d1-log-fix-20261202
#
# Usage: bash tests/run_oa_d1_log_fix.sh [test-file ...]
#   default test files: tests/oa_d1_log_fix_20261202.test.ts tests/oa_d1_log_hash_20261202.test.ts
set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-d1log-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

FILES=("$@")
if [ ${#FILES[@]} -eq 0 ]; then
  FILES=(tests/oa_d1_log_fix_20261202.test.ts tests/oa_d1_log_hash_20261202.test.ts)
fi

"$TSC" "${FILES[@]}" \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --jsx react-jsx --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM,DOM.Iterable
TSC_STATUS=$?
if [ "$TSC_STATUS" -ne 0 ]; then
  echo "tsc reported issues (exit $TSC_STATUS); see above. Runtime is authoritative here." >&2
fi

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

TARGETS=()
for file in "${FILES[@]}"; do
  TARGETS+=("$OUT/${file%.ts}.js")
done

exec node --test "${TARGETS[@]}"
