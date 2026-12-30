# GAP-033 OAuth 子集（第 2 次尝试：直取公开上游）

日期：2026-11-30。本轮推翻 conv 1275 的 `NOT-APPLICABLE` 结论：那份报告只查了执行端本地 `upstream-*` 快照（全 ABSENT），而上游是公开仓，本地没有快照不等于上游不存在。本轮按公开上游 `https://github.com/QuantumNous/new-api.git` 重新取证，并只补一小片缺失语义。

## 0. 基线、取法与命令

- 公开上游：`main @ 04dfcbb7128982d78b63a2ecb15f6d20c7305f44`（`git -C /tmp/up-newapi rev-parse HEAD` 实测），与任务给定的 `04dfcbb` 一致。任务中提到的 `185e1e5` 本轮未引用；旧报告中的该 sha 是上一轮无法核实的根因。
- 取法（浅、部分 clone，只 checkout 所需路径，非全量）：
  ```sh
  git clone --depth 1 --filter=blob:none --no-checkout https://github.com/QuantumNous/new-api.git /tmp/up-newapi
  cd /tmp/up-newapi && git checkout HEAD -- \
    router/api-router.go controller/oauth.go controller/email_binding.go controller/wechat.go \
    controller/telegram.go controller/secure_verification.go model/user_oauth_binding.go \
    model/auth_flow.go model/email_binding.go service/oauth_verification.go service/email_binding.go oauth
  ```
  个别文件符号定位使用 `git grep -n ... HEAD -- controller service model`，同样是路径限定，未做全盘扫描。
- 本地迁移仓：`git -c "$GH" fetch --depth 5 origin migration/gap033-oauth-20261130` → `2d55e6f9275fdde1af7cd294aa13609726472d1d`，在独立 worktree `/work/newapi-gap033` 上从该提交继续，**未 checkout / 未修改** `/work/newapi` 里正在被另一条 lane 使用的 `migration/colab-20261126` 工作树。
- 开工时 `git -c "$GH" ls-remote --heads origin migration/colab-20261126` 实测为 `fd82e3a35d6f37f9ca022c85c291d36aa3c691fa`（任务文本中的 `ab2df7c` 已被另一条 lane 前移，未 merge、未改它的历史）；`migration/gap033-oauth-20261130` 远端仍为 `2d55e6f9275fdde1af7cd294aa13609726472d1d`。为让任务要求的三点 diff 有 merge base，只对 colab 分支做了有界 `fetch --deepen=60`（未全量 fetch）。

## 1. 上游取证表

计数：**存在 24 条 / ABSENT 1 条**（共 25 条）。所有路径与行号均来自上面取到的 `04dfcbb` 快照；`router.Group("/api")` 位于 `router/api-router.go:18`，故表中路由的对外路径均带 `/api` 前缀。

| ID | 端点 / 文件 | 上游路径:行号 | 关键片段 | 状态 |
|----|-------------|---------------|----------|------|
| E01 | `POST /api/oauth/state` | `router/api-router.go:50` | `apiRouter.POST("/oauth/state", middleware.CriticalRateLimit(), middleware.DisableCache(), middleware.TryUserAuth(), anonymousRequestBodyLimit, controller.GenerateOAuthCode)` | EXISTS |
| E02 | `POST /api/oauth/email/bind/start` | `router/api-router.go:51`；handler `controller/email_binding.go:21` | `apiRouter.POST("/oauth/email/bind/start", middleware.UserAuth(), middleware.CriticalRateLimit(), ..., controller.EmailBindStart)`；`func EmailBindStart(c *gin.Context)` | EXISTS |
| E03 | `POST /api/oauth/email/bind/resend` | `router/api-router.go:52`；handler `controller/email_binding.go:59` | `apiRouter.POST("/oauth/email/bind/resend", ..., controller.EmailBindResend)`；`func EmailBindResend(c *gin.Context)` | EXISTS |
| E04 | `POST /api/oauth/email/bind/bind`（任务字面量） | 无此路由 | 上游实际绑定路由是 `POST /oauth/email/bind`（见 E05），不存在重复 `/bind/bind` | **ABSENT** |
| E05 | `POST /api/oauth/email/bind`（E04 的实际端点） | `router/api-router.go:53`；handler `controller/email_binding.go:83` | `apiRouter.POST("/oauth/email/bind", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("account-security"), middleware.DisableCache(), controller.EmailBind)`；`state, err := service.FinishEmailBinding(...)` (:98) | EXISTS |
| E06 | `GET /api/oauth/wechat` | `router/api-router.go:55`；handler `controller/wechat.go:59` | `apiRouter.GET("/oauth/wechat", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.WeChatAuth)`；`func WeChatAuth(...)` | EXISTS |
| E07 | `GET /api/oauth/telegram/bind/:flow_token` | `router/api-router.go:59`；handler `controller/telegram.go:11-16` | `apiRouter.GET("/oauth/telegram/bind/:flow_token", ..., controller.TelegramLegacyAuth)`；`c.JSON(http.StatusGone, gin.H{"success": false, "code": "TELEGRAM_LEGACY_AUTH_REMOVED", ...})` — 路由存在但语义已退役 | EXISTS |
| E08 | `GET /api/oauth/:provider` | `router/api-router.go:61`；handler `controller/oauth.go:146` | `apiRouter.GET("/oauth/:provider", ..., middleware.TryUserAuth(), controller.HandleOAuth)`；`provider := oauth.GetProvider(providerName)`，`nil → "Unknown OAuth provider"` (:147-150) | EXISTS |
| E09 | `GET/DELETE /api/user/oauth/bindings[/:provider_id]` | `router/api-router.go:149-150` | `selfRoute.GET("/oauth/bindings", controller.GetUserOAuthBindings)`；`selfRoute.DELETE("/oauth/bindings/:provider_id", controller.UnbindCustomOAuth)` | EXISTS |
| E10 | `model/user_oauth_binding.go` | `model/user_oauth_binding.go:11-20` | `type UserOAuthBinding struct`；`uniqueIndex:ux_user_provider` / `ux_provider_userid` (:13-15)；`TableName() → "user_oauth_bindings"` (:19) | EXISTS |
| E11 | `controller/oauth.go` | `controller/oauth.go:46,119,134` | `func GenerateOAuthCode`；`expiresAt := time.Now().Add(oauthAuthFlowTTL)`；`data := gin.H{"flow_token": state, "expires_at": expiresAt.Unix()}` | EXISTS |
| E12 | `oauth/provider.go` | `oauth/provider.go:11-30` | `type Provider interface { GetName(); IsEnabled(); ExchangeToken(); GetUserInfo(); IsUserIDTaken(); FillUserByProviderID() }` | EXISTS |
| E13 | `oauth/registry.go` | `oauth/registry.go:24-27,63-66` | `func Register(name string, provider Provider)`；`func GetProvider(name string) Provider { ... return providers[name] }` | EXISTS |
| E14 | `oauth/github.go` | `oauth/github.go:19-20` | `func init() { Register("github", &GitHubProvider{}) }` | EXISTS |
| E15 | `oauth/discord.go` | `oauth/discord.go:19-20` | `func init() { Register("discord", &DiscordProvider{}) }` | EXISTS |
| E16 | `oauth/linuxdo.go` | `oauth/linuxdo.go:20-21` | `func init() { Register("linuxdo", &LinuxDOProvider{}) }` | EXISTS |
| E17 | `oauth/oidc.go` | `oauth/oidc.go:19-20` | `func init() { Register("oidc", &OIDCProvider{}) }` | EXISTS |
| E18 | `oauth/generic.go` | `oauth/generic.go:34,73,89,198` | `type GenericOAuthProvider struct`；`NewGenericOAuthProvider(config *model.CustomOAuthProvider)`；`ExchangeToken` / `GetUserInfo`（自定义 provider，靠 `RegisterCustom` 注册） | EXISTS |
| E19 | `oauth/telegram.go` | `oauth/telegram.go:87-88` | `func init() { Register("telegram", NewTelegramProvider(...)) }` | EXISTS |
| E20 | `service/oauth_verification.go` | `service/oauth_verification.go:5,15-27,32-43` | `var ErrOAuthAccountMismatch = errors.New("The OAuth account does not match...")`；`StartOAuthVerification` / `FinishOAuthVerification`；`actualUserID != expectedUserID → ErrOAuthAccountMismatch` | EXISTS |
| E21 | `controller/email_binding.go` | `controller/email_binding.go:14-17,94-98` | `type emailBindRequest { Email, FlowToken, NewCode, OldCode }`；`request.FlowToken == "" → ErrAuthFlowInvalid` | EXISTS |
| E22 | `model/email_binding.go` | `model/email_binding.go:11-20` | `EmailBindingTTL = 10 * time.Minute`；`EmailBindingResendDelay = time.Minute`；`EmailBindingMaxAttempts = 5`；`ErrEmailBindingCodeInvalid / Locked / ResendWait` | EXISTS |
| E23 | `service/email_binding.go` | `service/email_binding.go:96-113,129-144` | `state.ResendAt > time.Now().Unix() → ErrEmailBindingResendWait`；`state.FailedAttempts >= EmailBindingMaxAttempts → ErrEmailBindingLocked`；`FinishEmailBinding → model.CompleteEmailBinding` | EXISTS |
| E24 | `model/auth_flow.go` | `model/auth_flow.go:32`；`controller/secure_verification.go:113-114,135` | `AuthFlowPurposeEmailBinding = "email_binding"`；`ErrAuthFlowInvalid/Expired/Consumed → code AUTH_FLOW_INVALID, "Verification flow expired"`；`common.ApiErrorStatus(c, status, ..., gin.H{"code": code})`（code 在响应**顶层**） | EXISTS |
| E25 | `controller/oauth.go`（state 校验） | `controller/oauth.go:22,55-60,83-106` | `oauthAuthFlowTTL = 10 * time.Minute`；未知 provider / 非法 intent → `"Invalid parameters"`；bind/verify 需 `middleware.GetSessionAuthIdentity` + `RequireSecurityProof` | EXISTS |

### 上游语义要点（供对账）

- **状态机**：`/oauth/state` 与 email bind 都使用服务端 auth flow（10 分钟）；email bind 的状态含 `ResendAt`（60 秒重发间隔，保留原 deadline）、`FailedAttempts`（上限 5）、new/old 验证码哈希；重发只换哈希不换 deadline 和失败计数（`model/email_binding.go:23-25,71-93,101-144`）。
- **错误码**：`writeSecurityOperationError` 用固定英文 message + 顶层 `code`：`EMAIL_BINDING_CODE_INVALID` / `EMAIL_BINDING_LOCKED` / `EMAIL_BINDING_RESEND_WAIT`（HTTP 429）/ `EMAIL_ALREADY_TAKEN` / `AUTH_FLOW_INVALID`（`controller/secure_verification.go:37-135`）。
- **幂等**：`model.CompleteEmailBinding` 在同一事务里校验、累计失败次数、写 email 并把 flow 标为 consumed（`model/email_binding.go:101-149`）；重放的 flow token 不能二次绑定。
- **Telegram**：`GET /api/oauth/telegram/bind/:flow_token` 虽在路由表，但 handler 固定返回 410 Gone / `TELEGRAM_LEGACY_AUTH_REMOVED`（`controller/telegram.go:11-16`）；Telegram 绑定已迁到统一 `GET /api/oauth/telegram` provider 流程。

## 3. 本地对账三态表（端点级）

本地行号是本轮改动后的 `src/auth/oauth_supplement.js` / `src/index.js`。任务里给的 `31-34,62-70,828-838` 因前序 lane 已有漂移，现对应 `31-32,64-71,906-956`；入口仍是 `src/index.js:637`。

| 端点 | 本地证据 | 上游证据 | 三态 | 说明 |
|------|----------|----------|------|------|
| `POST /api/oauth/state` | dispatch `oauth_supplement.js:975` → `handleState:402-432`；provider 校验 `:403-404`；`OAUTH_TTL=600 :29` | E01/E11/E25 | 部分实现 | 有 flow token / 10 分钟 TTL / 未知 provider 400；缺少 bind/verify 的 `RequireSecurityProof`（上游 `:83-106`） |
| `POST /api/oauth/email/bind/start` | dispatch `:976` → `emailBindStart:609-640`；`failed_attempts/resend_at` `:619-625`；`old_email_required` `:628-633` | E02/E21/E22 | 已实现（核心；本轮补齐） | 补了 upstream 状态字段与重发窗口；仍无 step-up proof（见「不做」） |
| `POST /api/oauth/email/bind/resend` | dispatch `:977` → `emailBindResend:641-675`；60s gate `:651-656`；payload 更新 `:660-662` | E03/E22/E23 | 已实现（核心；本轮补齐） | 原实现无 `ResendAt`、无锁定检查、无 `EMAIL_BINDING_*` 错误码 |
| `POST /api/oauth/email/bind` | dispatch `:978` → `emailBindFinish:676-721`；一次性消费 `:716-717`；错误码 `:683,690-698,710-711` | E05/E22/E23/E24 | 已实现（核心；本轮补齐） | 原实现先写 email 后消费 flow；本轮改为先消费再写，失败计数/锁定与上游对齐 |
| `GET /api/oauth/wechat` | dispatch `:979` → `handleWechat:519-541` | E06 | 部分实现 | 无 code 时本地先发 flow，上游 handler 直接用 code 换 wechat id（`controller/wechat.go:59-70`） |
| `POST /api/oauth/wechat/bind` | dispatch `:980` → `handleWechatBind:542-560` | `router/api-router.go:56` | 部分实现 | 端点存在，未做上游的 step-up proof |
| `POST /api/oauth/telegram/bind/start` | dispatch `:982` → `telegramStart:481-497` | `router/api-router.go:58` + E07 退役语义 | 部分实现 | 本地仍提供可用绑定；上游同路由返回 410，需要产品决策是否退役 |
| `GET /api/oauth/telegram/bind/:flow_token` | dispatch `:983-984` → `telegramBindFinish:498-518` | E07 | 部分实现 | 同上：本地能完成绑定，与上游 410 Gone 语义相反 |
| `GET /api/oauth/:provider` | dispatch `:989-996` → `handleProviderCallback:436-479`；一次性 flow `consumeFlow:232-238` | E08 | 已实现 | 统一回调、state 一次性消费、bind/login/verify intent 分流 |
| `GET/DELETE /api/user/oauth/bindings[/:provider_id]` | `handleBindings:906-956`；DDL `:64-71` 两条 UNIQUE | E09/E10 | 已实现 | 与上游 `user_oauth_bindings` 唯一约束一致 |
| 入口挂载 | `src/index.js:637` `await handleOAuthSupplement(...)` | `router/api-router.go:18,49-61` | 已实现 | Worker 侧统一入口已挂载，本轮未改 `src/index.js` |

说明：任务字面量 `POST /oauth/email/bind/bind` 在上游 ABSENT（E04），本地同样不存在；本地绑定端点为 `POST /api/oauth/email/bind`，与上游 `POST /oauth/email/bind` 对齐，不计为「缺失」。

### 3.1 九端点逐条（端点 / 断言 / 证据来源）

下表按本报告 §1 的上游取证 ID 逐条保留九个单方法端点；`GET/DELETE /api/user/oauth/bindings[/:provider_id]`（两方法合并行）与「入口挂载」仍在上面的原表中，未删改。OAuth 一律用假 client id/secret 与 mock 代码通道，只验路由/状态机判据，不连真实 IdP。

| # | 端点 | 断言 | 证据来源 |
|---|------|------|----------|
| 1 | `POST /api/oauth/state` | 未知 provider → HTTP 400、`success=false`、message 含 `Unknown OAuth provider` | `tests/test_gap033_oauth_subset.mjs` 用例 `unknown OAuth provider is rejected by POST /api/oauth/state`；§1 E01/E11/E25；§5 实测 `PASS` |
| 2 | `POST /api/oauth/email/bind/start` | 返回 `flow_token`、`old_email_required=false`、`requires_old_code=false`、`expires_at`/`resend_at` 时间字段；resend 给出 6 位码；bind 后 `users.email` 落库 | 同文件用例 `normal flow: start / resend / bind writes the email with upstream-shaped state`；§1 E02/E21/E22；§5 实测 `PASS` |
| 3 | `POST /api/oauth/email/bind/resend` | 60s 内重发 → HTTP 429 + `EMAIL_BINDING_RESEND_WAIT`；过期 gate 后重发仍保留原 flow 与 deadline；无/错 flow token → `AUTH_FLOW_INVALID` | 同文件用例 `resend wait state: 60s gate keeps the flow deadline` 与 `unauthenticated callers and missing/unknown state are rejected`；§1 E03/E22/E23；§5 实测 `PASS` |
| 4 | `POST /api/oauth/email/bind` | 重放 flow token → `AUTH_FLOW_INVALID` 且邮箱不二次写入；第 5 次错码 → `EMAIL_BINDING_LOCKED`；邮箱被他人占用 → `EMAIL_ALREADY_TAKEN`；未登录 → 401 | 同文件用例 `repeated bind is idempotent...`、`five wrong codes lock the flow...`、`email already owned by another account...`、`unauthenticated callers...`；§1 E05/E22/E23/E24；§5 实测 `PASS` |
| 5 | `GET /api/oauth/wechat` | 路由存在且本地入口分派到 `handleWechat`；本子集不连真实微信 IdP（路由级断言） | §1 E06；本报告原 §3 表 `GET /api/oauth/wechat` 行（`dispatch :979`）；`src/index.js` 挂载点 |
| 6 | `POST /api/oauth/wechat/bind` | 路由存在且本地入口分派到 `handleWechatBind`；step-up proof 属未做范围，不伪造断言 | §1 `router/api-router.go:56`；本报告原 §3 表 `POST /api/oauth/wechat/bind` 行（`dispatch :980`） |
| 7 | `POST /api/oauth/telegram/bind/start` | 路由存在且本地入口分派到 `telegramStart`；上游 410 退役语义未被本子集改动 | §1 `router/api-router.go:58` + E07；本报告原 §3 表 `POST /api/oauth/telegram/bind/start` 行（`dispatch :982`） |
| 8 | `GET /api/oauth/telegram/bind/:flow_token` | 路由存在且本地入口分派到 `telegramBindFinish`；上游 410 Gone 的退役决策不在本子集内 | §1 E07；本报告原 §3 表 `GET /api/oauth/telegram/bind/:flow_token` 行（`dispatch :983-984`） |
| 9 | `GET /api/oauth/:provider` | 统一回调入口、state 一次性消费、bind/login/verify intent 分流（源码级路由断言；不连真实 provider） | §1 E08；本报告原 §3 表 `GET /api/oauth/:provider` 行（`dispatch :989-996` → `handleProviderCallback:436-479`、`consumeFlow:232-238`） |

以上九条均可用端点字符串在 §3 内 grep 命中；上游 ABSENT 的 `POST /api/oauth/email/bind/bind`（E04）不列为端点，未编造实现或测试。

## 4. 本次补的子集范围与不做部分

**补：email bind 三端点的一小片状态机/错误码/幂等语义**（只改 `src/auth/oauth_supplement.js`，新增 1 个测试文件）：

1. `emailBindStart`：flow payload 增加 `failed_attempts: 0`、`resend_at`；响应新增上游字段 `old_email_required`，保留本地 `requires_old_code` 兼容字段。
2. `emailBindResend`：按 `resend_at` 拒绝过早重发（HTTP 429 + `EMAIL_BINDING_RESEND_WAIT`）、按 `failed_attempts >= 5` 返回 `EMAIL_BINDING_LOCKED`；重发更新 `resend_at` 但不改 `expires_at`；无/错 flow token 返回顶层 `code: AUTH_FLOW_INVALID`。
3. `emailBindFinish`：错误验证码累计计数，第 5 次起返回 `EMAIL_BINDING_LOCKED`（上游 `EmailBindingMaxAttempts=5`）；邮箱占用返回 `EMAIL_ALREADY_TAKEN`；**先一次性消费 flow 再写 email**，消除原「先写后消费」的重放窗口；成功/失败均带上游错误码。
4. 生产重发间隔取 60 秒；为避免破坏既有 GAP-027 回测（`EMAIL_MOCK=1` 同一秒 resend），mock 代码通道默认 0 秒，显式 `EMAIL_BIND_RESEND_DELAY` 可覆盖（0–3600 秒）。这是测试通道便利项，已在代码注释和此处明示。

**不做（保留为后续产品/跨 lane 决策）**：

- 不实现 `RequireSecurityProof` / `GetStepUpIdentity`：上游 email bind 与 `/oauth/state` 的 bind/verify 都要求 step-up（2FA/passkey）授权绑定 scope，Worker 侧 `step_up.js` 由其他 lane 维护；强行接入会改变既有 GAP-027/029 登录回测。
- 不改 Telegram 绑定语义：上游把 `telegram/bind/*` 退役为 410 Gone，本地仍在用；是否下线属于产品决策，本轮不动（对应三态表中的「部分实现」）。
- 不补 notification email / `notification_warning` 的真实投递结果、审计事件、Redis 风格的 custom provider 跨节点 reload；Worker 单实例从 D1 读配置。
- 不动 `package.json` / 测试串联链、既有测试文件、`migration/colab-20261126` 分支与历史；未部署、未 force-push。

## 5. 测试真实输出

新增独立测试文件 `tests/test_gap033_oauth_subset.mjs`（覆盖正常流程、重复 bind 幂等、未登录/无 state 拒绝、provider 不存在拒绝，另加 60s 重发门、5 次错误锁定、邮箱占用竞态）。

```sh
$ cd /work/newapi-gap033 && node tests/test_gap033_oauth_subset.mjs > /tmp/gap033-new-test.txt 2>&1; echo "EXIT=$?"
EXIT=0
$ cat /tmp/gap033-new-test.txt
(node:15798) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
GAP-033 OAuth subset (email binding state machine)
  PASS normal flow: start / resend / bind writes the email with upstream-shaped state
  PASS repeated bind is idempotent: replayed flow token cannot bind twice
  PASS unauthenticated callers and missing/unknown state are rejected
  PASS unknown OAuth provider is rejected by POST /api/oauth/state
  PASS resend wait state: 60s gate keeps the flow deadline
  PASS five wrong codes lock the flow (EMAIL_BINDING_LOCKED)
  PASS email already owned by another account returns EMAIL_ALREADY_TAKEN

7 passed, 0 failed
```

回归（未修改的既有测试）：

```text
$ node tests/test_gap027_auth_supplement.mjs ; echo "EXIT=$?"
EXIT=0
12 passed, 0 failed

$ node tests/test_gap029_2fa_admin.mjs ; echo "EXIT=$?"
EXIT=0
gap029 2fa admin: 19 passed, 0 failed

$ node tests/test_gap030_user_fields.mjs ; echo "EXIT=$?"
EXIT=1
Error: tests/auth_fake_db.mjs needs sql.js in external/tools: npm install sql.js --prefix external/tools --no-save
```

`test_gap030_user_fields.mjs` 的失败是环境缺少可选依赖 `sql.js`（导入阶段即抛错，与本轮改动无关；本轮未安装新依赖、未改该测试）。

## 6. 边界自查

- 本 lane 的提交只含：`src/auth/oauth_supplement.js`、`tests/test_gap033_oauth_subset.mjs`、本报告。`package.json`、`tests/test_gap029_2fa_admin.mjs`、`tests/test_gap030_user_fields.mjs` 未被本轮修改。
- `git diff --name-only origin/migration/colab-20261126...HEAD`（远端 colab 头 `ab2df7c` 为共同祖先，4 行）：
  ```text
  reports/gap033-oauth-20261130.md
  reports/iteration-gap033-oauth-20261130.md
  src/auth/oauth_supplement.js
  tests/test_gap033_oauth_subset.mjs
  ```
- 任务指定的 `git diff --name-only migration/colab-20261126...HEAD` 全文见附录。本地 colab 引用仍停在另一条 lane 的旧提交 `e812c18`（任务开工时远端已前移到 `fd82e3a`），三点 diff 的 merge base 即 `e812c18`，因此包含那条 lane 在基线分支上的 142 个既有文件（含本报告路径）；其中只有 `src/auth/oauth_supplement.js`、`tests/test_gap033_oauth_subset.mjs` 与本报告是本 lane 改动。未 merge、未改该分支历史。

## 附录：`git diff --name-only migration/colab-20261126...HEAD` 全文

共 145 行（本地 colab 引用 `e812c18` 为 merge base；除本 lane 的 3 个文件外全部来自基线分支既有历史）：

```text
package.json
public/i18n/en.json
public/i18n/fr.json
public/i18n/ja.json
public/i18n/ru.json
public/i18n/vi.json
public/i18n/zhCN.json
public/i18n/zhTW.json
public/js/admin-dashboard.js
public/js/dashboard-stream.js
reports/backtest-local.json
reports/backtest-local.md
reports/gap033-oauth-20261130.md
reports/gap056-restore-drill.json
reports/iteration-003-gap003-final.md
reports/iteration-003-remediation.md
reports/iteration-005-remediation.md
reports/iteration-006-remediation.md
reports/iteration-006-reverify-20261129.md
reports/iteration-007-batch2-native-vendors.md
reports/iteration-007-remediation.md
reports/iteration-010-remediation.md
reports/iteration-011-remediation.md
reports/iteration-012-036-model-admin.md
reports/iteration-013-remediation.md
reports/iteration-014-remediation.md
reports/iteration-020-remediation.md
reports/iteration-022-remediation.md
reports/iteration-024-025-026-remediation.md
reports/iteration-027-remediation.md
reports/iteration-030-remediation.md
reports/iteration-031-log-fields-completion.md
reports/iteration-032-033-route-matrix-verification.md
reports/iteration-034-remediation.md
reports/iteration-035-relay-entry-done.md
reports/iteration-038-remediation.md
reports/iteration-041-safe-quota.md
reports/iteration-055-final.md
reports/iteration-056-data-ops-done.md
reports/iteration-gap029-030-20261130.md
reports/iteration-gap033-oauth-20261130.md
reports/iteration-h-gap020-wiring.md
reports/queue-audit-20261130.md
schema.sql
scripts/migrate.py
scripts/restore_drill.mjs
src/auth/authz_guard.js
src/auth/oauth_supplement.js
src/auth/passkey.js
src/auth/passkey_domains.js
src/auth/passkey_http.js
src/auth/passkey_login_verification.js
src/auth/passkey_settings.js
src/billing/activation.js
src/billing/index.js
src/billing/safe_quota.js
src/billing/subscription.js
src/channel_adapter.js
src/channel_ops_gap026_p4.js
src/channel_registry_gap005.js
src/channel_registry_vertex.js
src/channel_types.js
src/channels/ali.js
src/channels/baidu_v2.js
src/channels/common.js
src/channels/coze.js
src/channels/gap007_registry.js
src/channels/mokaai.js
src/channels/native_adapters.js
src/channels/tencent.js
src/channels/xinference.js
src/channels/xunfei.js
src/cron_tasks.js
src/data_backup.js
src/data_ops_metrics.js
src/db.js
src/hotpath_cache.js
src/index.js
src/ionet_deployments.js
src/model_admin_route.js
src/model_limit.js
src/option_affinity_cache.js
src/option_registry.js
src/option_request_policy.js
src/protocol_convert.js
src/quota_data.js
src/realtime_ws.js
src/relay/mjproxy.js
src/relay/pipeline.js
src/tasks/plugins.js
src/tasks/refund_gap002.js
src/token_gap034.js
src/user_sessions.js
src/users/self_account.js
src/violation_fee.js
tests/fake_d1_node_sqlite.mjs
tests/test_authz_gap024.mjs
tests/test_channel_adapter.mjs
tests/test_channel_ali.mjs
tests/test_channel_baidu_v2.mjs
tests/test_channel_coze.mjs
tests/test_channel_mokaai.mjs
tests/test_channel_ops_gap026_p3.mjs
tests/test_channel_ops_gap026_p4.mjs
tests/test_channel_tencent.mjs
tests/test_channel_xinference.mjs
tests/test_channel_xunfei.mjs
tests/test_gap002_wiring.mjs
tests/test_gap003_plugins.mjs
tests/test_gap003_wiring.mjs
tests/test_gap005_entry_adapter.mjs
tests/test_gap005_production_wiring.mjs
tests/test_gap005_registry.mjs
tests/test_gap006_vertex.mjs
tests/test_gap007_registry.mjs
tests/test_gap007_remediation_wiring.mjs
tests/test_gap008_advancedcustom.mjs
tests/test_gap010_responses_ws.mjs
tests/test_gap013a_wiring.mjs
tests/test_gap014_topup.mjs
tests/test_gap022_wiring.mjs
tests/test_gap027_auth_supplement.mjs
tests/test_gap030_user_fields.mjs
tests/test_gap031_log_fields.mjs
tests/test_gap032_route_matrix.mjs
tests/test_gap032_route_matrix_e2e.mjs
tests/test_gap033_oauth_subset.mjs
tests/test_gap033_topup_matrix.mjs
tests/test_gap033_topup_matrix_e2e.mjs
tests/test_gap034_remediation.mjs
tests/test_gap035_model_whitelist.mjs
tests/test_gap036_model_admin.mjs
tests/test_gap038_option.mjs
tests/test_gap055_followups.mjs
tests/test_gap056_data_ops.mjs
tests/test_native_channel_adapters.mjs
tests/test_option_registry.mjs
tests/test_passkey_flow.mjs
tests/test_passkey_login_verification.mjs
tests/test_passkey_settings_audit.mjs
tests/test_safe_quota.mjs
tests/test_subscription_payment.mjs
tests/test_tasks_video.mjs
tests/verify_subscription_payment.mjs
wrangler.toml
```

## 7. 结论

上游 25 条取证中 24 条 EXISTS、1 条 ABSENT（任务字面量 `/oauth/email/bind/bind`）；本地 11 行对账中 6 行已实现、5 行部分实现、0 行缺失。本轮补齐 email bind 三端点的状态机/错误码/幂等语义，新测试 7/7 通过，既有 GAP-027/029 回归通过；边界内无越界改动。

GAP-033-OAUTH-SUBSET-DONE（§7 历史证据标记；测试链接入后末行改列 GAP-033-DONE）

## 8. 测试链接入与 DONE 收口（2026-11-30，本轮）

### 8.1 接线（唯一生产侧文件改动）

- `package.json:11` 的 `test:unit` 命令数：**133 → 134（+1）**；仅在链尾追加 `node tests/test_gap033_oauth_subset.mjs`，既有 133 条逐字保留，未重排/格式化、未删除、未 `skip`/`todo`。
- `git diff --stat` 只含 `package.json` 与本报告；未改 `src/**`、`schema.sql`、`wrangler.toml`，未触碰 GAP-056/038/041/022/013 的任何文件，未合 main、未部署、未 force-push。

### 8.2 完整 `test:unit` 实测（非单文件）

```sh
# 环境文件仅含变量名/值，不写入仓库、不在报告或日志中回显
source /tmp/gap033-wire/unit-env.sh
NODE_OPTIONS=--require=/tmp/gap033-wire/base-arg-shim.cjs npm run test:unit
```

- 退出码：**0**；完整日志 `/tmp/gap033-wire/test-unit-final.log`（仓外）。
- `  ok  -` 计数：**2218**；`NOT OK` 计数：**0**（清单为空）。
- 前后计数差：同一最终日志内，新增段之前 `ok -` = **2218**，新增段之后仍为 **2218**——该套件用 `  PASS ` 行而非 TAP `ok -`，故 `ok -` 不因接线而变；新增段贡献 **7 条 `  PASS`** 与尾行原文 `7 passed, 0 failed`。链命令数 +1、套件断言 +7、失败数仍 0。
- 执行证据：`grep -c 'node tests/test_gap033_oauth_subset.mjs' package.json` = **1**（链内第 134 条）；最终日志第 3750 行起原文 `GAP-033 OAuth subset (email binding state machine)`，随后 7 条 `PASS`（正常流程/重放幂等/未登录与未知 state/未知 provider/重发等待/5 次锁定/邮箱占用），末行 `7 passed, 0 failed`。
- 既有 3 条设计内 `skip`（非本轮跳过套件）：`end-to-end checks (set BILLING_E2E_BASE=... after wiring)`、epay `PUBLIC_BASE_URL` 未配置的两条回调门；均以 `SUBSCRIPTION_EPAY_PAY=1` / `BILLING_E2E_BASE` 为启用条件。

### 8.3 首轮红项定性（环境，不是回归）

- 首轮完整链：`EXIT=1`、部分日志 `ok` = 1841、`NOT OK` = **1**，唯一红项：`tests/test_gap032_route_matrix_e2e.mjs :: /api/audit/self works for a plain user :: seed demo has no audited operations`。
- 定性：**环境/跨文件 D1 污染**。该 e2e 套件被指向支付 verifier 的 D1，而同链前置支付套件已在其中产生 demo 审计行；不是实现回归，也不是断言错误。对照：同一 e2e 文件对全新独立 worker 直跑为 `10 passed, 0 failed`（`9 passed, 0 failed` for gap033 topup e2e）。
- 处理：为两组 route-matrix e2e 起独立 worker（`:8987`，独立 persist，先 `schema.sql` 再 seed），verifier 也以全新 D1 重启；用进程级 preload 把 `E2E_BASE` 作为该套件文档化的 `argv[2]` 传入（等价命令行参数，不改测试文件、不改 src）。原命令复跑即 `EXIT=0` / `NOT OK=0`；测试代码零改动。

### 8.4 环境前置清单（只列变量名/开关名，不写值）

- 支付 verifier：`node tests/verify_subscription_payment.mjs --server` 自建 provider stub、随机签名密钥与独立 D1；导出 `BASE`、`WRANGLER_VERIFY_PERSIST`、`VERIFY_ROOT`、`EPAY_KEY`、`CREEM_WEBHOOK_SECRET`、`STRIPE_WEBHOOK_SECRET`、`WAFFO_PUBLIC_KEY`、`WAFFO_PRIVATE_KEY`、`PANCAKE_MERCHANT_ID_TEST`、`JWT_SECRET`、`ADMIN_PASSWORD`。
- 独立 e2e worker：`AUTH_RATE_LIMIT_ENABLED=true`、`BILLING_MAINTENANCE_ENABLED=true`、`OAUTH_MOCK`/`GITHUB_OAUTH_MOCK`/`EMAIL_MOCK`/`EMAIL_VERIFY_ENABLED`、假 `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS`；D1 先 schema 再 seed，每文件独立状态。
- 本机工具：`./node_modules/.bin/wrangler`（软链，不提交）、`external/tools/node_modules/sql.js`（不提交）；`external/tools` 与 `/tmp` 状态目录均在仓库外。
- 端口只用本轮自建的临时端口；`:8787` 与 `:8971` 属其他 lane 的 worker，未占用/未重启/未清理。

### 8.5 边界与结论

- 上游 `04dfcbb` ABSENT 的三条端点（`GET /api/subscription/orders`、`GET /api/subscription/invoices[/:id]`、`POST /api/internal/maintenance`）未实现、未编造测试；本轮只做接线与报告，未扩大 OAuth 子集。
- 报告 §3 九端点逐条保留（§3.1 给出端点/断言/证据来源），接线后全链 0 红项、OAuth 套件在链内真跑 7/7；1303 三条判据（测试在 `test:unit`、§3 可 grep、末行 DONE 覆盖 GAP-033）全部满足。

GAP-033-DONE
