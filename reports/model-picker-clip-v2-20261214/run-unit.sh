#!/usr/bin/env bash
# Unit tests for the model picker (pure modules only — no jsdom).
#
# The repo is `"type": "commonjs"`, so Node's `--experimental-strip-types`
# cannot resolve named ESM exports from `.ts` sources. Bundling with the
# repo-local esbuild into a temp dir keeps the run hermetic and fast:
#
#   reports/model-picker-clip-v2-20261214/run-unit.sh
#
# Every test command is wrapped in `timeout` so a stalled jsdom/React test can
# never wedge the lane (see the 4797 leftover).
set -uo pipefail
cd "$(dirname "$0")/../.."
out="${TMPDIR:-/tmp}/lane-oa-picker-clip-v2/unit"
mkdir -p "$out"
ln -sfn "$PWD/node_modules" "$out/node_modules"

timeout 120 ./node_modules/.bin/esbuild \
  tests/model_picker_clip_v2_20261214.test.ts \
  tests/model_picker_grouping_20261214.test.ts \
  --bundle --platform=node --format=esm --packages=external \
  --outdir="$out" --out-extension:.js=.mjs --log-level=error || exit 1

timeout 180 node --test "$out/model_picker_clip_v2_20261214.test.mjs" "$out/model_picker_grouping_20261214.test.mjs"
status=$?

# jsdom-driven suites (composer_model_menu, oa_error_toast_v2) time out in this
# container on origin/beta 705c692 as well; they are reported, not gated here.
exit $status
