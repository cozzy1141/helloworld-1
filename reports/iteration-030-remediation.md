# Iteration 030 remediation · 自助账号补充（GAP-030）

## 1. 结论

GAP-030 从 **PARTIAL 收敛为 DONE**。先前报告
`reports/iteration-030-user-fields.md` 的服务层与字段迁移已存在，但三条
`selfRoute` 未接到 Worker，且 `changeEmail()` 没有可验证的邮箱前置门禁；本轮按
当前分支实测补齐接线、门禁与单测接入，并在隔离全新 D1 上完成
**1004/1004** 全量回测。

## 2. 上游/当前代码实测（非记忆）

在 `/work/upstream-new-api` 检出 **185e1e5** 后逐条核对：

| 上游位置 | 事实 | 本地现状 |
| --- | --- | --- |
| `router/api-router.go:99` | `selfRoute.GET("/self/groups", controller.GetUserGroups)` | 服务层已有 `getSelfGroups()`，本轮接线 |
| `router/api-router.go:91` | `userRoute.GET("/groups", controller.GetUserGroups)` | 原 `/api/user/groups` 分发保留，未覆盖 |
| `router/api-router.go:121` | `selfRoute.GET("/aff", controller.GetAffCode)` | 服务层已有 `getAffCode()`，本轮接线 |
| `router/api-router.go:135` | `selfRoute.PUT("/setting", controller.UpdateUserSetting)` | 服务层已有 `updateUserSetting()`，本轮接线 |
| `router/api-router.go:100/102/103` | `/self` GET、PUT、DELETE | GET/PUT/DELETE 原已接线，DELETE 仍走软删除 |
| `controller/user.go:445` `GetAffCode` | 空 `AffCode` 生成 4 位随机码并落库，返回字符串包络 | `src/users/self_account.js` 同语义 |
| `controller/user.go:782/967/1338` | `UpdateSelf` / `DeleteSelf` / `UpdateUserSetting` | 服务层已有，含字段白名单与软删除 |
| `controller/email_binding.go:21/59/83` | 新邮箱码 + 已绑定旧邮箱码的两段式绑定 | 复用 GAP-027 `/api/oauth/email/bind/start|resend|finish` |

同时复核根 `schema.sql` 与 `scripts/migrate.py`：13 个用户字段
（`display_name, remark, setting, inviter_id, last_login_at, auth_version,
deleted_at, stripe_customer, discord_id, oidc_id, wechat_id, telegram_id,
linux_do_id`）已落 DDL/迁移/索引，**本轮未改数据库结构**。

## 3. 本轮改动（隔离 worktree `gap030-remediation`，基于 `dd23116`）

1. `src/index.js`
   - 新增 `selfServiceResult()`：把 `src/users/self_account.js` 的
     `{ok,status,message,data}` 包络映射为 HTTP；403/404/409 保留状态码，
     校验类失败沿用项目惯例 `{success:false}` 200 包络。
   - 在 `handleUser()` 的 `/api/user/` 分发表中前置三条路由：
     `GET /api/user/aff`、`GET /api/user/self/groups`、`PUT /api/user/setting`；
     它们调用既有服务函数，不复制校验逻辑。
   - 新增 `changeEmailVerified()`：先做 `userCriticalGate('security-verification')`，
     再要求并消费 purpose `email-bind-new` 的新邮箱验证码；若用户已有邮箱，还要求
     并消费 `email-bind-old` 的旧邮箱验证码，全部通过才调用
     `userSelf.changeEmail()`。挂接 `PUT /api/user/self/email`、
     `PUT /api/user/email`，并在 `PUT /api/user/self` 携带 `email` 时走同一门禁
     （上游 `UpdateSelf` 本不写 email，此别名只用于兼容仪表盘）。
2. `tests/test_gap030_user_fields.mjs`
   - 新增 8 项**进程内 Worker + 真实 D1 fake**路由验收（无需 8787）：静态接线断言、
     三条新路由的鉴权/持久化/校验，以及验证码门禁的拒绝、消费、重放与旧邮箱码要求。
   - HTTP 验收（设置 `BASE_URL` 时启用）补 4 项：三条新路由可达 + 无验证码改邮箱被拒。
   - 修正原有 HTTP 注册用例硬编码 `ADMIN06C40C` 的问题：种子随机生成 admin aff_code，
     改为从 `GET /api/user/aff` 实时读取，避免依赖旧快照数据。
3. `package.json`：`test:unit` 末尾追加 `node tests/test_gap030_user_fields.mjs`。

### 采用/不采用

- **采用**：直接复用 `src/users/self_account.js`、`src/auth/oauth_supplement.js`、
  `src/db.js` 的 verification-code 存储（`SHA-256` 哈希 + purpose 绑定）以及
  `tests/fake_d1_node_sqlite.mjs`。不新增第二套验证码表，不复制 settings 校验。
- **不采用**：不为三条 GET/PUT 重写服务层；不改 `/api/user/groups` 既有语义；
  不把邮箱变更做成无验证的 `UpdateSelf` 字段；不引入新的 npm 依赖。

## 4. 测试与回测

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 字段/服务层单测 | `node tests/test_gap030_user_fields.mjs` | **22 passed, 0 failed** |
| 进程内 Worker 路由单测（同一命令） | `node tests/test_gap030_user_fields.mjs` | **8 passed, 0 failed**（HTTP 段未设 `BASE_URL`，显式 skipped） |
| HTTP 验收（独立隔离 Worker） | `BASE_URL=http://127.0.0.1:8796 node tests/test_gap030_user_fields.mjs` | **22 + 8 + 16 passed, 0 failed** |
| 语法检查 | `node --check src/index.js`、`node --check tests/test_gap030_user_fields.mjs` | 通过 |
| 全量回测 | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8796 --no-reseed` | **1004/1004 passed，0 failed，0 skipped** |

回测隔离条件：

- 隔离 worktree `/work/gap030-wt`，分支 `gap030-remediation`，未触碰并行会话的
  `/work/newapi` 工作区；`node_modules` 仅为本地软链，未提交。
- 全新本地 D1：删除 `.wrangler` 后 `wrangler d1 execute newapi-db --local --file schema.sql`；
  按历史会话惯例，把 `scripts/migrate.py` 的 `TABLES / MIGRATIONS / INDEXES /
  DATA_MIGRATIONS` 导入后用**一次** `wrangler d1 execute --file /tmp/gap030-merged-migrate.sql`
  批量应用（46 条幂等语句；fresh schema 已含全部列，故无新增 ALTER，
  语义与逐条 `python3 scripts/migrate.py --local` 一致，避免上百次 wrangler 冷启动）；
  最后 `python3 scripts/seed.py --local --reset`。
- 独占端口 **8796**（inspector **8797**），未使用 8787；`.dev.vars`（gitignored）含
  `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、空 `JWT_SECRET`，
  以及本地 mock 上游所需 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空=不限端口）、
  `COOKIE_SECURE=false`。每轮结束 kill 本轮 wrangler 进程。
- 首轮在漏配 `SSRF_ALLOWED_PORTS` 时得到 **902/1004**（`base_url rejected: port ...
  is not allowed` / 私网拒绝），与 `reports/iteration-031-log-fields-completion.md` §4
  记录的已知配置问题一致；补齐配置并重建全新 D1 后复跑为 **1004/1004**，不是代码回归。

`npm run test:unit` 的完整串行链在本隔离环境会先停在既有的
`tests/test_gap023_pat_wiring.mjs`（硬编码需要 127.0.0.1:8787 的实时 Worker），
与 GAP-030 无关；本轮按要求单跑 GAP-030 对应套件并做到全绿，同时把该套件接入
`test:unit` 链尾。

## 5. 边界

- 邮箱变更门禁要求先调用 GAP-027 的 `/api/oauth/email/bind/start|resend` 获取验证码；
  无码、错码、过期码、旧邮箱缺码、重放均被拒绝且不写库。
- `selfServiceResult()` 只提升服务层显式 403/404/409；其余失败保持项目既有
  `{success:false}` 包络，避免改变前端错误处理。
- 三条路由均位于已鉴权的 `handleUser()` 内，匿名请求返回 401；
  `/api/user/self/groups` 与 `/api/user/groups` 使用同一个 `groups.usableGroups()` 投影。
- 未合并到 `main`，未改动并行会话文件；仅提交本轮 4 个文件并推送
  `migration/colab-20261126`。

GAP-030-DONE
