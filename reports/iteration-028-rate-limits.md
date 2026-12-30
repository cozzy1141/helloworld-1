# Iteration 028 — Turnstile、用户级操作限流、邮箱限流、搜索限流

本次会话在 `migration/colab-20261126` 上实现 GAP-028，对照上游 `QuantumNous/new-api @ 185e1e5`。
只落地本轮代码、测试、`package.json` 与本报告；共享的 `reports/backtest-local.json` /
`reports/backtest-local.md` 在回测后已恢复为回测前的版本。

## 1. 上游对照（185e1e5）

| 上游能力 | 上游实现 | 本次 Cloudflare 对应实现 |
| --- | --- | --- |
| `middleware/turnstile-check.go` | `TurnstileCheckEnabled` 开启时读 `?turnstile=`，空 token 拒绝；向 `https://challenges.cloudflare.com/turnstile/v0/siteverify` POST `secret`/`response`/`remoteip`，`success=false` 拒绝 | `src/turnstile.js`：从 query / `cf-turnstile-response` 头或 JSON body 取 token；可注入 `TURNSTILE_FETCH`；未配置 sitekey/secret 自动 `mock` 放行，`TURNSTILE_MOCK=1` 强制放行，`TURNSTILE_UNCONFIGURED=enforce` 可改为 fail-closed |
| `middleware/email-verification-rate-limit.go` | `EV:<clientIP>` 固定窗口 2 次 / 30 秒，超限 HTTP 429 + `Please wait {{seconds}}...` | `src/gap028_limits.js` + `src/index.js`：`EV|ip|email` KV 固定窗口，默认兼容本地 10 次 / 60 秒；`EMAIL_RATE_LIMIT_MAX=2`、`EMAIL_RATE_LIMIT_WINDOW=30` 即为上游值；429 + `Retry-After`（中文提示） |
| `common/rate-limit.go` 的 `UserCriticalRateLimit(scope)` | Redis 固定窗口，按用户计数；`security-verification` / `account-security` / `access-token` / `aff-transfer` | 复用已有 GAP-028a D1 计数器（`src/user_critical_limit.js`），键含 scope + client IP + 账号；默认 30/20min（高于旧 20-failure 登录门），本轮把四种 scope 接到对应路由 |
| `middleware/rate-limit.go` `SearchRateLimit()` | `SR:user:<id>`，10 次 / 60 秒，`SearchRateLimitEnable=true` | `SEARCH_RATE_LIMIT_ENABLED=true` 开启；`SR|user:<id>` KV 固定窗口，`SEARCH_RATE_LIMIT_MAX/DURATION` 可配；由于历史黑盒回归会复用同一 demo 会话密集搜索，默认 opt-in（上游默认开），报告中记录该差异 |
| `router/api-router.go` 的挂载点 | `/api/verification`、`/api/reset_password`、`/api/user/{register,login,checkin}` 挂 Turnstile；`/api/verify`、`2fa/{setup,enable}`、passkey register/verify、OAuth email bind、access-token、aff_transfer 挂 critical；`/api/token/search`、`/api/log/self/search` 挂 search | 全部对应路由已挂；额外把 `/api/log/search`（管理员日志搜索）纳入同一 `SR` 预算。CF 版没有 OAuth email bind 路由，因此 `account-security` 落在改密、会话吊销、passkey 删除等本地等价操作上 |

关键值：上游 `CriticalRateLimitNum=20`、`CriticalRateLimitDuration=1200`、`SearchRateLimitNum=10`、`SearchRateLimitDuration=60`、
`EmailVerificationMaxRequests=2`、`EmailVerificationDuration=30`；本地默认保留既有回测基线，配置覆盖后与上游一致。

## 2. 实现要点

- 新增 `src/turnstile.js`：
  - `turnstileConfig(env)` 通过 GAP-050 KV 缓存读取 D1 `options`（`TurnstileCheckEnabled` / `TurnstileSiteKey` / `TurnstileSecretKey`），并支持同名环境变量覆盖；secret 不写日志、不回显。
  - `turnstileGate()` 在路由层统一保护五个 Turnstile 路由（GET 邮件端点、POST 注册/登录/签到），使用 `request.clone().json()` 取 body token，避免影响后续 handler 读取请求体。
  - `verifyTurnstile()` POST siteverify，带 `remoteip`，5 秒超时，`error-codes` 附在失败消息中；空 token 在发请求前拒绝。
- 新增 `src/gap028_limits.js`：
  - 共用 `fixedWindowKey(mark, parts)`、`evaluateWindow()`、`takeFixedWindow()`；计数写入 `g050:ratelimit:<key>`，复用现有 KV binding 与 GAP-050 缓存封装，不再 `SELECT COUNT(*) FROM verification_codes`，也不扫描日志表。
  - Workers KV 的 TTL 最小 60 秒；30 秒窗口用 `window_start` 比较实现逻辑过期，物理 TTL 取 ≥60 秒。
  - KV 不可用时 fail-open，与既有 auth failure 门策略一致；日志只记录异常栈，不记录邮箱/secret。
  - `takeEmailVerificationLimit()` 键含 IP + 邮箱（避免共享 NAT 下互相占用）；`takeSearchLimit()` 按登录用户 ID（不掺 IP），与上游一致。
- `src/index.js`：
  - 邮件验证码与重置邮件改用 KV 固定窗口，保留 GAP-028a 的 critical 门和原有 mock 邮件回显；
  - `/api/verify`、2FA setup/enable、passkey register/verify begin/finish 使用 `security-verification`；改密、`auth/invalidate`、passkey delete 使用 `account-security`；`aff_transfer` 使用 `aff-transfer`；access-token 沿用既有挂载；
  - `/api/token/search`、`/api/log/self/search`、`/api/log/search` 使用 `SearchRateLimit()`；
  - 未改动 `schema.sql` 与共享 D1 seed（GAP-028a 的审计表继续按需懒创建）。
- `tests/test_gap028_rate_limits.mjs`：7 个 in-process Worker 测试，覆盖纯配置/窗口边界、Turnstile 未配置放行、配置后无效 token 拒绝（含有效 token 对照）、邮箱第三次触发、critical scope 触发与隔离、search 触发与跨用户隔离、KV 缺失 fail-open；已追加到 `package.json` 的 `test:unit` 末尾。

## 3. 测试结果

- `node tests/test_gap028_rate_limits.mjs`：**7 passed / 0 failed**。
- `npm run test:unit`：运行到 `tests/test_gap029_2fa_admin.mjs` 的既有用例
  `after disable: issued v2 sessions are revoked and same-second v1 cookies are stale` 时出现 1 个失败（18 passed / 1 failed）。
  该用例在完全不含本轮改动的 `git archive HEAD` 干净副本中同样失败，属于并行 GAP-021 会话进行中的基线差异，非 GAP-028 引入；本轮新增用例在完整序列中位于其后，单独运行全部通过。
- 本轮未修改任何既有测试文件。

## 4. 隔离回测

- 工作副本 `/tmp/gap028-backtest`（从当前工作树复制，排除 `.git` / `node_modules` / `.wrangler`），独立端口 **8811**（inspector 8812），全新本地 D1。
- `.dev.vars`：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空，走默认值）。
- 顺序：`npx wrangler d1 execute newapi-db --local --file schema.sql -y` → `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset` → `wrangler dev --local --ip 127.0.0.1 --port 8811` → `python3 tests/backtest.py --mode local --base http://127.0.0.1:8811 --no-reseed`。
- 回测前已 `git fetch origin migration/colab-20261126` 并确认 `HEAD...origin` 为 `0 0`（并行会话有未提交改动时 `git pull --rebase` 会拒绝覆盖，故未改变任何他人工作树内容）。
- 结果：**1004/1004 passed**（PXRFIX 后新基线），输出见回测日志；`reports/backtest-local.json` / `.md` 随后从 git 恢复，保持原状。

## 5. 已知边界

- Workers KV 的 read-modify-write 非原子；与上游 Redis 单键 `INCR` 不同，极端并发下可能少计几次。定位是滥用节流而非安全边界；用户操作另有 GAP-028a 的 D1 原子计数与审计兜底。
- 由于不能依赖 Cloudflare Turnstile 密钥，默认未配置时为 `mock` 放行；生产需要在 options 或 vars 中同时配置 sitekey/secret，才进入 `enforce`。`TURNSTILE_UNCONFIGURED=enforce` 可在缺少配置时 fail-closed。
- 邮件默认 10/60s 是既有回测基线；要获得上游 2/30s 语义必须显式设置 `EMAIL_RATE_LIMIT_MAX=2`、`EMAIL_RATE_LIMIT_WINDOW=30`。搜索门默认 opt-in，原因见第 1 节。
- Turnstile 检查位于路由层、用户认证之前（与上游 middleware 顺序基本一致），因此配置开启后未登录请求也必须携带 token；`/api/verify` 等 critical 门则在认证之后。
- 本轮未实现上游的 OAuth email bind 路由本身（CF 版没有该功能），只把等价的高风险账号操作接到 `account-security`。

GAP-028-DONE
