# GAP-027 会话报告：认证补充（OAuth / 邮箱绑定 / 自定义 Provider / 登录辅助）

- 上游基准：`QuantumNous/new-api @ 185e1e5`（`router/api-router.go`、`controller/{oauth,custom_oauth,email_binding,user,login_verification}.go`、`oauth/*`、`model/{custom_oauth_provider,user_oauth_binding}.go`）。
- 本地实现：`src/auth/oauth_supplement.js`、`src/auth/password_encryption.js`；`src/index.js` 只做路由接线，`src/users` 的既有登录逻辑改为共享 `exchangeLoginTwoFactor()`。
- 提交范围：仅本轮模块、接线、`tests/test_gap027_auth_supplement.mjs`、`package.json`（`test:unit` 新增一项）与本报告；未改动共享 `reports/backtest-local.*`，未合并 main。

## 1. 端点落地

| 上游端点 | 本地实现 | 说明 |
| --- | --- | --- |
| `POST /api/oauth/state` | 新增 | provider ∈ github/discord/oidc/linuxdo/telegram/wechat + 自定义 slug；`intent=login|bind|verify`，`aff` 校验；返回 `{flow_token,expires_at,authorization_url}`。GitHub login 复用原 HMAC state，回调仍由旧处理器负责。 |
| `GET /api/oauth/:provider` | 新增（GitHub 除外） | 统一 code 交换、用户信息映射、find-or-create、绑定意图与一次性 state 消费；GitHub 保留迭代 13 的回测 verified 路径。 |
| `GET /api/oauth/wechat`、`POST /api/oauth/wechat/bind` | 新增 | WeChat 登录/绑定，mock code 走同一 OAuth 通道。 |
| `GET /api/oauth/telegram/login`、`POST /api/oauth/telegram/bind/start`、`GET /api/oauth/telegram/bind/:flow_token` | 新增 | Telegram 登录/绑定三段式，flow 一次性。 |
| `POST /api/oauth/email/bind/{start,resend}`、`POST /api/oauth/email/bind` | 新增 | 复用 `verification_codes` + `EMAIL_MOCK` 邮件通道；换绑时新/旧邮箱双验证码；验证码一次性消费。 |
| `/api/custom-oauth-provider` CRUD + `POST /discovery` | 新增 | 仅 root；slug 唯一且不与内置冲突；有绑定的 provider 禁止删除；响应字段与上游一致且**绝不包含 client_secret**。`env:NAME` 可从环境变量引用 secret。 |
| `GET/DELETE /api/user/oauth/bindings[/:provider_id]` | 新增 | 当前账号的自定义 provider 绑定查询/解绑。 |
| `GET/DELETE /api/user/:id/oauth/bindings[/:provider_id]` | 新增 | 管理端；沿用 `user:read` / `user:write` 目录权限和同级/越级保护，写 `admin_audit`。 |
| `DELETE /api/user/:id/bindings/:binding_type` | 新增 | 上游白名单 `email|github|discord|oidc|wechat|telegram|linuxdo` 清空列。 |
| `GET /api/user/login/encryption-key` | 新增 | `PASSWORD_LOGIN_ENCRYPTION=true` 时生成/返回 RSA-OAEP 公钥（SPKI PEM）与 kid；私钥只存 D1，不进代码/报告。 |
| `POST /api/user/login/verify` | 新增 | 接受 `flow_token`（一次性）、`method` 默认 `2fa`，复用既有 TOTP/备用码与会话签发；旧 `POST /api/user/login/2fa` 继续可用。 |

## 2. 采用 / 不采用上游实现的理由

- **采用：上游响应外壳与字段名**（`success/message/data`、`flow_token/expires_at`、provider view、binding view、`success:true`）。理由：本地前端与 backtest 已按该外壳断言，改动成本与回归风险最低。
- **采用：一次性 flow token 模型**。上游用 Redis `oauthAuthFlow` / `emailBindFlow`；本地复用已有 `auth_flows` 表（`purpose` 区分、`token_hash` 只存哈希、10 分钟 TTL、既有 daily cleanup）。理由：同一能力已有持久化和清理任务，无需新表；D1 单区域读写的并发语义也足以覆盖一次性消费。
- **采用：generic provider 的 code/token/userinfo 映射与 auth style 1/2**。理由：自定义 provider 必须靠字段映射才能复用，而不是给每个 provider 写一份处理器。
- **采用：root-only 自定义 provider、slug 冲突检查、绑定占用删除保护、审计 `user.binding_clear`**。理由：这些是上游的安全边界，直接对应本地 `role===100`、`requirePermission` 与 `admin_audit`。
- **采用：邮箱验证码复用 `verification_codes` 与 `EMAIL_MOCK`**。理由：迭代 15 已有带 purpose、哈希存储、一次性消费和 mock 回显的完整通道；再建一套只会破坏回测基线。
- **采用：登录加密的 RSA-OAEP + JWK 持久化语义**。理由：上游 `GetPasswordEncryptionKey` 的客户端契约就是 kid + PEM；本地以 D1 代替上游数据库存储，私钥永不下发。
- **不采用：Redis sync topic / `SyncOptions` 多节点 provider 注册表**。理由：Worker 单 isolate 直读 D1，配置更新在下一请求即可见；引入 KV 广播只会增加一致性窗口。
- **不采用：`UserCriticalRateLimit` / `EmailVerificationRateLimit` 与 step-up proof 的完整强校验**。理由：上游依赖 Redis 计数与 `AuthContext` 凭据，本轮先复用本地 `verification_codes` 的 60s/10 次节流和既有的会话/权限门；保留在后续会话接入 `src/user_critical_limit.js` 与 `x-security-proof` 的扩展点，避免改变 1004 条既有回测的鉴权序列。
- **不采用：上游 generic provider 的 access policy 表达式求值**。字段按上游原样存储以便管理端兼容，但本地尚无等价的 group/ability 策略求值器；自定义 provider 的登录权限由 `enabled` 与本地账号状态控制。
- **不采用：移除 `GET /api/oauth/state`**。它是迭代 13 和 backtest oracle（`verify_oauth_state`，purpose=`oauth-state`）依赖的兼容入口；本轮把它保留为兼容别名，新的统一入口是 `POST /api/oauth/state`。

## 3. 凭据与测试

- 内置 provider 的 client id/secret 只从 `env`（`GITHUB_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`OIDC_*`、`LINUXDO_*`、`TELEGRAM_BOT_TOKEN`、`WECHAT_*`）读取；自定义 provider 的 secret 只能由 root 通过管理 API 提交（或写 `env:NAME` 引用环境变量）后存 D1。源码、测试与本报告只有 `dummy-oauth-secret-for-tests-only` 之类的占位值，无任何真实凭据。
- `node tests/test_gap027_auth_supplement.mjs`：**11 passed / 0 failed**，覆盖 6 个内置 provider 的 state、通用回调/login/bind、WeChat、Telegram、邮箱绑定（含旧邮箱验证码）、自定义 provider CRUD/discovery、绑定管理（self + admin + 审计）、登录加密 key/加密登录、`login/verify` 一次性流程。
- `python3 tests/test_gap057_route_diff.py`：6 个用例全部通过（新路由未破坏既有基线）。

## 4. 隔离回测

- 工作副本：独立 git worktree `/tmp/gap027-work`（分支 `migration/gap027-auth-supplement`，从 `8cfe9f8` 切出），独立端口 **9027** / inspector **9028**，独立 `.wrangler` D1 状态。
- 回测前执行 `git pull --rebase origin migration/colab-20261126`：`Current branch ... is up to date`，无冲突；未合并 main，未触碰其他会话的工作树。
- 全新本地 D1：`wrangler d1 execute newapi-db --local --file schema.sql` → `scripts/migrate.py --local` 的同语义幂等 SQL（TABLES / INDEXES / 数据迁移标记，`task.poll_failures` 单列补齐）→ `python3 scripts/seed.py --local --reset`。
- `.dev.vars`：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空，走默认 dev secret）。
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:9027 --no-reseed`：**1004/1004 passed，0 failed，0 skipped**。回测产生的 `reports/backtest-local.*` 仅在隔离副本中生成，随后已恢复为 git 原状；共享工作区文件未改动。

## 5. 已知边界

- 自定义 provider 与 Telegram/WeChat 的真实联网交换依赖外部 IdP；本地回测和单测只使用 `mock:` 身份与 dummy 凭据，不请求上游服务。
- `password_encryption.js` 的私钥是每环境一份（D1 slot=`active`），轮换需人工删除该行后重新初始化；本轮未实现 kid 列表/自动轮换。
- `POST /api/oauth/state` 的 `aff` 奖励沿用迭代 13 的邀请码逻辑（新用户 500000、邀请人 100000），不引入新的计费口径。
- 上游 `VerifyLogin` 当前只支持 `2fa`；本轮同样拒绝其它 method，返回 400。

GAP-027-DONE
