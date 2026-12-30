# Iteration GAP-024 · RBAC 目录接线 / can() 鉴权 / channel-key step-up

上游基线：QuantumNous/new-api @ `185e1e5`（本地源码 `/tmp/upstream-new-api`）
策略层：`src/auth/authz.js`（本迭代前已提交，`node tests/test_authz.mjs` 16/16）

## 0. 磁盘现状与起点

开工前先核对了磁盘，确认“策略层已就绪、接线为零”：

| 检查项 | 现状 |
| --- | --- |
| `src/auth/authz.js` | 已在 HEAD，导出 `catalog/catalogForUser/can/evaluatePermission/loadPrincipal/roleDescriptors(新增)/createRole/updateRole/deleteRole/assignRoles/ensureAuthzSchema/canManageTarget` |
| `tests/test_authz.mjs` | 16 passed / 0 failed |
| `src/index.js` 中 `authz` 引用 | 0 处（未接线） |
| `GET /api/authz/catalog` | 未注册（落到 `/api/*` 的 404） |
| `POST /api/channel/:id/key` | 不存在（`handleChannel` 里没有该匹配） |
| `isAdmin` / `requireAdmin` | `src/index.js:416` 定义，调用点 10 处 |
| 本迭代产物 `reports/iteration-024-catalog.md` | 不存在 |

因此本报告的全部代码改动都是本次新增；没有与任务冲突的既有产物（唯一例外见 §5“与既有产物的两处冲突”）。

## 1. 上游对照

### 1.1 目录接口

| 上游 | 本地实现 |
| --- | --- |
| `router/authz-router.go`：`/authz` 组挂 `middleware.AdminAuth`，仅 `GET /authz/catalog` | `src/index.js` 分发段新增 `path === '/api/authz/catalog'`（含尾斜杠）→ `handleAuthzCatalog` |
| `controller/authz.go:GetPermissionCatalog` → `{success, message:"", data:{resources, roles}}` | 同形信封：`{success:true, message:'', data}` |
| `service/authz/registry.go` `ResourceDefinition{resource,label_key,actions[]{action,label_key,description_key}}` | 同名字段全部输出；`label_key`/`description_key` 采用 `authz.resource.<key>` / `authz.action.<res>.<act>`(.hint) 形式 |
| `service/authz/role.go` `Roles()` → `{key,name,built_in,superuser,sort,grants{resource:{action:bool}}}` | `roleDescriptors()` 逐字段同形；`grants` 为按资源×动作的布尔矩阵 |
| `AdminAuth`（admin 或 root） | `requirePermission(env,user,'authz:read')`：root 直接通过，admin 由 DefaultRoles 基线通过，自定义角色需显式绑定 `authz:read` |

本地额外字段（**加法，不破坏上游同形**，供权限编辑器与测试使用）：
`resources[].label`、`resources[].actions[].allowed`、`actions[].defaultRoles`、`actions[].id`、
`data.roles[].sort`、`data.role_keys`、`data.user_role`、`data.custom_roles`、`data.permissions`。
响应带 CORS 头（本版 dashboard 直读；上游同接口无 CORS，属本方增量）。

### 1.2 can() 替换 isAdmin

上游没有 `role >= 10` 的粗粒度判断，权限全由 `authz` 目录 + 角色基线求值。本地把
`isAdmin(user)` / `requireAdmin(user)` 删除，改为：

```js
requirePermission(env, user, permission)   // 401 未登录 / 403 无权限
```

求值顺序仍由策略层决定：root > 个人 allow/deny > 自定义角色绑定 > admin 基线，
未注册权限 fail closed。逐路由映射（与上游 `channelPermissionRoutes` 等表对应）：

| 本地路由 | 权限 | 上游对照 |
| --- | --- | --- |
| `GET /api/user/`, `/search`, `/:id` | `user:read` | UserRead |
| `POST /api/user/`, `PUT /api/user/`, `DELETE /api/user/:id` | `user:write` | UserWrite |
| `POST /api/user/manage` | `user:manage` | ManageUser |
| `GET /api/channel/`, `/search`, `/:id` | `channel:read` | ChannelRead |
| `PUT /api/channel/:id` | `channel:write` | ChannelWrite |
| `POST /api/channel/:id/status`, `status/batch`, `test*`, `update_balance*`, `multi_key/manage` | `channel:operate` | ChannelOperate |
| `POST /api/channel/`, `DELETE /api/channel/:id` | `channel:sensitive_write` | ChannelSensitiveWrite |
| `POST /api/channel/:id/key` | `channel:secret_view` + step-up | ChannelSecretView + SecureVerificationRequired |
| `GET /api/log/`, `/search`, `/export`；`/api/log/self` 的时间窗放开 | `log:read` | LogRead |
| `GET /api/log/cleanup/preview`, `POST /api/log/cleanup` | `log:cleanup` | LogCleanup |
| `GET /api/audit/` | `audit:read` | AuditRead |
| `GET /api/redemption/` / 写操作 | `redemption:read` / `redemption:write` | RedemptionRead/Write |
| `GET /api/data/users|/flow` | `data:read` | DataRead |
| `GET /api/group/ratio` / `PUT` | `group:read` / `group:write` | GroupRead/Write |
| `GET /api/option*` / 写 | `option:read` / `option:write` | OptionRead/Write |

### 1.3 channel key step-up

| 上游 | 本地实现 |
| --- | --- |
| `router/channel-router.go`: `POST /:id/key` = `AdminAuth + RootAuth + CriticalRateLimit + DisableCache + SecureVerificationRequired` | `handleChannel` 首段匹配 `^/api/channel/(\d+)/key$`，仅 POST；权限 `channel:secret_view`（默认仅 root 基线） |
| `middleware/secure_verification.go`：要求 scope `channel.key.read`，context `{"channel_id":N}` | 同一 scope 串 `channel.key.read`（`CHANNEL_KEY_READ_SCOPE`），context `{channel_id}` |
| 证明走 `X-Security-Proof`，一次性消费 | 复用本地 `passkey_session_proof.consumeProof`（单条 `DELETE ... RETURNING` 原子消费，绑定 user + session basis + scope + context hash） |
| `controller.GetChannelKey`：审计 + 返回明文 key | 先写 `admin_audit(action='channel_key_view', target_id, detail=name)`，再返回 `{key}` |
| 错误：无证明 / 过期 / 重放 / scope、context 不匹配 | `403 {code: SECURITY_PROOF_REQUIRED|EXPIRED|INVALID|SCOPE_MISMATCH|CONTEXT_MISMATCH|CONSUMED}` |

key 仍然只在列表/详情里保持掩码（`channelView`），step-up 是唯一泄漏点。

## 2. 复用取舍（开源方案）

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| **Casbin**（上游历史版本用过，Go 端已移除） | **不采用** | 上游 `185e1e5` 已改为代码注册 `DefaultRoles` + `authz.Catalog()`，不再依赖 Casbin 模型文件；本地策略层已按该语义实现并有 16 条测试 |
| `node-casbin` | **不采用** | 依赖 Node `fs`/文件模型加载，Workers 无文件系统，需自带 loader 打补丁；为一个已存在的策略层引入 1.5k 行依赖不划算 |
| `@casl/ability` | **不采用** | 面向前端同构的 ABAC DSL，需要额外维护 subject/field 映射；无法直接表达本版“资源×动作 + 角色基线 + fail closed”的目录，也无法与上游 catalog 同形 |
| `accesscontrol` | **不采用** | 同上，且不支持“未知权限 fail closed”的目录驱动求值 |
| 复用本地 `passkey_session_proof.js` 做 step-up | **采用** | 已有单次消费、TTL、session basis（sid+created_at+auth_version）绑定与原子消费，语义等价上游 `SecurityVerification`（上游用 JWT + SessionVersion，本版无状态会话用 basis 覆盖同一攻击面），且已被 Passkey 管理操作使用 |
| 复用本地 passkey 验证流程铸造证明 | **采用** | `POST /api/user/passkey/verify/begin` 接受任意 `scope` + `context`，`finish` 落 `auth_passkey_session_proofs`，无需为 channel key 新增协议 |

## 3. 改动文件

| 文件 | 改动 |
| --- | --- |
| `src/index.js` | ① 新增 `handleAuthzCatalog` 与 `/api/authz/catalog` 分发；② `isAdmin`/`requireAdmin` → `requirePermission()`（10 个调用点按 §1.2 映射）；③ 新增 `POST /api/channel/:id/key` + `requireStepUpProof()`；④ `ensureAuthzSchema` 并入惰性 DDL 引导（`ensureAuthSchemaOnce`）；⑤ `GET /api/log/self` 的时间窗放开改用 `can(env,user,'log:read')` |
| `src/auth/authz.js` | ① `catalog()` 增补 `label_key` / `description_key`；② 新增导出 `roleDescriptors()`（上游 `Roles()` 同形的基线授权矩阵）；③ `catalogForUser()` 的 `roles` 改为 descriptor 列表，另加 `role_keys`（原扁平列表） |
| `tests/test_gap024_authz_live.mjs`（新） | 36 条在线接线断言（目录同形、403 矩阵、自定义角色、step-up） |
| `reports/iteration-024-catalog.md`（新） | 本报告 |

未触碰：`tests/backtest.py`、billing、responses、protocol_convert、session.js、security、dashboard_billing、tasks、订阅/握手/Passkey 路由；未 commit。

## 4. 测试与回测

| 检查 | 结果 |
| --- | --- |
| `node tests/test_authz.mjs` | **16 passed / 0 failed** |
| `node tests/test_gap024_authz_live.mjs`（:8787 在线） | **36 passed / 0 failed** |
| `npm run test:unit`（57 个模块套件） | 全部通过（exit 0，无 `not ok`） |
| `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | **974 / 981**，失败 7 条与基线完全一致（3 oracle 硬编码旧 cookie、3 pxr、1 gemini-stream），**无新增回归** |

在线断言覆盖：
- 目录：未登录 401；admin 200 且信封为 `{success,message,data}`；`resources` 每项 `resource/label_key/actions[action,label_key,description_key]`；`roles` 为 `{key,name,built_in,superuser,grants}` 且 `root.superuser=true`、`grant.root.channel.secret_view=true`、`grant.admin.channel.secret_view=false`、`grant.admin.option.write=false`；`allowed` 随调用者变化。
- 403 矩阵：普通用户对 12 个 admin 接口全部 403 且 `success:false`，同时个人接口仍 200。
- 自定义角色：仅绑定 `log:read` 的用户可读 `/api/log/`（200）、`/api/channel/`（403）；绑定 `authz:read` 后目录可读且 `allowed` 随绑定变化；`enabled=0` 立即失效、恢复后再次生效。
- step-up：admin 无 `channel:secret_view` → 403；root 无证明 → `SECURITY_PROOF_REQUIRED`；伪造证明 → `SECURITY_PROOF_INVALID`；context 绑定错误渠道 → `SECURITY_PROOF_CONTEXT_MISMATCH`；有效证明 → 200 且返回明文 key；重放 → 403；他人证明 → 403；`GET` 该路径 → 404；普通渠道读取不受影响。

## 5. 与上游的已知偏离 / 与既有产物的冲突

1. **`LEGACY_ADMIN_GRANTS`（唯一的行为性偏离）**：`channel:sensitive_write`、`option:write`、`audit:read` 在上游是 **root-only**（无 `DefaultRoles`）。本版历史上 `role>=10` 的 admin 一直能做这三件事（dashboard、种子 admin、回测都依赖）。若严格按上游改成 root-only，回测新增 7 条失败（渠道创建/审计读取等）。因此 `requirePermission` 对这三个权限保留“内置 admin 通过”的兼容基线，自定义角色仍需显式绑定；目录里的 `defaultRoles`/`grants` 仍如实反映上游（admin 为 `false`）。
   后续若把 dashboard/回测切到 root 账号，删掉这个 Set 即可完全对齐上游。
2. **`catalogForUser().roles` 由字符串数组改为 descriptor 列表**（另有 `role_keys` 保留原列表）。本仓库内除测试外无消费者（`rg authz static/ src/ tests/`），不影响回测。
3. **`src/auth/passkey_session_proof.js` 的 `VERIFICATION_SCOPES` 没有 `channel.key.read`**：该文件归 GAP-022 会话，本次未改。实际链路不受影响——`verify/begin` 接受任意 `scope` 字符串并原样落库，因此 step-up 证明可以正常铸造；建议 GAP-022 合并时补一个常量并导出（纯可读性）。
4. **策略层自愈**：曾尝试在 `loadPrincipal` 里对 “no such table” 自愈，但会破坏既有测试“DB 故障绝不变成授权（缺表必须抛错）”，故撤回；改为在 Worker 的惰性 DDL 引导中登记 `ensureAuthzSchema`（与 session/auth DDL 同一入口），生产环境同样生效，且保留 fail-closed 语义。
5. 上游没有自定义角色的 HTTP 接口（`authz-router.go` 只有 catalog），因此本次未新增角色 CRUD 路由；自定义角色仅由策略层 API / 既有数据通路管理。
6. `src/auth/access_token.js:178` 把 `GET /api/authz/catalog` 声明为 `user:read`（PAT 的粗粒度前置门）。本次未改该文件（不在授权范围）：最终权限仍由 `requirePermission('authz:read')` 决定，不存在越权；建议后续把它改成 `authz:read` 以保持一致。

## 6. 复现

```bash
npx wrangler dev --port 8787 --local      # 仓库根
node tests/test_authz.mjs
node tests/test_gap024_authz_live.mjs     # 需要 :8787
npm run test:unit
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
```
