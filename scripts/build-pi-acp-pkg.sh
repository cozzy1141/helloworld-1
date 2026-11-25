#!/usr/bin/env bash
# Build a single-file bundle of the MCP-patched pi-acp adapter.
#
# Why a bundle (not the npm package tree):
#   The colab-lab artifact installer (_install_tar) only extracts individual
#   FILES by basename into dest_dir; it cannot install a directory tree
#   (dist/ + node_modules/). So we bundle dist/index.js and all of its
#   dependencies into one self-contained CJS file that can be shipped as
#   kind=file and exec'd directly (it keeps its #!/usr/bin/env node shebang).
#   CJS (not ESM): the bundle contains dynamic require() calls that esbuild
#   emits as __require; under a .mjs/ESM load require is undefined and
#   __require throws `Dynamic require of "child_process" is not supported`,
#   killing the adapter at startup. As .cjs Node loads it as CJS and
#   __require delegates to the real require.
#
# Input:
#   - npm pi-acp@0.0.35 (pristine)
#   - deploy/docker/pi-acp-mcp-patched-dist.js (MCP patch: pristine pi-acp
#     accepts MCP servers in ACP params but never wires them to pi; the
#     patched dist writes session MCP servers to <cwd>/.pi/mcp.json with
#     "exposure": "direct" and spawns pi with --approve)
#
# Output:
#   - pi-acp-pkg.cjs (single-file CJS bundle, executable, ~590KB)
#   - pi-acp-pkg.cjs.sha256
#
# Usage:
#   scripts/build-pi-acp-pkg.sh [output-dir]
#   (default output-dir is the repo root's dist/ or the current directory)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PATCHED_DIST="$REPO_ROOT/deploy/docker/pi-acp-mcp-patched-dist.js"
OUT_DIR="${1:-$REPO_ROOT/dist}"
PI_ACP_VERSION="${PI_ACP_VERSION:-0.0.35}"

if [ ! -f "$PATCHED_DIST" ]; then
  echo "missing patched dist: $PATCHED_DIST" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> npm install pi-acp@$PI_ACP_VERSION"
npm install --prefix "$WORK" --no-audit --no-fund "pi-acp@$PI_ACP_VERSION" >/dev/null

echo "==> overlay MCP-patched dist"
cp "$PATCHED_DIST" "$WORK/node_modules/pi-acp/dist/index.js"
PATCH_SHA="$(sha256sum "$WORK/node_modules/pi-acp/dist/index.js" | cut -d' ' -f1)"
echo "    patched dist sha256: $PATCH_SHA"

echo "==> rewrite top-level await import (esbuild --format=cjs rejects it)"
# pi-acp's dist lazy-loads child_process with a module-top-level
# `await import()` in the --terminal-login branch. A builtin require() is
# equivalent there, and the other two `await import()` occurrences are
# inside async functions, which CJS output supports. Patch the work copy
# only; the committed patched dist is left untouched.
sed -i 's|await import("child_process")|require("child_process")|' \
  "$WORK/node_modules/pi-acp/dist/index.js"
if grep -q 'await import("child_process")' "$WORK/node_modules/pi-acp/dist/index.js"; then
  echo "top-level await import still present after rewrite" >&2
  exit 1
fi

echo "==> bundle with esbuild"
npm install --prefix "$WORK" --no-audit --no-fund esbuild >/dev/null
"$WORK/node_modules/.bin/esbuild" \
  "$WORK/node_modules/pi-acp/dist/index.js" \
  --bundle --platform=node --format=cjs \
  --outfile="$WORK/pi-acp-pkg.cjs"

echo "==> node --check"
node --check "$WORK/pi-acp-pkg.cjs"

mkdir -p "$OUT_DIR"
cp "$WORK/pi-acp-pkg.cjs" "$OUT_DIR/pi-acp-pkg.cjs"
chmod 0755 "$OUT_DIR/pi-acp-pkg.cjs"
( cd "$OUT_DIR" && sha256sum pi-acp-pkg.cjs > pi-acp-pkg.cjs.sha256 )

echo "==> done"
ls -l "$OUT_DIR/pi-acp-pkg.cjs"
cat "$OUT_DIR/pi-acp-pkg.cjs.sha256"
