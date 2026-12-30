#!/usr/bin/env bash
# newapi · 部署前置守卫（deploy preflight）
#
# 只做一件事：断言 deploy 需要的三个变量「已注入且非空」，否则立即失败。
# 变量值绝不打印、绝不落盘、绝不出现在日志里（CNB 会额外打码，但不能依赖它）。
#
# 变量来源（见 .cnb.yml 的 imports → cnb-keys/envs.yaml；GitHub 侧为 secrets）：
#   CLOUDFLARE_API_TOKEN  - wrangler 认证
#   CLOUDFLARE_ACCOUNT_ID - wrangler 目标账户
#   JWT_SECRET            - Worker secret（scripts/deploy.sh 用 wrangler secret put 注入）
#
# 判定规则与运行时守卫（src/jwt_secret.js）保持一致：
#   未设置 / 空串 / 纯空白 => 拦截。
# 单独成脚本是为了可被 tests/test_jwt_secret_wiring.mjs 直接执行断言。
set -euo pipefail

for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID JWT_SECRET; do
  # ${!name} 间接取值；:? 对「未设置」和「空串」都报错，消息里只有变量名。
  value="${!name:-}"
  if [ -z "${value//[[:space:]]/}" ]; then
    echo "deploy preflight: 环境变量 ${name} 未注入或为空，拒绝部署（不打印任何变量值）" >&2
    exit 1
  fi
  echo "deploy preflight: ${name} 已注入（值不输出）"
done

# JWT_SECRET 必须以 Worker secret 形式存在，绝不能退化成 wrangler.toml 的明文 var。
if grep -qE "^[[:space:]]*JWT_SECRET[[:space:]]*=" wrangler.toml 2>/dev/null; then
  echo "deploy preflight: wrangler.toml 的 [vars] 里出现 JWT_SECRET（必须是 secret，不是 var），拒绝部署" >&2
  exit 1
fi
echo "deploy preflight: wrangler.toml 未把 JWT_SECRET 声明为明文 var（正确）"
