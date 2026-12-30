# Wave 10 · Colab 重做验收报告（030a / 030b / 028a）

- 分支：`migration/colab-20261126`（起点 `e631364`，不碰 main）
- 提交：`9004dad` 030a → `d80bc4b` 030b → 本次提交 028a + 本报告
- 环境：node v22.23.4 / wrangler 4.168.0 / Python 3.13.18
- 上游参照：`/tmp/upstream-new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855`
- 约束：`src/billing/*`、`tests/backtest.py`、`src/auth/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js` 全程未改；B-BILL 并行会话的未提交改动未被暂存/提交；未打印或提交任何 token、密钥、凭据。

---

## A. GAP-030a — 13 个上游用户列 + 幂等迁移（`9004dad`）

### 上游对比

来源 `model/user.go`（QuantumNous/new-api @185e1e5）：

| 上游字段 | 上游定义 | CF/D1 落地 | 说明 |
| --- | --- | --- | --- |
| `DisplayName` | `string`, `gorm:"index"`, `validate:"max=20"` | `TEXT NOT NULL DEFAULT ''` | 保留空串默认值，兼容旧行 |
| `Remark` | `varchar(255)`, `max=255` | `TEXT NOT NULL DEFAULT ''` | 应用层按 255 校验 |
| `Setting` | `text` | `TEXT NOT NULL DEFAULT '{}'` | JSON 字符串 |
| `InviterId` | `int`, `index` | `INTEGER NOT NULL DEFAULT 0` | 邀请关系 |
| `LastLoginAt` | `int64`, `default:0` | `INTEGER NOT NULL DEFAULT 0` | 登录成功时写入 |
| `AuthVersion` | `bigint not null default:1` | `INTEGER NOT NULL DEFAULT 1` | 会话失效版本号 |
| `DeletedAt` | `gorm.DeletedAt`, `index` | `INTEGER`（可空） | `NULL` = 未软删，unix 秒 = 删除时间 |
| `StripeCustomer` | `varchar(64)`, `index` | `TEXT NOT NULL DEFAULT ''` | |
| `DiscordId`/`OidcId`/`WeChatId`/`TelegramId`/`LinuxDOId` | `string`, `index` | `TEXT NOT NULL DEFAULT ''` | OAuth 稳定身份列 |

### 复用 / 不复用

- **复用**：`scripts/migrate.py` 既有的 `COLUMN_MIGRATIONS`（逐列 `PRAGMA table_info` 存在即跳过）与 `INDEX_STATEMENTS`（全部 `CREATE INDEX IF NOT EXISTS`）——新增项沿用同一套幂等框架，不引入新迁移机制。
- **不复用**：上游 Go GORM 的 `AutoMigrate` 与 gorm 标签无法用于 D1/SQLite；`schema.sql` 直接写 SQLite 类型与默认值，`deleted_at` 使用可空整数而非 GORM 的 `datetime`。
- 索引：为 `display_name`、`inviter_id`、`deleted_at`、五个 OAuth id、`stripe_customer`（以及已有 `email`）补 `CREATE INDEX IF NOT EXISTS`。

### 变更文件

- `schema.sql`（users 表 13 列）
- `scripts/migrate.py`（13 条列迁移 + 10 条索引语句）

### 验证

- `python3 scripts/migrate.py --local` 二次执行 `exit=0`，13 列全部输出 `exists, skip`，索引全部 `IF NOT EXISTS`；首次执行完成全部 ALTER。
- `wrangler d1 execute ... --command "SELECT name FROM pragma_table_info('users')"` 返回 31 列，含新增 13 列。
- 权限/角色/配额等既有列顺序未变；`schema.sql` 新建的库可直接跑全量回测。

---

## B. GAP-030b — 用户字段接线（`d80bc4b`）

### 上游对比

来源 `router/api-router.go` 的 `selfRoute` / `userRoute` 与 `controller/user.go`：

- `GET/PUT /api/user/self` → `controller.GetSelf` / `UpdateSelf`：返回 `display_name`、设置、邀请人与权限视图；`auth_version` 变化会让旧会话失效。
- `GET /api/user/search`、`GET /api/user/:id` → `SearchUsers` / `GetUser`：按带索引的身份列查询，软删用户不可见。
- `POST /api/user/auth/invalidate` → 上游以 `IncrementUserAuthVersion` 递增版本号并吊销会话。
- 登录 `controller.Login` 更新 `users.last_login_at`；注册时 `InviterId` 落库；`gorm.DeletedAt` 让软删用户对所有查询不可见。

### 复用 / 不复用

- **复用**：模块阶段已有的 `src/users/fields.js`（列定义、设置 JSON、校验、投影）与 `src/users/self_account.js`（get/update/delete/touchLastLogin/bumpAuthVersion）直接被 `src/index.js` 引用；`src/auth/session.js` 的 `auth_user_versions` 表继续作为会话判定的权威来源。
- **新增**：`src/users/field_endpoints.js` 负责字段查询白名单、profile 写合并、`auth_version` 双表同步、软删过滤；未改动任何 `src/auth/*` 文件。
- **不复用**：上游的 SQL 片段/GORM scope 不能直接移植；保留本工程既有的 `adminUserView`/`publicUser`/`fail`/`ok` 响应契约，未重写 013a/023/034/035 的派发段。
- `auth_version` 设计说明：首次失效写入版本 2（用户列初值 1），并把 `updated_at` 置为下一秒，确保 v1 cookie 的 `iat` 严格小于阈值；由于 v1 cookie 只有秒级时间戳，失效后**同一秒内**重新登录会被拒绝，测试等待 1.1s 后复验成功。

### 接线点（`src/index.js`）

- `resolveCurrentUser`：cookie 与 PAT 两条路径都过滤 `deleted_at`；v1 cookie 校验 `iat < auth_user_versions.updated_at`。
- `POST /api/user/login` 与 2FA 成功分支：`touchLastLogin`；软删账号按不存在处理。
- `POST /api/user/register`：按邀请码写 `inviter_id`。
- `GET /api/user/self`：走 `userSelf.getSelf` 并补齐 13 列契约；`PUT` 非密码分支更新 `display_name`/`remark`/`setting`/`sidebar_modules`/`language`，密码分支保留原语义；`DELETE` 走软删并清 cookie。
- `POST /api/user/auth/invalidate`：递增版本、同步 `users.auth_version`、吊销 v2 会话。
- 管理面：`GET /api/user/` 与 `search` 支持 `?field=inviter_id&value=...` 及 `?inviter_id=...` 简写（白名单 7 列），新增 `GET /api/user/query` 别名；列表/详情统一投影并过滤软删；新增 `GET /api/user/fields` 列清单。
- 既有 013a/023/034/035 派发分支未改动。

### 变更文件

- `src/index.js`（用户段接线）
- `src/users/fields.js`、`src/users/self_account.js`（模块阶段产物，本次入库）
- `src/users/field_endpoints.js`（新增）
- `tests/test_gap030_user_fields.mjs`（追加 HTTP 验收段）

### 验证

- `node tests/test_gap030_user_fields.mjs`（含 sql.js 假库）**22/22**。
- `BASE_URL=http://127.0.0.1:8793 node tests/test_gap030_user_fields.mjs` HTTP **12/12**：列清单、self 13 列、注册邀请人、登录写 `last_login_at`、字段更新与越权忽略、按 `inviter_id` 管理查询、详情/列表投影、软删后 self 401 + 管理列表/详情隐藏 + 无法登录、`auth_version` 失效旧 cookie。

---

## C. GAP-028a — UserCriticalRateLimit（`src/rate_limit.js` / `src/user_critical_limit.js`）

### 上游对比

`common/constants.go`：`CriticalRateLimitNum = 20`，`CriticalRateLimitDuration = 20 * 60`，namespace `rateLimit:v2`。
`middleware/rate-limit.go`：`CriticalRateLimit()` 按 IP 固定窗口；`UserCriticalRateLimit(scope)` 按 `UC:<scope>` + 用户 ID 固定窗口，计数包含成功与失败。
`router/api-router.go`：登录、注册、重置、`reset_password`、`verification` 使用 IP 关键限流；access-token 的 `POST "" / PATCH /:id / DELETE /:id` 额外挂 `UserCriticalRateLimit("access-token")`。

### 复用 / 不复用

- **复用**：本工程 `src/rate_limit.js` 里迭代 19 的固定窗口判定风格、`clientIpFromRequest()` 取 IP、`fail()`/`ok()` 响应格式；沿用 D1 而非引入 Redis 依赖。
- **不复用**：没有复制 Go 的 `rateLimitFactory`/Redis Lua 逻辑——CF Workers 环境无 Redis，改为 D1 表 `user_critical_limits` + 原子 `INSERT ... ON CONFLICT DO UPDATE` 计数/窗口翻转。
- **有意差异**：
  - 上游是单维（IP 或用户 ID），本实现取**双维**（IP + 账号标识/用户 ID）的联合键，避免 NAT 共 IP 或单账号换 IP 绕过。
  - 默认预算 `30 / 20min`（上游 20）**: 显式高于既有迭代 19 的 20 次失败闸门**，因此全量回测的登录/重置计数语义不变；可用 `USER_CRITICAL_RATE_LIMIT_ENABLED/MAX/WINDOW` 覆盖。
  - D1 写失败时 fail-open，并输出错误日志；每次拒绝写入 `user_critical_audit` 表，管理员可通过 `GET /api/user/critical-audit` 读取。
- **挂载点**：`login`、`login/2fa`、`register`、`user/reset`(POST)、`reset_password`(GET)、`verification`(GET) 使用 IP+提交账号；`access_tokens` 的 POST/PATCH/DELETE 使用 IP+已认证用户名（GET 不限流）。

### 变更文件

- `src/rate_limit.js`（纯函数：`userCriticalConfig`、`normalizeCriticalAccount`、`userCriticalKey`、`evaluateUserCritical`，常量 30/1200）
- `src/user_critical_limit.js`（新增：D1 存储、审计、惰性建表）
- `src/index.js`（挂载上述路径 + 审计读取路由）
- `tests/test_gap028a_critical_ratelimit.mjs`（新增，8 项）

### 验证

- `BASE_URL=http://127.0.0.1:8793 node tests/test_gap028a_critical_ratelimit.mjs` **8/8**：
  - 纯函数默认值/窗口翻转/env 覆盖/键归一化；
  - register 第 31 次 429 + `Retry-After`；
  - login 采用「19 错 + 1 对 + 10 错」证明第 31 次是**本限流器**而非 20 次失败闸门触发；
  - reset、verification、reset_password 第 31 次 429 且审计 scope 正确；
  - access-token 第 31 次写 429、GET 不受影响、审计含 access-token；
  - 审计接口匿名 401 / 普通用户 403 / 管理员 200，记录 IP、账号、retry_after。

---

## 全量回测（隔离实例）

- 快照：`git archive HEAD | tar` 到 `/tmp/w10-src`，仅软链 `node_modules` 并复制 `.dev.vars`（避免 B-BILL 并行未提交改动混入）。
- 持久化目录：`/tmp/wrf-w10-bt`（全新，`schema.sql` + `/tmp/newapi-seed.sql` 初始化）。
- 服务：`wrangler dev --port 8794 --ip 127.0.0.1 --persist-to /tmp/wrf-w10-bt`（非 8787，跑完已杀）。
- 命令：`python3 /tmp/backtest_patched.py --mode local --base http://127.0.0.1:8794 --no-reseed`
- 结果：**993/1003**，失败集合与基线逐条相同（9 条 pxr + 1 条 gemini-stream），均位于未改动的 `src/responses.js` / `src/protocol_convert.js` 路径。
- `tests/backtest.py` 仓库内文件未修改；`/tmp/backtest_patched.py` 仅在临时副本补上基线自身 `hdd` 未绑定缺陷，不改变被测逻辑。
- 首次试跑因隔离快照未带 `.dev.vars` 得到 971/1003（OAuth/邮件配置相关 21 项 + 1 项负载噪声）；补回配置并全新 seed 后复跑达到 993/1003。
- 其余单元/HTTP 测试：`test_gap030_user_fields.mjs` 22+12、`test_gap028a_critical_ratelimit.mjs` 8，全部通过；`python3 scripts/migrate.py --local` 幂等通过。

## 清理

- 8793 / 8794 两个隔离 wrangler dev 实例均已停止；未使用 8787。
- 未向 main 推送，未强推；每次推送前确认远端提交为本地祖先（B-BILL 并行提交的未暂存文件未纳入暂存区）。
