# iteration-030 · GAP-030 用户字段与自助账号模块

- 任务：GAP-030（v2 队列标记 `missing`，P1）— 用户字段补齐 + 自助账号接口，只写新模块、不接线。
- 上游基准：`QuantumNous/new-api`（任务给的是 `185e1e5`；执行端 `/tmp/upstream-new-api` 里该 commit 已不存在，clone 的 `main` 为 `6627f0e`，且初始是 sparse-checkout 只有 `web/`。已恢复全量树并以 `6627f0e` 的 `model/user.go` / `controller/user.go` / `router/api-router.go` / `relaykit/dto/user_settings.go` 为基准。User 结构体在 185e1e5→6627f0e 间未见字段增删，但报告以此说明差异来源）。
- 本地：`/home/collin/newapi`，只新增 3 个文件，未改任何现有文件，未 commit。

---

## 1. 字段对照表（上游 User vs 本地 D1 `users`）

本地现状（`schema.sql:4-23`）：`id / username / password_hash / email / role / status / group_name / quota / used_quota / request_count / aff_code / aff_count / aff_quota / aff_history_quota / github_id / created_at / updated_at`。

| 上游字段（model/user.go） | 本地 | 处理 | 说明 |
| --- | --- | --- | --- |
| `DisplayName` | **缺** | 新增 `display_name TEXT NOT NULL DEFAULT ''` | 本地 `publicUser()` 早已读取 `u.display_name`，但列不存在 |
| `Remark` | **缺** | 新增 `remark TEXT NOT NULL DEFAULT ''` | 管理员备注；自助更新不写（上游 UpdateSelf 也不写） |
| `Setting` | **缺** | 新增 `setting TEXT NOT NULL DEFAULT '{}'` | 上游为 TEXT JSON；默认用 `{}` 便于解析 |
| `InviterId` | **缺** | 新增 `inviter_id INTEGER NOT NULL DEFAULT 0` | 注册邀请链 |
| `LastLoginAt` | **缺** | 新增 `last_login_at INTEGER NOT NULL DEFAULT 0` | 登录成功/刷新时更新（`touchLastLogin`） |
| `AuthVersion` | **缺** | 新增 `auth_version INTEGER NOT NULL DEFAULT 1` | 见 §5 遗留：本地已有 `auth_user_versions` 表承载版本 |
| `DeletedAt` | **缺** | 新增 `deleted_at INTEGER`（可空） | 上游 GORM 软删除；模块按 `deleted_at IS NULL` 过滤 |
| `StripeCustomer` | **缺** | 新增 `stripe_customer TEXT NOT NULL DEFAULT ''` | 支付关联 |
| `GitHubId` | 有 | 保留 | |
| `DiscordId` | **缺** | 新增 `discord_id TEXT NOT NULL DEFAULT ''` | |
| `OidcId` | **缺** | 新增 `oidc_id TEXT NOT NULL DEFAULT ''` | |
| `WeChatId` | **缺** | 新增 `wechat_id TEXT NOT NULL DEFAULT ''` | |
| `TelegramId` | **缺** | 新增 `telegram_id TEXT NOT NULL DEFAULT ''` | |
| `LinuxDOId` | **缺** | 新增 `linux_do_id TEXT NOT NULL DEFAULT ''` | |
| `AccessToken` / `AccessTokenCreatedAt` | 缺 | **不新增** | 上游已标 Deprecated；CF 版用签名 session + PAT（`src/auth/access_token.js`）。模块里保留元数据但 DDL 过滤掉 |
| `Password` | 有（列名 `password_hash`） | 保留 | 命名差异 |
| `Group` | 有（列名 `group_name`） | 保留 | 命名差异 |
| `AffHistoryQuota` | 有（列名 `aff_history_quota`） | 保留 | 上游列名是 `aff_history`，本地不同名 |
| `HasPassword` | 由 `password_hash <> ''` 派生 | 视图输出 `has_password` | 非真实列 |

新增列清单（`USER_FIELD_ORDER`，13 个）：`display_name, remark, setting, inviter_id, last_login_at, auth_version, deleted_at, stripe_customer, discord_id, oidc_id, wechat_id, telegram_id, linux_do_id`。

索引（`USER_FIELD_INDEXES`）：display_name / email / inviter_id / deleted_at / discord_id / oidc_id / wechat_id / telegram_id / linux_do_id / stripe_customer。

---

## 2. 模块清单（全部新建）

### `src/users/fields.js`
纯数据/投影层，不 import db.js/index.js：

- `USER_FIELD_COLUMNS` / `USER_FIELD_ORDER` / `USER_FIELD_DDL` / `USER_FIELD_INDEXES` / `DEPRECATED_USER_FIELDS`：字段元数据与 ALTER DDL。
- `USER_SETTING_DEFAULTS` / `NOTIFY_TYPES`：对齐 `relaykit/dto/user_settings.go` 的 UserSetting（notify_type, quota_warning_threshold/enabled, webhook_*, notification_email, bark_url, gotify_url/token/priority, upstream_model_update_notify_enabled, channel_notify_enabled, accept_unset_model_ratio_model, record_ip_log, sidebar_modules, billing_preference, language）。
- `parseUserSetting` / `serializeUserSetting` / `mergeUserSetting` / `normalizeSidebarModules`：容错 JSON，丢弃未知键，保持未提交字段。
- `normalizeEmail` / `isValidEmail` / `validateUsername(≤20)` / `validateDisplayName(≤20)` / `validateRemark(≤255)` / `validatePassword(8-128)`。
- `SELF_USER_COLUMNS` / `selfUserView(row)`：对齐 `model.GetSelfUserById` 的 SELECT 与 `controller.buildSelfUserData` 的响应（`group_name→group`、`aff_history_quota`、`has_password`、`sidebar_modules`、`permissions`），绝不返回 `password_hash`。
- `calculateUserPermissions(role)`：root(100)/admin(10)/user 的 sidebar 权限，对齐上游。

### `src/users/self_account.js`
DB 服务函数，统一返回 `{ ok, message, code?, status?, data? }`，调用方再转 `ok()/fail()`：

| 上游路由 | 本地函数 | 行为 |
| --- | --- | --- |
| `GET /api/user/self` | `getSelf(DB, userId, {adminPermissions})` | 读 `SELF_USER_COLUMNS`，软删除用户 404 |
| `PUT /api/user/self` | `updateSelf(DB, userId, body, {hashPassword,verifyPassword,now})` | 顺序：密码（校验原密码、8-128、bump 版本、清 session）→ sidebar_modules → language → username/display_name。忽略 role/status/quota 注入 |
| `PUT /api/user/setting` | `updateUserSetting(DB, userId, body)` | 严格校验 notify_type/阈值/URL/邮箱；只保留所选通知渠道配置；管理员专属开关仅 role≥10 生效 |
| `GET /api/user/aff` | `getAffCode(DB, userId, {generate,now})` | 空则生成 4 位码并落库，冲突重试 |
| `GET /api/user/self/groups` | `getSelfGroups(DB, userId, {maps})` | 复用 `groups.usableGroups` |
| `DELETE /api/user/self` | `deleteSelf(DB, userId, {now})` | 拒绝 root(100)；软删除 `deleted_at`、`status=2`、删 tokens、bump 版本、revoke sessions |
| 邮箱绑定（上游 `/api/oauth/email/bind*`） | `changeEmail(DB, userId, email, {now})` | 归一化 + 唯一性 + 落库；**验证码门禁留给接线** |
| 登录后 | `touchLastLogin(DB, userId)` | 写 `last_login_at` |
| 内部 | `bumpAuthVersion` / `missingUserColumns` | 复用 `auth_user_versions` 语义；迁移自检 |

### `tests/test_gap030_user_fields.mjs`
22 个用例，使用项目现有 `tests/auth_fake_db.mjs`（sql.js 真实 SQLite）。覆盖：DDL/字段表、UserSetting 解析序列化、视图形状与脱敏、权限、GET/PUT self（资料、密码、sidebar、language、越权字段）、PUT setting 校验与清理、aff、groups、changeEmail、touchLastLogin、DELETE self（root 拒绝/软删/token/session）、迁移自检。

---

## 3. 可复用方案与取舍

| 候选 | 采用 | 理由 |
| --- | --- | --- |
| 上游 Go `model/user.go` / `controller/user.go` / `dto/user_settings.go` | ✅ 作为行为基准 | 字段、校验顺序、错误语义逐项对照 |
| 本地 `src/groups.js`（`getRatioMaps`/`usableGroups`） | ✅ 复用 | 避免重写分组比例逻辑 |
| 本地 `src/auth/shared.js`（dbFirst/dbAll/dbRun/nowSec） | ✅ 复用 | 统一 D1 访问与会话语义 |
| 本地 `src/lib.js`（PBKDF2 hash/verify） | ✅ 复用 | 与现有登录密码格式一致 |
| 本地 `tests/auth_fake_db.mjs`（sql.js D1 fake） | ✅ 复用 | 真实 SQLite 语义，无需新依赖 |
| `zxcvbn` 等密码强度库 | ❌ 不采用 | 上游只校验长度；引入依赖违反 package.json 冻结约束，且改变上游行为 |
| `email-validator` / `validator.js` | ❌ 不采用 | 上游只做简单格式判断；自带正则足够，避免新依赖 |
| GORM/软删除库 | ❌ 不适用 | Workers/D1 手写 SQL；本模块显式 `deleted_at` |
| 第三方 JWT/PAT 库 | ❌ 不采用 | 本地已有 session/PAT 模块 |

> 测试依赖：`external/tools/node_modules/sql.js` 原先缺失，按项目既有约定执行 `npm install sql.js --prefix external/tools --no-save` 安装（未改 package.json / package-lock.json）。

---

## 4. 测试结果

```
$ node --check src/users/fields.js
$ node --check src/users/self_account.js
$ node --check tests/test_gap030_user_fields.mjs
$ node tests/test_gap030_user_fields.mjs
...
GAP-030: 22 passed, 0 failed
```

- 无需 `:8787`：本任务是纯模块单测，不触网。
- 检查时共享 `wrangler dev` **不可用**（`curl :8787/config` = `000`，无 wrangler 进程），按约束未重启共享实例。
- `git status` 确认只新增 `src/users/` 与 `tests/test_gap030_user_fields.mjs`；其余 M/?? 是其他并行会话的文件。

---

## 5. 接线时要做的事（具体到文件/函数）

### 5.1 DDL — `scripts/migrate.py`
在 `group_name` 的 ALTER 之后，用与现有 `ensure_column` 相同的 `pragma table_info` 守卫逐列追加：

```sql
ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN remark TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN setting TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN inviter_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_login_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN deleted_at INTEGER;
ALTER TABLE users ADD COLUMN stripe_customer TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN discord_id TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN oidc_id TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN wechat_id TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN telegram_id TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN linux_do_id TEXT NOT NULL DEFAULT '';
```

再执行 `USER_FIELD_INDEXES` 的 `CREATE INDEX IF NOT EXISTS ...`（migrate.py 已对 channels 采用“ALTER 后再建索引”的顺序，照做）。`schema.sql` 的全新安装建表也建议后续同步这 13 列，但本次未改。

### 5.2 路由 — `src/index.js::handleUser()`
新增 import：`import * as userSelf from './users/self_account.js';`

在现有 `sub === 'self' && GET/PUT` 分支（约 695-709 行）替换/扩展：

- `GET self` → `userSelf.getSelf(env.DB, user.id)`；结果 `r.ok ? ok(r.data, r.message) : fail(r.message, r.status === 404 ? 404 : 200)`。
- `PUT self` → `userSelf.updateSelf(env.DB, user.id, body)`；成功时若 `r.data.has_password`，当前 session 已被 `bumpAuthVersion` 置为旧版本，**必须重新签发 session cookie**（参考 `src/auth/session.js::createSession` / `src/lib.js::signSession`）或要求重新登录；否则本次请求的 cookie 立即失效。
- `DELETE self` → `userSelf.deleteSelf(env.DB, user.id)`；成功后 `clearCookieHeader(SESSION_COOKIE)`。
- `GET aff` → `userSelf.getAffCode(env.DB, user.id)`。
- `GET self/groups` → `userSelf.getSelfGroups(env.DB, user.id)`（注意现有 `sub === 'groups'` 只处理 `/api/user/groups`，需单独匹配 `self/groups`）。
- `PUT setting` → `userSelf.updateUserSetting(env.DB, user.id, body)`。
- 登录成功/refresh 后调用 `userSelf.touchLastLogin(env.DB, user.id)`。

响应映射建议集中在 handler 内做一次：
```js
const send = (r) => (r.ok ? ok(r.data ?? {}, r.message ?? '')
  : fail(r.message, r.status === 403 || r.status === 404 || r.status === 409 ? r.status : 200));
```

### 5.3 读取路径
`src/db.js::getUserById` 目前是 `WHERE id = ? AND status = 1`，未过滤 `deleted_at`。软删除同时置 `status=2`，所以现有鉴权仍能挡住；但管理员接口 `getUserByIdAnyStatus` / `listUsersAdmin` 会看到软删用户。接线时决定是否改为 `deleted_at IS NULL`（管理员删除走 `deleteUserAdmin` 硬删，不受影响）。

`publicUser()` / `adminUserView()` / `ADMIN_USER_COLUMNS` 可逐步补 `display_name/remark/setting/inviter_id/last_login_at`；不在本模块强制范围。

### 5.4 字段来源
`auth` 中间件返回的 `user` 是 `SELECT * FROM users`，迁移后自动带上新列，`selfUserView` 可直接用；若某些代码路径只 select 少量列，需要补齐 `SELF_USER_COLUMNS`。

---

## 6. 遗留问题

1. **邮箱更换未接验证码**：`changeEmail()` 只做归一化+唯一性+落库。直接挂到 `PUT /api/user/self` 会造成账号接管。必须等 GAP-015 / 上游 `/api/oauth/email/bind/start|resend|bind` 验证码流程，接线时仅在验证通过后调用。
2. **auth_version 双源**：新增 `users.auth_version` 列（上游 parity）与本地 `auth_user_versions` 表并存。本模块只维护后者（现有 session 校验读它）。接线时需决定：要么每次 bump 同步两处，要么明确 `users.auth_version` 仅作展示。
3. **删除后会话**：`deleteSelf` 只 revoke D1 `auth_sessions`。若部署还有 KV/其他会话存储，接线时需一并清理；当前请求 cookie 需显式清除。
4. **OAuth 身份列尚未使用**：`discord_id/oidc_id/wechat_id/telegram_id/linux_do_id` 只补了列；绑定/登录流程属 GAP-027，未在本任务实现。
5. **`remark` 无自助写入口**：与上游一致（UpdateSelf 不处理 remark），需管理员接口或后续 GAP-033。
6. **管理员视图未扩展**：`ADMIN_USER_COLUMNS`、`adminUserView` 未包含新字段，属接线/管理台工作。
7. **基线 commit 缺失**：`185e1e5` 不在执行端 clone 中，已用更新的 `main`（`6627f0e`）核对；User 字段集未发现差异，但若需要严格基线，应重新拉取该 commit 复核。
