# 迭代 016+040 · 客户端握手兼容批 + `/api/setup` 安全版

- 日期：2026-11-25
- 执行端：`/work/newapi`（分支 `migration/exec-20261124`）
- 上游基准：QuantumNous/new-api `185e1e5`，以执行端工作区 `/tmp/upstream-new-api`
  为准（该目录是快照、无 `.git` 元数据；行号均按该快照的 `router/api-router.go` /
  `router/relay-router.go` 与 `controller/*.go` 读取）
- 范围：**只做 GAP-016 + GAP-040 的 `/api/setup` 安全版**；未触碰订阅/充值
  （GAP-013a，另一会话 #7 并行）、未 commit。

## 1. 磁盘断点检查（先检查再续做）

开始前按要求检查了磁盘上同任务可能留下的产物：

| 检查项 | 结果 |
| --- | --- |
| `tests/test_route_matrix.mjs` | 不存在 |
| `reports/iteration-016-040-handshake-setup.md` | 不存在 |
| `GET/POST /api/setup`、`GET /api/uptime/status`、`GET /api/status/test`、`GET /api/models` | `src/index.js` 中均无路由，实测 404 |
| `POST /api/oauth/state` | 旧 `handleOAuth` 只判断 `path`、不判断 method，所以 POST 也会返回**旧的裸 state 字符串**（未解析上游 `{provider,intent,aff}` 请求体），不算完成 |
| `src/index.js` | 已带有其它会话/迭代的未提交改动，不能整文件重写 |

结论：没有可继承的半成品；本轮以磁盘现状为基线实现，并只对 `src/index.js`
做两处精准插入（import + 分派），写前重新读取目标区域，未覆盖 #7 的订阅/充值路由。

## 2. 上游对照表（GAP-016）

上游 `router/api-router.go` 注册与本地实现：

| 路径 | 上游方法 / 中间件 / handler | 本地改前 | 本地改后 | 备注 |
| --- | --- | --- | --- | --- |
| `/api/setup` | `GET` `controller.GetSetup` | 404 | 200 `{status,root_init,database_type}` | `database_type='sqlite'`（D1） |
| `/api/setup` | `POST` `anonymousRequestBodyLimit` + `PostSetup` | 404 | 200；已存在操作员时 `success:false` 拒绝 | GAP-040 安装劫持防护 |
| `/api/uptime/status` | `GET` `GetUptimeKumaStatus` | 404 | 200 `data: []` 或分组监控数组 | 读 option `console_setting.uptime_kuma_groups` |
| `/api/status/test` | `GET` `AdminAuth` + `TestStatus` | 404 | 管理员 200；匿名 401；普通用户 403；DB 故障 503 | 返回 `http_stats.active_connections` |
| `/api/models` | `GET` `UserAuth` + `DashboardListModels` | 404 | 登录用户 200 map；匿名 401 | map 形状 channel type → models |
| `/api/oauth/state` | `POST` `CriticalRateLimit`+`DisableCache`+`TryUserAuth`+体限 + `GenerateOAuthCode` | POST 也命中旧 GET 分支，返回裸 state | POST 解析 JSON，返回 `{flow_token,expires_at}`；GET 保留旧契约 | 有意兼容差异，见 §7 |
| `/api/user/register` | `POST` … `Register` | POST 200；GET/PUT/DELETE 401（先撞会话门） | POST 不变；其它方法 404 | 与 Gin NoRoute 一致 |
| `/api/user/reset` | `POST` … `ResetPassword` | POST 200/401；GET/PUT/DELETE 401 | POST 不变；其它方法 404 | 同上 |
| `/v1/messages/count_tokens` | 上游注释掉（未实现） | 有效 key 下 404 | 不变 | 队列允许忽略 |
| `/v1/files`、`/v1/fine-tunes` 等 | `RelayNotImplemented`（501） | 有效 key 下 404 | 不变 | 队列允许 404/501 |
| 任意已注册路径的 `OPTIONS` | api 组无 CORS 中间件 → NoRoute 404 | 全局 204 | 全局 204 | 本地 withSecurity 的统一预检，见 §7 |

`tests/test_route_matrix.mjs` 逐项断言 GET/POST/OPTIONS（以及部分 PUT/DELETE），
把“允许的方法”与“错方法 404”分开验证，共 23 项全绿。

## 3. 实现要点

### 3.1 GAP-040：`/api/setup` 安全版

- **状态判定**：Workers 无启动钩子，因此每次请求实时推导，而不是照搬上游进程内
  `constant.Setup`：
  - `root_init` = 是否存在 **role ≥ 10** 的用户；
  - `status` = `root_init` 或 `options.SetupInitializedAt` 存在。
- **关键本地映射**：上游 `model.RootUserExists()` 查 `role = 100`，但本版本生产库
  的顶层操作员是 `role = 10` 的 admin（实测共享 D1：admin role=10、无 role=100）。
  若照抄 role=100，会把“已上线的库”误判为未初始化，匿名 `/api/setup` 就能再建一个
  role=100 超级用户——正是 GAP-040 要堵的安装劫持。因此本实现将 **role ≥ 10 视为
  “root 等价”**；新建的 root 仍写 `role = 100`，保持上游数据语义。
- **并发防护**：root 插入用单条
  `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM users WHERE role >= 10)`，
  两个并发安装请求只有一个能写入；失败方收到 `success:false`。
- **请求校验**（对齐 `controller/setup.go`）：用户名 ≤ 12、
  `password === confirmPassword`、密码 8–128（unicode code point）、沿用
  `common.ValidateNewAccountPassword` 的边界；成功后 quota=100000000。
- **持久化**：不新增表（本任务不允许改 `schema.sql`），用 `options` 行保存
  `SetupVersion`、`SetupInitializedAt`、`SelfUseModeEnabled`、`DemoSiteEnabled`，
  与上游 `model.Setup` / `operation_setting` 语义对应。
- **体限**：`/api/setup` 早已在 `src/security/body_limit.js` 的匿名路由白名单里，
  因此 POST 自动走 512KB 匿名体上限；无需再改安全层。

### 3.2 GAP-016 其余握手路由

- **`POST /api/oauth/state`**：按上游解析 `{provider,intent,aff,scope,context}`，
  校验 provider 已配置（本地仅 GitHub）、intent ∈ login/bind/verify、aff ≤ 32、
  非 login 不允许 aff、非 verify 不允许 scope/context；成功返回
  `{flow_token,expires_at}`，`flow_token` 仍是本地 HMAC 签名的 OAuth state，
  因此现有 `/api/oauth/github` 回调可直接消费。bind/verify 因本地尚未做账号绑定
  （GAP-027），匿名 401、已登录则明确拒绝。
- **`GET /api/uptime/status`**：忠实移植 `controller/uptime_kuma.go` 的数据组装
  （status-page + heartbeat 两路并发、10s 超时、失败退化为空 monitors），
  配置读取上游同名 option `console_setting.uptime_kuma_groups`。
- **`GET /api/status/test`**：管理员才可访问；`SELECT 1` 探活，失败按上游返回
  **HTTP 503**；成功 `{success,message:'Server is running',http_stats}`。
- **`GET /api/models`**：登录用户可访问；返回 channel type → 模型名并集的 map。
- **register/reset 方法门**：在共享 `/api/user/*` 路由之前拦截非 POST 请求并返回
  404（Gin 未注册方法走 NoRoute），避免旧实现先返回 401。

## 4. 开源复用取舍

| 需求 | 方案 | 结论 |
| --- | --- | --- |
| OAuth state | 复用本地 `lib.js::signOAuthState`（HMAC、purpose 绑定、10 分钟） | **采用**；不引入 `jose`/`oauth4webapi`，已有实现覆盖 CSRF state |
| 会话/管理员判定 | 复用 `auth/session.js::resolveSession` + `auth/authz.js::isAdminUser` | **采用**；与 GAP-021b/024 同源，避免另造认证 |
| 用户/密码 | 复用 `db.getUserById`、`lib.hashPassword` | **采用**；不引入 bcrypt/argon2 依赖（Workers 原生 PBKDF2） |
| Setup 持久化 | 复用 `options` 表 | **采用**；不新增 `setup` 表，避免本批改 schema / 迁移 |
| Uptime Kuma | 原生 `fetch` + `AbortController` | **采用**；不引入 Uptime Kuma SDK / `errgroup` 等价库 |
| CORS | 沿用 withSecurity 全局预检 | **采用**；不为这几条路由单独加 `hono/cors` 或 gin-contrib/cors 等价物 |
| 上游账号绑定/Telegram 分支 | 未实现 | **不采用/不移植**：本地 OAuth 仅 GitHub（GAP-027 另行处理），避免死代码 |

## 5. 改动文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/handshake_routes.js` | 新增 | GAP-016+040 全部 handler 与分派；对非本模块路径返回 `null` |
| `src/index.js` | 修改（2 处） | ① import；② `/api/status` 之后插入一次 `handleHandshakeRequest` 分派。未改其它路由段 |
| `tests/test_route_matrix.mjs` | 新增 | 23 项 live 方法矩阵；只临时创建/删除一个 API token |
| `reports/backtest-local.json` / `.md` | 回测产物 | 由 `tests/backtest.py` 自动重写，非手工编辑 |
| 本报告 | 新增 | — |

未修改：`tests/backtest.py`、`src/billing/*`、`src/responses.js`、
`src/protocol_convert.js`、`src/auth/session.js`、`src/security/*`、`src/tasks/*`、
`package.json`、`schema.sql`、订阅/充值路由。未 commit。

## 6. 测试与回测

### 6.1 方法矩阵（新增）

```bash
node tests/test_route_matrix.mjs
# == GAP-016/040 route matrix @ http://127.0.0.1:8787
# == 23 passed, 0 failed
```

覆盖：`/api/setup`、`/api/uptime/status`、`/api/status/test`、`/api/models`、
`/api/oauth/state`、`/api/user/register`、`/api/user/reset` 的 GET/POST/OPTIONS
（错方法另测 PUT/DELETE），以及 `/v1/files` 等 RelayNotImplemented 路径的
401（无 key）与 404/501（有效 key）。

### 6.2 首次安装路径（隔离实例，已销毁）

共享 8787 的 D1 已有 admin，无法验证“空库首次安装”。另起隔离
`wrangler dev --port 8799 --local --persist-to /tmp/gap016-fresh`，导入
`schema.sql` 后验证：

| 步骤 | 结果 |
| --- | --- |
| GET `/api/setup`（空库） | `status:false, root_init:false, database_type:'sqlite'` |
| POST 两次密码不一致 | `success:false` |
| POST 密码过短 | `success:false` |
| POST 合法 | `success:true`，创建 `role=100, quota=100000000`，写入 4 个 option |
| GET 再次 | `status:true, root_init:true` |
| POST 再次 | `success:false`（拒绝） |
| 新 root 登录 / `/api/status/test` | 登录成功；管理员 200 |

隔离实例已 kill，`/tmp/gap016-fresh` 已删除；共享 8787 保持运行。

### 6.3 完整回测（无新增回归）

```bash
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
# ==> 974/981 passed
```

7 条 FAIL 与任务给定基线完全一致，均为已知项：

1. `oracle verifies session signature`（旧 cookie 格式 oracle）
2. `self uid == oracle uid`（同上）
3. `oauth callback: oracle verifies session`（同上）
4. `pxr: previous_response_id reaches a same-wire Responses channel`
5. `pxr: chained request is billed once (consume log written)`
6. `pxr: the same cross-wire call without the reference reaches the channel`
7. `gemini-stream: fragmented functionCall args reach chat as one call`

**未新增 FAIL。**

### 6.4 相关既有测试

| 测试 | 结果 |
| --- | --- |
| `node tests/test_security.mjs` | 297/297 |
| `node tests/test_gap013a_wiring.mjs`（确认 #7 订阅路由未被覆盖） | 7/7 |
| `node tests/test_gap024_authz_live.mjs` | 36/36 |
| `node tests/test_passkey_http.mjs` | 15/18；3 条 D1 stub `D1 binding "DB" is not configured`，与本次改动无关（未触碰 passkey），且全量回测覆盖的 live passkey 路径无新增失败 |

## 7. 与上游的有意差异 / 已知限制

1. **`GET /api/oauth/state` 保留**：上游 185e1e5 只注册 POST（GET 会 NoRoute）。
   本地 dashboard 与 `tests/backtest.py` 仍使用旧 GET（`?aff=&redirect_uri=`，
   返回裸字符串）；删除会新增回测 FAIL，因此保留为兼容分支，POST 才实现上游
   `{flow_token,expires_at}` 契约。矩阵测试用 `LEGACY` 标注。
2. **OPTIONS 全局 204**：上游 api 组未挂 CORS，OPTIONS 会落到 NoRoute；
   本地 `withSecurity` 对 `/api/*`、`/v1/*`、`/v1beta/*` 统一预检 204，是既有
   安全设计，本批不改变。
3. **`database_type: 'sqlite'`**：D1 的底层语义是 SQLite；未伪造 mysql/postgres。
4. **`/api/models` 数据来源**：上游是 adapter 静态模型表；本地无 adapter 目录，
   改为按已配置渠道的 `models` 字段按 type 聚合。形状一致，内容随部署渠道变化。
5. **setup 状态存储**：上游独立 `setup` 表；本地用 `options` 两行（不改 schema）。
6. **root 等价映射**：本地 `role ≥ 10` 视为已初始化（生产库顶层操作员是 role 10），
   新建 root 仍写 role 100；这是防安装劫持必要的本地化，不是遗漏。
7. **OAuth bind/verify**：本地无账号绑定（GAP-027），POST state 对匿名 bind 返回
   401、已登录返回明确拒绝；未伪造未实现流程。
8. **`/api/uptime/status` 配置写入**：只读上游同名 option；`console_setting` 的
   管理写入端属于 GAP-038，本批未开。
9. **`/v1/files` 等**：保持 404（上游 501），队列明确允许 404/501。

## 8. 并发与验证环境说明

- 修改前重读 `src/index.js`；只插入 import 与分派两个 hunk，未覆盖 #7 的
  `ensureBillingSchema` / `handleBilling` / 订阅路由。
- 全程使用共享 `wrangler dev :8787`；仅首次安装验证临时起过 8799 隔离实例，
  验证后已杀掉并清理持久化目录；当前只保留 8787。
- 未 commit。
