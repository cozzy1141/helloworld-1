# newapi · GAP-033 切片1实施（fresh relay，分支-only）

- 分支：`migration/gap033-slice1-20261205`（新建；只推本分支，禁写主头 `migration/colab-20261126`，禁 force-push，禁部署）
- 基线（主头只读）：`migration/colab-20261126` @ `23c94b9`
- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断）
- Gate0（首个工具调用自证）：凭据候选源第 1 个存在 → 双落点 mode=600、size=397；credential.helper 已设；`git ls-remote … HEAD` rc=0（`5ede693`）。凭据值从未输出、从未写入本仓。
- 取仓：`--filter=tree:0 --no-checkout` 后 cone sparse（`reports src tests scripts public tools .github`）；未用 `blob:none`，未全量 fetch。克隆目录含 conv id 唯一后缀。
- 上游基准（只读对照）：`QuantumNous/new-api` @ `185e1e5`，以 raw 文件逐个核对（`router/api-router.go`、`controller/custom_oauth.go`、`controller/secure_verification.go`、`middleware/secure_verification.go`、`service/security_verification.go`、`service/account_security.go`、`model/account_security.go`），未全量 clone 上游。
- 主头依据：`reports/upstream-gap-queue.md:227` GAP-033 标题（topup 两端点 + OAuth 绑定管理）；切片划分承接主头在案的下一切片清单（`migration/gap033-nextslice-20261205` @ `52077e2` 的 SLICE-1），本刀只做切片1，不扩围。

## 0. seg0 骨架（本提交 = 首段单推，范围只到骨架）

本段只落：上游对应功能对比（§1）+ 复用方案采用/不采用理由（§2）+ 实施骨架与报告骨架（§3–§6 占位）。回读自证：push 后 `ls-remote` 核本分支 tip 与本地 HEAD 一致（§6 段0 行）。

切片1定义（不扩围）：

- **做**：自解绑 `DELETE /api/user/oauth/bindings/:provider_id` 的 step-up proof（scope `account.binding.unbind`，context `{provider_id}`）+ 最后登录方式守卫（`ErrLastLoginMethod`）+ 绑定已变更语义（`ErrAccountBindingChanged`）。管理员分支与通知真实化不在本切片（见 §3 排除项）。
- **不做**：SLICE-2（admin 解绑/按类型清除 step-up `admin.user.binding.clear`）、SLICE-3（`notification_warning` 真实化）；topup 两端点主头已 FULL，不动；不改 `package.json` 链位；不新增端点。

## 1. 上游 `185e1e5` 对应功能对比 ↔ 本地主头 `23c94b9`

| # | 上游条款（file:line） | 上游行为要点 | 本地落点 | 差距 |
|---|---|---|---|---|
| U1 | `router/api-router.go:149-150`（selfRoute） | `GET /oauth/bindings`、`DELETE /oauth/bindings/:provider_id` | `src/auth/oauth_supplement.js:909-919`（`handleBindings` self 分支） | 端点在 |
| U2 | `controller/custom_oauth.go:515` `UnbindCustomOAuth` | 先取 step-up identity；`provider_id<=0` → `Invalid provider ID`；`defer` 审计 `user.binding_unbind{provider_id,success,notification_failed}` | `oauth_supplement.js:913-919` 直接删，无 identity/proof 校验 | **G1/G5** |
| U3 | `controller/custom_oauth.go:538` + `middleware/secure_verification.go` `RequireSecurityProof` | 消费 `X-Security-Proof`，scope=`VerificationScopeAccountUnbind`、context=`{provider_id}`；失败 403 + 稳定 `code`（REQUIRED/EXPIRED/SCOPE_MISMATCH/CONTEXT_MISMATCH/METHOD_MISMATCH/CONSUMED/INVALID） | 本地无 `account.binding.unbind` scope（`src/auth/step_up.js:33` `VERIFICATION_SCOPES` 只有 5 个），`handleBindings` 未调 `consumeSecurityProof` | **G1** |
| U4 | `service/security_verification.go:35,195-199` | scope 字符串字面量 `account.binding.unbind`；context 严格单字段 `{provider_id}`（>0），多/缺字段 → `SECURITY_CONTEXT_INVALID`(400) | `step_up.js` `normalizeContext` 已支持 `provider_id` 标准化；缺 scope 注册 | **G1** |
| U5 | `service/account_security.go:15` `UnbindAccountOAuth` + `model/account_security.go` `UnbindUserOAuthForSession` | 事务内：校验 session → 重读 user → 查 binding（无 → `ErrAccountBindingChanged`）→ 统计剩余登录方式（password / wechat 列 / 已启用 OAuth 列 / passkey 凭证数 / 其他已启用 custom 绑定数）→ 全无则 `ErrLastLoginMethod` → 删 binding | 本地直接 `DELETE … WHERE user_id AND provider_id`，无重读、无守卫；无 binding 仅回裸 `OAuth binding not found` | **G2/G3** |
| U6 | `controller/secure_verification.go` `writeSecurityOperationError` | `ErrLastLoginMethod` → HTTP 200 + `code=LAST_LOGIN_METHOD` + 定文案；`ErrAccountBindingChanged` → HTTP 409 + `code=ACCOUNT_SECURITY_STATE_CHANGED` | 本地无对应 code/状态 | **G3** |
| U7 | `controller/custom_oauth.go:551-553` | 解绑成功后 `NotifyAccountSecurityChange(...LoginUnlinked)`，`notification_warning` = 投递失败与否 | `oauth_supplement.js:919` 硬编码 `notification_warning:false` | SLICE-3，本刀不做（保持现形状） |
| U8 | `controller/custom_oauth.go:481,556` + `controller/user.go` admin 清除 | admin 列表/解绑/按类型清除 + step-up `admin.user.binding.clear` | `oauth_supplement.js:921-955` 有权限/层级、无 step-up | SLICE-2，本刀不做 |

本地可复用存量（主头实测）：`src/auth/step_up.js` 的 `issueProof/consumeSecurityProof/sessionInfoForRequest/contextHashOf`（WebCrypto HMAC + `authz_proof_nonces` 一次性消费，60s TTL）；`POST /api/verify` 已能按 scope 签发 proof（`src/index.js` handleVerify）；channel key 读取（`src/index.js:2653`）与 admin 2FA 禁用（`src/index.js:5446`）已是同模式消费者。

## 2. 可复用开源方案：采用 / 不采用理由

| 候选 | 采用 | 理由 |
|---|---|---|
| 本地 `src/auth/step_up.js` proof 全套（HMAC token + nonce 表 + session basis） | ✅ 采用 | Workers 纯 WebCrypto、已在生产路径（channel key / admin 2FA）验证；新增一个 scope 注册即可，上游 `AuthFlow` 一次性语义已有等价实现 |
| 本地 `POST /api/verify` 签发端点 | ✅ 采用 | 已按 scope 签发 60s proof；本切片零新增端点，只在消费侧加 scope |
| D1 现场计数（`users` 列 + `auth_passkeys` + `user_oauth_bindings` JOIN 已启用 provider） | ✅ 采用 | 守卫是十余行 SQL；与本地 `getVerificationMethods` 的 presence 计数口径一致 |
| `@simplewebauthn/server` / `browser` | ❌ 不采用 | passkey 作为 proof method 已在 step_up 框架内（专用 WebAuthn 流程另行签发）；为本切片新增依赖无收益，且 `verifySecurityInput` 明确拒绝 JSON 直供 assertion |
| `otplib` / `speakeasy`（TOTP 库） | ❌ 不采用 | 本地 `src/totp.js` 已用 WebCrypto 实现 TOTP；重复引入只扩大 bundle |
| `@casbin/casbin` | ❌ 不采用 | 依赖 Node `fs`，Workers 不可运行（GAP-024 已定论）；本切片不需新权限层 |
| `nodemailer` / Resend / SendGrid SDK | ❌ 不采用 | 通知真实化是 SLICE-3；且 `nodemailer` 需 `net/fs`，第三方 SDK 需新 secret，本地邮件 shim 已足够泛化 |
| 上游 Go controller/service/model 代码直搬 | ❌ 不采用 | GORM 事务/行锁在 D1 无对应；只移植行为契约（错误码、守卫谓词、消费顺序），存储用本地 D1 语句 |
| 新 proof 表 / 新 token 格式 | ❌ 不采用 | 复用 `authz_proof_nonces` 与既有 `contextHashOf` 标准化，防再造一套 |

## 3. 实施骨架（逐块：写代码 → 定向测试 → 全量回归）

| 块 | 内容 | 文件 |
|---|---|---|
| A | 注册 scope `account.binding.unbind`（rootOnly=false，methods 与其它本地 scope 同口径） | `src/auth/step_up.js` |
| B | self 解绑分支硬化：`provider_id<=0` 先行拒绝 → 取 `x-security-proof` + session basis → `consumeSecurityProof(scope, {provider_id})` 失败 403 带 code → 重读 user 与 binding（无 → 409 `ACCOUNT_SECURITY_STATE_CHANGED`）→ 剩余登录方式计数（password_hash / 六个内置 OAuth 列 / passkey 凭证 / 其他已启用 custom 绑定）全无 → `LAST_LOGIN_METHOD`（HTTP 200，`bindFail` 口径）→ 条件 DELETE（0 行变化 → 409）→ 成功保持 `{notification_warning:false}` 形状。admin 分支零改动 | `src/auth/oauth_supplement.js` |
| C | 定向测试：扩 `tests/test_gap033_oauth_subset.mjs`（无 proof→403 REQUIRED、错 scope→SCOPE_MISMATCH、错 context→CONTEXT_MISMATCH、正确 proof+有密码→解绑成功、仅剩 custom 绑定→LAST_LOGIN_METHOD 且绑定保留、陈旧绑定→409、proof 重放→CONSUMED）；同步更新 `tests/test_gap027_auth_supplement.mjs` 的 self 解绑一处调用为先 `/api/verify` 取 proof（admin 调用不动） | `tests/test_gap033_oauth_subset.mjs`、`tests/test_gap027_auth_supplement.mjs` |
| D | 回归：定向套件 → `test:unit` 相关段 → 完整回测 `tests/backtest.py --mode local` 与 1004 基线比对 FAIL 名集对称差（基线口径：1004 总量、既有环境 FAIL 集；目标新增 FAIL=0），失败修复后重跑 | 报告 §5 |

排除项复核：SLICE-2 / SLICE-3 零代码；`src/billing/**` topup 零改动；`package.json` 零改动（只扩既有测试文件用例，不加链段）。

## 4. 测试与回测计划

- 定向：`node tests/test_gap033_oauth_subset.mjs`、`node tests/test_gap027_auth_supplement.mjs`、`node tests/test_gap029_2fa_admin.mjs`（step-up 相邻回归）、`node tests/test_authz_gap024.mjs`（proof 语义回归）。
- 整链：`npm run test:unit` 相关段位或全段（以环境可达为准，逐段 rc 记录）。
- 1004 回测：`tests/backtest.py --mode local --no-reseed`，对比基线 FAIL 名集对称差；不宣称 1004/1004，除非实测如此。
- 卫生：本报告无凭据值、无 64 位十六进制全文（哈希一律短截断）；提交前跑凭据扫描守卫段。

## 5. 实施结果

### 5.1 代码（块 A+B，提交 `0f57541`）

| 块 | 落点 | 内容 |
|---|---|---|
| A | `src/auth/step_up.js:44` + `:46` | 注册 `account.binding.unbind` scope（rootOnly=false，methods 与其它本地 scope 同口径 2fa/passkey/password/session），导出 `ACCOUNT_BINDING_UNBIND_SCOPE` |
| B | `src/auth/oauth_supplement.js:917` `hasOtherLoginMethod`、`:944` 起 self 分支 | `provider_id<=0` 先行 `Invalid provider ID`；`sessionInfoForRequest` 取 session basis → `consumeSecurityProof`（scope + `{provider_id}` context，失败 403 带稳定 code）；重读 user 行（`password_hash` + 六个内置 OAuth 列）与 binding 行（无 → 409 `ACCOUNT_SECURITY_STATE_CHANGED`）；剩余登录方式计数（密码 / 内置列 / `auth_passkeys` 凭证 / 其他已启用 custom 绑定）全无 → `LAST_LOGIN_METHOD`（HTTP 200，`bindFail` 口径，与上游 `writeSecurityOperationError` 一致）；条件 DELETE 0 行 → 同 409；成功保持 `{notification_warning:false}` + `Unbound successfully`（通知真实化 SLICE-3 未做） |

admin 分支（`handleBindings` 的 admin 两路）与 `src/billing/**`、topup 端点、`package.json` 均零改动；`git diff 23c94b9..HEAD --stat` 仅本报告、`oauth_supplement.js`、`step_up.js` 与两个测试文件。

### 5.2 定向测试（块 C）

| 套件 | 结果 |
|---|---|
| `tests/test_gap033_oauth_subset.mjs` | **10/10**（原 7 例 + 新增 3 例：proof 必需/scope/context 绑定/正确 proof 成功；最后登录方式守卫拦截且第二启用绑定可解围；陈旧绑定 409 + proof 单次使用 + `provider_id=0` 拒绝） |
| `tests/test_gap027_auth_supplement.mjs` | **12/12**（self 解绑一处改为先经 `/api/verify` 取 `account.binding.unbind` proof；admin 解绑/按类型清除调用不变） |
| `tests/test_gap029_2fa_admin.mjs` | **19/19**（step-up 相邻回归） |
| `tests/test_authz_gap024.mjs` | **17/17**（proof 语义回归） |

### 5.3 整链 `test:unit`（153 段，块 D）

- 候选树逐段实跑：**150/153 rc=0**。3 个失败段定性：
  - seg144 `test_credential_scan_guard.mjs`：首跑失败为 sparse 环境伪影（其 `git add -N` 探测路径 `tmp/…` 在 sparse 定义外）并连带删 `tests/fixtures/` 使 seg151 级联 ENOENT；补 sparse `tmp`、恢复 fixtures 后隔离重跑 **seg144 rc=0（52 断言全过）**、**seg151 rc=0（46/46）**。
  - seg152 `test_q5_groups_anon.mjs`：`chain must be 151 segments, got 153` —— 在基线 `23c94b9` 同跑 **同样 rc=1、同消息**（本刀 `package.json` 与该测试 diff 为空），属主头既有陈旧期望，非本刀引入。
- 结论：有效 **152/153**，唯一失败为双侧同存的既有失败；无新增整链失败。

### 5.4 完整回测 1004（块 D，双侧同配方）

配方（两边一致）：全新 `.wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql` → `scripts/seed.py --local --reset` → `wrangler dev --local` 独立端口/persist（候选 `:8898`、基线 `:8899`，均不占 `:8787`）→ `tests/backtest.py --mode local --no-reseed`。本地 `.dev.vars` 仅含回测默认 dummy 值（gitignored，未入仓、未打印）。

| 侧 | 结果 | PASS | FAIL | SKIP |
|---|---|---|---|---|
| 基线 `23c94b9` | 880/1004 | 880 | 121 | 3 |
| 本刀候选 | 880/1004 | 880 | 121 | 3 |

- **FAIL 名集对称差 = 0**（双侧各 121 条，`diff` 空）；PASS 名集 diff 空、SKIP 名集 diff 空。新增 FAIL=0。
- 如实声明：本环境未复现 1004/1004（121 条为环境类 FAIL，如 `base_url rejected: port … is not allowed`，与既有基线记录一致），故按「增量 0」判绿，不宣称全绿。回测覆写的 `reports/backtest-local.{json,md}` 已复原，未进提交。

## 6. 交付自证

| 段 | 内容 | 提交 | 回读 |
|---|---|---|---|
| 0 | seg0 骨架单推（本报告骨架 + §1/§2） | `fb28856` | `ls-remote` MATCH |
| 1 | 块 A+B 代码 + 块 C 测试 | `0f57541` | `ls-remote` MATCH |
| 2 | 块 D 回归证据 + 本终报 | 本提交 | push 后 `ls-remote` 回读分支 tip（见交付回复） |

- Gate0：候选源第 1 个存在 → 双落点 mode=600 size=397，`ls-remote HEAD` rc=0；凭据值未输出、未入仓。
- 主头只读：全程 `ls-remote` 复核 `migration/colab-20261126` 仍为 `23c94b9`（未写、未 force-push、未部署）；只推 `migration/gap033-slice1-20261205`。
- 卫生：本报告无凭据值、无 64 位十六进制全文（哈希一律 7 位短截断）；`test_credential_scan_guard` 隔离重跑 rc=0。
- 未做（切片外）：SLICE-2 admin step-up、SLICE-3 通知真实化（`notification_warning` 仍为既有硬编码 false，已在 §1 U7 与代码注释中声明）。

NEWAPI-GAP033-SLICE1-DONE
