#!/usr/bin/env bash
# Compile the Wave 1D UI/session/skills modules + D-group tests to a temp dir
# and run them with Node.
#
# The repo root package.json is CommonJS, so Node's native .ts stripping would
# load the sources as CJS. tsc (>= 5.7) rewrites the .ts import extensions to
# .js for the temp copy; we drop a {"type":"module"} package.json next to the
# output and symlink node_modules from /tmp (never into the repo).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-run-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/ui/DiffPreview.tsx \
  src/ui/Approval.tsx \
  src/ui/Terminal.tsx \
  src/ui/SessionTree.tsx \
  src/session/manager.ts \
  src/skills/loader.ts \
  src/agent/agent.ts \
  tests/diff_preview.test.tsx \
  tests/approval.test.tsx \
  tests/terminal.test.tsx \
  tests/session_manager.test.ts \
  tests/session_tree.test.tsx \
  tests/skills_loader.test.ts \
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
  --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
# The real skills/ tree is loaded by the skills test through OA_REPO_ROOT.
rm -rf "$OUT/skills"
cp -r "$(pwd)/skills" "$OUT/skills"
export OA_REPO_ROOT="$OUT"

node --test "$OUT/tests/"*.test.js