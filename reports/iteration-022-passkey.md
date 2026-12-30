# 迭代 022 · GAP-022 Passkey / WebAuthn — 执行报告

- 日期：2026-11-24
- 上游：`QuantumNous/new-api`（任务基准 `185e1e5`；执行端 `/tmp/upstream-new-api` 当前 HEAD 为 `6627f0e`，逐文件核对的文件与 185e1e5 一致）
- 本轮目标：**只写新模块 + 新测试，不接线、不改任何现有文件、不 commit**
- 状态：**新模块与测试全绿**；未接入 `src/index.js`

## 0. 开工前说明

- 任务点名的 `reports/upstream-gap-queue-v2.md` 在磁盘上不存在；可读的是
  `reports/upstream-gap-queue.md`（GAP-022 节）与 `reports/iteration-g-passkey.md`。
  本报告以这两份为准。
- 上一轮（iteration G）已经把 WebAuthn 原语、可发现登录、step-up proof、
  RP 域设置写入已提交文件（`src/auth/{webauthn,passkey,passkey_domains,
  passkey_session_proof,passkey_http,session,auth_database,schema}.js`）。
  本轮**没有改动它们**，而是补齐它明确列为“未做”的上游功能，并把它们用一套
  可运行的测试覆盖起来。
- 上一轮 `tests/test_passkey_flow.mjs` 6 条失败的根因是
  `tests/auth_fake_db.mjs` 依赖 `external/tools/sql.js`，而该目录在干净检出中为空。
  本轮新增 `tests/fake_d1_node_sqlite.mjs`（Node 22+ 内置 `node:sqlite`），
  不改旧文件，用新套件覆盖同一批语义。

## 1. 对照上游读过的源码

| 上游文件 | 本轮的用途 |
| --- | --- |
| `controller/passkey.go` | 注册/登录/删除/状态/step-up/管理员重置的语义与响应字段 |
| `controller/login_verification.go` | `LoginPasskeyBegin` / `LoginPasskeyFinish`：passkey 作为登录第二因子 |
| `service/login_verification.go` | `StartLoginVerification` / `RequireLoginVerification` / `CompleteLoginVerification`，TTL=5min、auth_version 绑定、单次消费 |
| `model/login_verification.go` | 登录流与 session 下发在同一事务、指纹 `{AuthVersion, LoginMethod}` 比对 |
| `model/passkey.go` | 凭据字段、`UpdatePasskeyAssertionState`（只更新计数器/标志位） |
| `model/passkey_option.go`、`setting/system_setting/passkey.go` | 选项表设置、`WithDefaults`、`Enabled` 默认 false、显式 RP ID 才做规范化 |
| `controller/audit.go` | `recordUserSecurityAudit` / `recordManageAuditFor`：`user.passkey_register/delete`、`user.security_verify`、`user.reset_passkey` |
| `router/api-router.go` | 路由表：`/login/passkey/*` 与 `/passkey/login/*` 是两条不同的流 |

## 2. 新增文件

### 2.1 `src/auth/passkey_login_verification.js`（核心新模块）

实现上游“**passkey 作为登录第二因子**”的整条链路，使用现有 `auth_flows`
表（无新 DDL），复用现有 `webauthn.js` 校验、`passkey.js` 凭据读取、
`session.js` 的 auth_version。

流程：

```
密码登录成功
  -> startLoginVerification(env, user)                    服务端登录流（TTL 300s）
  -> POST /api/user/login/passkey/begin  {flow_token, rp_id}
  -> POST /api/user/login/passkey/finish {flow_token, passkey_flow_token, credential}
  -> 返回 { status, body, login:{userId, authVersion, loginMethod, method} }
     （会话签发留给调用方：这是与现有会话体系唯一的接口点）
```

导出：

| 导出 | 作用 |
| --- | --- |
| `startLoginVerification` / `createLoginVerification` | 创建登录流；无 passkey 时返回 `VERIFICATION_UNAVAILABLE`；返回上游 `LoginChallenge` 形状 `{require_verification, flow_token, expires_at, methods, auth_version}` |
| `requireLoginVerification` | 非消费式校验：token、有效期、`users.status=1`、当前 `auth_version` 与流内一致、请求的 method 在流内可用 |
| `loginPasskeyBegin` | 读凭据、绑定 RP ID、生成 challenge，写 `login_passkey` 流；返回 `options`（并附 `publicKey` 别名）与 `rp_ids` |
| `loginPasskeyFinish` | 单次消费 passkey 流 → 校验断言 → 更新计数器（条件更新 + 回读防并发）→ 最后才消费登录流；返回已验证身份 |
| `flattenCredential` | 浏览器 `PublicKeyCredential` → 扁平字段（与 `passkey_http` 同名实现保持一致） |
| `handleLoginPasskeyRoutes` | 路由适配器，返回 `{status, body, headers}` 或 `null` |
| `isLoginPasskeyRoute` / `hasPasskey` / 常量 | 路由与集成辅助 |

安全语义（与上游逐条对应）：

- 登录流**服务端持有**，客户端只拿 64 hex 一次性 token（库里存 sha256）。
- WebAuthn 流同时绑定 `login_flow_hash` **和** `auth_version`；凭据的 RP ID 不允许被登录流改写。
- 断言失败时**不消费登录流**（可重试），但 passkey challenge 已消费（不可重放）；
  断言成功后才消费登录流（不可复用）。
- 计数器用 `sign_count <= ?` 条件更新并回读，拒绝并发/克隆回退。
- 会话/角色变更不在本模块内发生，只返回身份。

### 2.2 `src/auth/passkey_settings.js`

上游 `PasskeySettings` 的选项表读取层，补上“`PasskeyEnabled` 从 D1 选项读取”这一缺口。

- 同时理解上游整体配置 `passkey`（JSON blob）与本地逐项键
  `passkey.enabled / rp_id / legacy_rp_ids / origins / rp_display_name /
  allow_insecure_origin / user_verification / attachment_preference`，
  逐项键优先；env（`PASSKEY_ENABLED`、`APP_NAME`/`PASSKEY_RP_NAME`、
  `PASSKEY_ORIGINS`）作为显式覆盖。
- 默认 `enabled=false`、`userVerification='preferred'`（与上游一致）。
- 校验复用 `passkey_domains.js` 的 `normalizeRPID` / `parseOrigins` /
  `parseLegacyRPIDs` / `withDefaults` / `relyingPartyIDs`：显式 RP ID 规范化并校验，
  ServerAddress 推导值不强制校验（上游“Restrict explicit RP IDs, not that URL”）。
- `passkeyRouteConfig(settings, {host})` 直接产出 `passkey.js` 需要的 cfg 形状。
- `loadPasskeySettings(env, store?)` 从 D1 读；无 DB 返回 `DB_UNAVAILABLE` 而不是抛错。

### 2.3 `src/auth/passkey_audit.js`

上游 `recordUserSecurityAudit` / `recordManageAuditFor` 的本地落点（写入既有
`admin_audit` 表）：

- `PASSKEY_AUDIT_ACTIONS`：`user.passkey_register` / `user.passkey_delete` /
  `user.security_verify` / `user.reset_passkey`。
- `recordPasskeyAudit` + `recordPasskeyRegister/Delete/Verify/AdminReset`。
- `auditDetail` 只保留原始类型字段（丢弃对象/凭据），限长 2000，防日志注入。
- 管理员重置记录 operator / operator_role / target。
- audit 失败**不抛出**、不影响认证成功（与上游“审计失败不阻断”一致）。

### 2.4 测试与测试替身

| 文件 | 说明 |
| --- | --- |
| `tests/fake_d1_node_sqlite.mjs` | 基于 Node 22+ 内置 `node:sqlite` 的 D1 替身，复刻 `prepare/bind/first/all/run/batch`（含 `DELETE ... RETURNING`、事务） |
| `tests/test_passkey_core.mjs` | 现有 `passkey.js` 的完整 ceremony：注册（含会话轮换）、状态、可发现登录、replay、计数器回退、错误 origin、step-up、删除、legacy cookie 回退 |
| `tests/test_passkey_login_verification.mjs` | 新模块：登录流创建/查找/过期/auth_version 失效、begin、finish、嵌套 credential、失败后重试、双 token replay、跨流绑定、禁用用户、路由 |
| `tests/test_passkey_settings_audit.mjs` | 设置解析/校验/route config/选项表读取；审计写入/查询/清洗/失败容忍 |

## 3. 开源方案评估（复用优先）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| `@simplewebauthn/server` | 不采用 | 上游 Go 库的 JS 对应物，但 Node 依赖重、本仓库 `package.json` 不可改；且现有手写 `webauthn.js` 已覆盖验证逻辑（39 项测试） |
| `go-webauthn/webauthn` | 仅作语义参考 | Go，Workers 不可用 |
| `sql.js`（WASM SQLite） | 不采用 | 上一轮测试替身依赖它，但 `external/tools` 为空导致 6 条测试无法运行；需额外安装 |
| **`node:sqlite`（Node 内置）** | **采用（仅测试）** | Node 22+ 内置、零依赖、真实 SQLite 语义，直接解决测试不可运行的问题 |
| `passkey_domains.js` / `webauthn.js` / `session.js` | **复用** | 域名规范化、断言校验、auth_version 都在既有模块，新模块只做编排，避免重复造轮子 |

## 4. 测试结果

`node tests/<file>`：

| 套件 | 结果 |
| --- | --- |
| `test_webauthn.mjs`（既有） | 39 passed, 0 failed |
| `test_passkey_domains.mjs`（既有） | 20 passed, 0 failed |
| `test_passkey_core.mjs`（新） | 13 passed, 0 failed |
| `test_passkey_login_verification.mjs`（新） | 18 passed, 0 failed |
| `test_passkey_settings_audit.mjs`（新） | 14 passed, 0 failed |

合计 **104 passed / 0 failed**。全部为纯 node 单元/集成测试，无需 wrangler。

`curl http://127.0.0.1:8787/config` 在本轮验证时返回连接失败（共享实例当时未运行）；
本轮没有改动运行中的代码，也没有启动或重启任何实例，因此未做 D1/wrangler 端到端验证。

## 5. 接线时需要改的地方（具体到文件与函数）

> 以下全部**未执行**，仅供后续接线会话参考。

1. **`src/index.js` — 启动/定时**
   - 启动时调用 `ensureAuthSchema(env)`（`src/auth/auth_database.js`）；已有
     `applyAuthSchema` 的调用可保留。
   - `scheduled` 调用 `cleanupAuthTables(env)`，清理过期的 `auth_flows`。

2. **`src/index.js` — 密码登录分支（`handleUser`，`sub === 'login'`，约 377–407 行）**
   - 在 TOTP 判定之后、签发 cookie 之前：
     ```js
     const pk = await getPasskeyByUser(env, user.id);
     if (pk) {
       const ch = await startLoginVerification(env, user, { loginMethod: 'password' });
       if (ch.ok) return ok({ require_verification: true, flow_token: ch.flow_token,
         expires_at: ch.expires_at, methods: ch.methods }, '需要安全验证');
     }
     ```
   - 若同时启用 TOTP，先保持现有 TOTP 分支；passkey 分支只在该用户有 passkey 时触发。

3. **`src/index.js` — 新增两条路由（必须在现有 `/api/user/` 分发之前）**
   ```js
   const pk = await handleLoginPasskeyRoutes(request, env, url, {
     passkeyConfig: /* passkeyRouteConfig(await loadPasskeySettings(env).then(r=>r.value), {request}) */,
   });
   if (pk) return json(pk.body, pk.status, pk.headers);
   ```
   - **调用顺序至关重要**：必须早于
     `passkey_http.handlePasskeyRequest`，因为后者目前把
     `/api/user/login/passkey/{begin,finish}` 当成“可发现登录”的别名处理。
   - 返回的 `result.login`（`{userId, authVersion, loginMethod, method}`）由该分支
     负责签发会话（本地用 `signSession`；若启用 `session.js` 用 `createSession`），
     并 `attachCookie`。

4. **`src/index.js` — 其余 passkey 路由**
   - 在 `/api/` 分发前加入：
     ```js
     const r = await handlePasskeyRequest(request, env, url, { proof: request.headers.get('x-security-proof') });
     if (r) return json(r.body, r.status, r.headers);
     ```
   - 其中 `verbatim DELETE /api/user/:id/reset_passkey` 已由 `passkey_http.js` 处理。

5. **`src/index.js` — option 路由（`handleOption`，约 2462 行）**
   - `PUT /api/option/passkey/domains` 由 `passkey_http.js` 覆盖；
   - 新增 `GET /api/option/passkey` 返回 `passkey_settings`（只读公开字段）与
     `PUT/PATCH /api/option/passkey` 写 `passkey.enabled` 等标量键（需 root），
     读写都用 `loadPasskeySettings` / `validatePasskeySettings`。

6. **审计挂载（不改本模块，接线时补调用）**
   - 注册成功后：`recordPasskeyRegister(env, user.id, {rp_id, method:'passkey'})`。
   - 删除成功后：`recordPasskeyDelete(env, user.id)`。
   - step-up 成功后：`recordPasskeyVerify(env, user.id, {scope})`。
   - 管理员重置：`recordAdminPasskeyReset(env, operator, targetId, {username})`。
   - 注意：这些事件需要在 `passkey_http.js` / 路由层调用，`passkey.js` 本身不写审计。

7. **`passkey_http.js`（既有文件，接线时需小改）**
   - 删除或改写 `ROUTES` 中 `POST /api/user/login/passkey/{begin,finish}` 的别名，
     交给本模块；`isPasskeyRoute` 也要排除这两条，否则会抢先命中。

## 6. 遗留问题 / 风险

1. **`session.js::bumpAuthVersion` 首次 bump 不递增**（GAP-021 遗留）：
   用户没有 `auth_user_versions` 行时，`INSERT ... VALUES (?, 1, ...)` 后
   `getAuthVersion` 仍返回 1，第一次“改密/改 passkey”不会让旧会话失效。
   本模块通过 `getAuthVersion` 读取当前版本，逻辑正确；测试里用两次 bump 绕过。
   接线前建议修 `session.js`（例如首次插入时写 2，或先确保行存在再 +1）。
2. **设置默认值与既有模块不一致**：上游/本模块默认 `enabled=false`，而
   `passkey.js::loadPasskeyConfig` 默认 `PASSKEY_ENABLED='true'`。接线时如果
   直接用 `passkeyRouteConfig` 覆盖 env 配置，会让未配置的部署关闭 passkey；
   需要产品决策（建议按上游默认关闭，并在迁移脚本里写入 `passkey.enabled=true`
   以保持现有部署行为）。
3. **`allow_insecure_origin` 实际不可用**：`passkey_domains.parseOrigins` 只接受
   https，因此 http origin 会被拒绝（比上游更严）。本地开发用
   `http://localhost` 时仍走 `checkOrigin` 的 localhost 特例，但显式配置 http
   origin 会失败。如确需支持，需在 `parseOrigins` 增加受 flag 控制的 http 分支。
4. **`passkey.js` 登录 finish 的请求体契约依赖 HTTP 适配器**：
   `handlePasskeyRoutes` 直接调用时要求扁平 `credential_id`；上游形状
   `{credential:{rawId|id,...}}` 需经 `passkey_http.flattenCredential`。
   新模块 `passkey_login_verification.js` 内置了自己的 `flattenCredential`，
   两层一致，但接线路由必须走其中一层。
5. **旧测试 `tests/test_passkey_flow.mjs` 仍不可运行**（缺 sql.js，按约束未改）。
   新套件已覆盖相同语义；建议后续删除/迁移旧套件，或在 CI 中改用
   `tests/fake_d1_node_sqlite.mjs`。
6. **未做 D1 实机验证**：共享 `:8787` 验证时不可达，本轮未启动隔离实例。
   新代码未接入 `index.js`，理论上不影响回测基线（970/970），但未实测。
7. `admin_audit` 的 `run()` 在 D1 会返回 `meta.last_row_id`，测试替身未实现，
   `recordPasskeyAudit` 的 `id` 在单测里为 `null`；不影响功能。

## 7. 约束遵守

- 只新增文件：3 个 `src/auth/*.js`、1 个测试替身、3 个测试、本报告。
- 未修改 `src/index.js`、`src/responses.js`、`src/protocol_convert.js`、
  `tests/backtest.py`、`package.json`、`DESIGN.md`、`wrangler.toml`。
- 未 commit；未启动/重启任何 wrangler 实例；未碰其他会话的文件。
