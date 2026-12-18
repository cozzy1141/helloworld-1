#!/usr/bin/env bash
# Pure-module unit tests for the pinned Auto/Auto Router picker rows.
#
#   reports/oa-auto-pin-20261214/run-unit.sh
#
# The repo is `"type": "commonjs"`, so bundle the TypeScript tests with the
# repo-local esbuild into /tmp and run them with `node --test`.
set -uo pipefail
cd "$(dirname "$0")/../.."
out="${TMPDIR:-/tmp}/lane-oa-auto-pin/unit"
mkdir -p "$out"
ln -sfn "$PWD/node_modules" "$out/node_modules"

timeout 120 ./node_modules/.bin/esbuild \
  tests/model_picker_auto_pin_20261214.test.ts \
  tests/model_picker_clip_v2_20261214.test.ts \
  tests/model_picker_grouping_20261214.test.ts \
  --bundle --platform=node --format=esm --packages=external \
  --outdir="$out" --out-extension:.js=.mjs --log-level=error || exit 1

timeout 180 node --test \
  "$out/model_picker_auto_pin_20261214.test.mjs" \
  "$out/model_picker_clip_v2_20261214.test.mjs" \
  "$out/model_picker_grouping_20261214.test.mjs"
