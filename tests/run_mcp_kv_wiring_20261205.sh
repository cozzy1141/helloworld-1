#!/usr/bin/env bash
# MCP 白名单「配置面三件套」回归（KV 绑定 / CI seed / 线上验证）。
# 与 tests/run_oa_mcp_*.sh 同款 harness（仓库根 package.json 是 CJS，故 tsc 编到临时目录再跑 ESM）。
# 纯静态检查：读 wrangler.toml / deploy.yml / scripts/*，不联网、不需要 CF 凭据。
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-mcp-kv-wiring-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  tests/mcp_kv_wiring_20261205.test.ts \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/mcp_kv_wiring_20261205.test.js"