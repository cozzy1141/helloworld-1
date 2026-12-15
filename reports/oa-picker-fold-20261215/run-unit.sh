#!/usr/bin/env bash
# Pure-module unit tests for picker default-collapse + shortcut dedup
# (OA-PICKER-FOLD-20261215).
#
#   reports/oa-picker-fold-20261215/run-unit.sh
#
# The repo is `"type": "commonjs"`, so bundle the TypeScript tests with the
# repo-local esbuild into /tmp and run them with `node --test`.
set -uo pipefail
cd "$(dirname "$0")/../.."
out="${TMPDIR:-/tmp}/lane-oa-picker-fold/unit"
mkdir -p "$out"
ln -sfn "$PWD/node_modules" "$out/node_modules"

timeout 120 ./node_modules/.bin/esbuild \
  tests/model_picker_fold_20261215.test.ts \
  tests/model_picker_auto_pin_20261214.test.ts \
  tests/model_picker_clip_v2_20261214.test.ts \
  tests/model_picker_grouping_20261214.test.ts \
  --bundle --platform=node --format=esm --packages=external \
  --outdir="$out" --out-extension:.js=.mjs --log-level=error || exit 1

timeout 180 node --test \
  "$out/model_picker_fold_20261215.test.mjs" \
  "$out/model_picker_auto_pin_20261214.test.mjs" \
  "$out/model_picker_clip_v2_20261214.test.mjs" \
  "$out/model_picker_grouping_20261214.test.mjs"
