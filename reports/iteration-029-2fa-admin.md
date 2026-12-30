# GAP-029 · 管理员 2FA 统计与强制关闭

- 基准提交：`8e601a9`（最终 push 前的远端分支 `migration/colab-20261126` head；原任务描述中的 `d122ec9`、上一轮的 `8a95459` / `fafadc7` 均已过期。先 rebase 到 `6207a36`，push 前再次 rebase 纳入并行 pxr/gemini 修复 `8e601a9`）
- 隔离工作树：`/work/gap029`（共享 `/work/newapi` 有并行改动，未在其上落盘）
- 提交范围：仅 GAP-029 相关文件；未触碰 GAP-004 part 2、GAP-008、GAP-010、其他回退修复、他人报告/工作流。rebase 至 `6207a36` 时 `src/index.js` 与 `package.json` 的冲突均按「保留双方」解决：GAP-008 插件路由/测试行与 GAP-022 接线、GAP-029 端点/测试行并存。

## 1. 上游参照（QuantumNous/new-api @185e1e5）

读取的上游文件（本地副本 `/tmp/twofa.go`、`/tmp/twofa_model.go`、`/tmp/security_verification_service.go`）：

| 上游 | 行为 | 本地对应 |
| --- | --- | --- |
| `controller/twofa.go: Admin2FAStats` | `GET /api/user/2fa/stats`，`adminRoute`（AdminAuth），返回 `success/message/data` | `handleAdmin2FAStats`，沿用现有 admin gate + GAP-024 catalog |
| `model/twofa.go: GetTwoFAStats` | 统计总用户数与 `is_enabled` 的 2FA 行数，`fmt.Sprintf("%.1f%%", rate)` | `src/auth/admin_2fa.js::getTwoFAStats`，D1 `COUNT(*)` + `toFixed(1)` |
| `controller/twofa.go: AdminDisable2FA` | `DELETE /api/user/:id/2fa`；校验 ID/目标角色 → `requireAdminUserProof(scope=admin.user.2fa.disable, context={user_id})` → `DisableTwoFAWithAuthVersion` → `RevokeAllUserSessions(..., admin_twofa_disabled)` → `recordManageAuditFor(..., user.2fa_disable, verification_method)` → `Two-factor authentication reset` | `handleAdmin2FADisable` + `disableUserTwoFA` + `recordAdmin2FADisable` |
| `service/security_verification.go: VerificationScopeAdminUserTwoFADisable` | 范围名 `admin.user.2fa.disable`，proof 绑定操作者/会话/上下文 | 现有 `/api/verify` + `step_up.consumeSecurityProof`，在 `VERIFICATION_SCOPES` 注册同名范围 |

采用的原因：上游的统计口径、错误文案、授权顺序（角色层级 → 二次验证 → 禁用/撤销 → 审计）和会话失效语义都能用本仓库已有能力一对一映射；无需新增认证体系。

未采用/改造的部分及原因：

1. 上游 `gorm` 软删除由默认 scope 隐式排除；D1 无 ORM，显式加 `deleted_at IS NULL`，避免统计已删用户。
2. 上游备份码是独立表 `TwoFABackupCode`；本仓库 `schema.sql` 把 `backup_codes` 放在 `twofa` 行内，删除该行即等价清理，不额外建表。
3. 上游 GORM 事务实现失败即整体回滚；本地用单次 `DB.batch([DELETE 2FA, UPSERT auth_user_versions])` 保证删除与版本号推进同批提交，显式会话撤销在批次后执行（D1 无跨请求事务层）。
4. 上游 adminRoute 只做 AdminAuth；本地同时套用 GAP-024 权限目录（`user:read` / `user:write`）并保持与相邻用户管理 API 一致的 `legacyAdminDenied` 与角色层级口径，属于现有机制复用，不是新权限系统。
5. 未移植上游复杂的多因素策略/设备信任链：本地 `/api/verify` 已提供 2fa/passkey/password/session 四种已注册方式与单用途 proof，足以满足该 scope 的绑定与重放要求。

## 2. 依赖验证：GAP-022 `reset_passkey`

- `src/auth/passkey.js` 的 `resetPasskey(...)` 与 `src/auth/access_token.js` 的调用点存在；但基准提交中 passkey HTTP 路由只有 `/api/option` 分支可达，`DELETE /api/user/:id/reset_passkey` 实际返回 404。
- 在 `src/index.js` 的通用 `/api/user` 分发前补上一段 `isPasskeyRoute(request.method, path)` → `handlePasskeyRequest(...)` 的入口（函数此前已 import，仅缺路由），不修改 passkey 内部实现。
- 单测 `dependency: DELETE /api/user/:id/reset_passkey is reachable and removes the passkey` 通过：移除 passkey、推进 auth version、撤销目标会话均生效；同一测试文件覆盖 2FA 删除与依赖，避免回退。

## 3. 实现文件

- `src/auth/admin_2fa.js`（新增）：`getTwoFAStats(env)`、`disableUserTwoFA(env, targetId)`、`recordAdmin2FADisable(env, operator, target, proofMethod)`。
- `src/index.js`（局部改动）：
  - import `admin_2fa`；补 GAP-022 passkey 路由入口；
  - `GET /api/user/2fa/stats`、`DELETE /api/user/:id/2fa` 在通用 `/api/user` 之前精确匹配；
  - `resolveCurrentUser` 识别 v2 `<64 hex sid>.<sig>` cookie 并用 `resolveSession(..., {touch:false})` 解析；v1 cookie 的 `iat <= auth_user_versions.updated_at` 视为过期（同秒边界也失效）；
  - 两个 handler：登录 → admin gate → `requirePermission` → 目标存在/角色层级 →（禁用时）单用途 proof → D1 变更 → 审计。
- `src/auth/step_up.js`：新增 `VERIFICATION_SCOPES['admin.user.2fa.disable']`（`methods: ['2fa','passkey','password','session']`）。
- `tests/test_gap029_2fa_admin.mjs`（新增）：19 个用例，真实 Worker router + D1/sqlite fake，覆盖统计（0/计数/软删除/待启用/百分比）、权限拒绝、角色层级、目标不存在、proof 必需/错上下文/重放、无 2FA 报错、审计单行、登录后不再要求 2FA、v2 会话撤销、同秒 v1 cookie 失效、proof 会话绑定、`session` 方式、伪造 sid、GAP-022 依赖。
- `package.json`：`test:unit` 末尾追加新测试（rebase 冲突解决时保留 GAP-008 的 `test_gap008_advancedcustom.mjs` 行）。
- `reports/backtest-local.json` / `.md`：隔离回测的本地产物，已还原到分支原状，不随本 GAP 提交。

## 4. 权限与审计口径

- 认证：`currentUser()` 同时支持 v1 JWT 与 v2 server-side session；匿名返回 `401 unauthorized`。
- 管理身份：`legacyAdminDenied(user)` 保持与既有 admin API 相同；再检查 catalog `user:read`（统计）/ `user:write`（禁用），拒绝时使用现有 `requirePermission` 响应。
- 目标：不存在或软删除 → `404 用户不存在`；同级/更高角色 → `403 No permission to change the 2FA settings of users at the same or higher level`；非法 ID → `400 Invalid user ID`。
- 二次验证：`x-security-proof` 由现有 `/api/verify` 签发，scope `admin.user.2fa.disable`，`context={user_id: targetId}`，并绑定操作者、会话 basis；重放返回 `SECURITY_PROOF_CONSUMED`，上下文不符返回 `SECURITY_PROOF_CONTEXT_MISMATCH`。
- 失败/成功文案与上游一致：`Two-factor authentication is not enabled.`（未启用，不写审计）/ `Two-factor authentication reset`（成功）。
- 审计：`admin_audit` action `user.2fa_disable`，记录 operator id/role、target id、`username=... verification_method=<proof method>`；成功路径严格一行，失败路径零行。

## 5. 验证结果

### 单元测试

- `node tests/test_gap029_2fa_admin.mjs` → **19 passed, 0 failed**（多次复跑稳定）。
- 相关既有单元套件：`test_passkey_core` 13/13、`test_gap001_wiring` 19/19、`test_authz_gap024` 15/15、`test_access_token` 19/19 通过。
- `test_auth_session`（23 passed / 1 failed）、`test_passkey_flow`（15 passed / 6 failed）在干净基准 `6207a36` 的独立 worktree 中逐条复核，失败名称与集合完全相同，属于仓库既有问题，与 GAP-029 改动无关；`test_gap030_user_fields` 的 HTTP 段因无本地 server 而 fetch failed，其纯逻辑段 22/22 通过。本轮另测 `test_gap008_advancedcustom` 28/28 通过（验证 rebase 保留的插件行未被破坏）。

### 隔离全量回测

- 全新本地 D1：删除 `/work/gap029/.wrangler` 后 `wrangler d1 execute newapi-db --local --file schema.sql -y` → `scripts/migrate.py` 的全部幂等语句（缺列检查 + 24 个索引 + data migration marker，因同机多会话并发，`TABLES/INDEXES` 合并为一次 `d1 execute --file`，与逐条执行等价）→ `python3 scripts/seed.py --local --reset`；复核 `MIGRATIONS` 中 56 列全部存在、seed 得到 admin/demo 2 用户。
- 在 `6207a36` 基底上（端口 8991 / inspector 8992；`.dev.vars` 使用 mock OAuth/email 与 dev-only JWT secret）执行 `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8991`：
  - 第一次：**993/1003 passed, 10 failed**；
  - 无其他 backtest 进程的安静窗口内重新 seed 后第二次：**993/1003 passed, 10 failed**。
  - 两次 `fail` 名称逐条比对完全一致，且正好是已知基线：9 × `pxr` + 1 × `gemini-stream: fragmented functionCall args reach chat as one call`；无新增回归。
- push 前 rebase 到 `8e601a9`（并行会话的 pxr/gemini 修复合入，同一修复令基线用例数由 1003 变为 1004）后，换用全新 D1 与独占端口 8995 / inspector 8996 复跑同样命令两次（中间重新 seed、安静窗口）：**两次均 1004/1004 passed, 0 failed**。基线的 10 项失败已被并行修复消除，GAP-029 未引入任何新增失败。

线上形态抽查（本地 Worker，回测后的库）：匿名 `GET /api/user/2fa/stats` → 401；admin 登录后同一端点 → `{"success":true,...,"data":{"total_users":10,"enabled_users":0,"enabled_rate":"0.0%"}}`；未启用用户的 `DELETE /api/user/2/2fa` 无 proof → 403 `SECURITY_PROOF_REQUIRED`，均与路由/门禁设计一致。

## 6. 边界

未修改 `src/billing.js`、passkey 内部实现、并行 GAP-004 part 2、其他回退路由、GAP-008/010、`.github/workflows/deploy.yml` 或他人报告；`src/index.js` 改动仅限上述路由与 cookie 解析分支；`reports/backtest-local.json` / `.md` 为本地回测产物（本 worktree 内重新生成后已还原），不进入提交。

GAP-029-DONE
