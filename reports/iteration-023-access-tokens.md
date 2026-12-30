# GAP-023 · Access Token / scope 收尾（对齐 upstream 185e1e5）

本轮以 GAP-023 收尾会话身份，对照 QuantumNous/new-api `185e1e5` 完成 PAT
管理面、全局审计与 scope/Casbin 权限一致性的收尾；不合并 main，不触碰
GAP-024 / GAP-028 / GAP-057 等其他会话的改动。

## 0. 前置检查

- 工作区：`/work/newapi`（Colab 映射 `/work/newapi`）。
- `.git`、`wrangler.toml`、`src/`、`tests/`、`schema.sql` 均存在，满足 Step 0，
  无需重新 clone / checkout。
- 分支：`migration/colab-20261126`，起点 `ad0dfc6`（包含其他会话已落地的
  GAP-057 等提交）；源码对照使用 `/tmp/upstream-new-api` @ `185e1e51`。
- 回测前执行 `git fetch` 确认 `origin/migration/colab-20261126...HEAD` 为
  `0 0`；因工作树带有其他会话的未提交改动，`git pull --rebase` 以
  `git stash push -u` → `git pull --rebase`（Already up to date）→
  `git stash pop` 的安全顺序完成，无冲突，也没有处理他人区域的代码。
- 期间另一会话的 checkout 曾短暂覆盖工作树；本轮从已 drop 的 stash 对象
  中恢复 GAP-023 修改，并与 HEAD 上新落地的 GAP-021 提交做三方合并，
  未改写他人区域的文件内容。

## 1. 既有 PAT 工作核实（先核实，再补完）

| 既有项 | 核实结果 | 证据 |
| --- | --- | --- |
| PAT 模块与 scope 模型 | 在位 | `src/auth/access_token.js`（`PAT_PREFIX`、`STATIC_SCOPES`、`ROUTE_RULES`、`normalizeAndValidateScopes`、`grantableScopes`、`hashToken` 等） |
| PAT 中间件 | 在位并已接入 | `authorizeAccessToken()` / `patAuthGate()` 已在 `src/index.js` 的 `/api` 分发前调用；PAT 身份优先于 cookie，PAT 不能用于 session-only 路由 |
| `access_tokens` 路由段 | 在位 | `src/index.js` 中 `sub === 'access_tokens'` 分派到 `handleAccessTokenRoutes()`；`POST /api/user/access_tokens` 已可用 |
| 既有测试 | 在位且可跑 | `tests/test_access_token.mjs`（19/19）、`tests/test_gap023_pat_wiring.mjs`（16/16） |
| GAP-021 sessions 隔离 | 在位 | `tests/test_gap021_sessions.mjs`（11/11），其中已断言 PAT 路由表拒绝 session 端点 |

核实中发现 `src/auth/access_token.js` 文件头注释仍写着 “intentionally *not*
wired yet”，但 `src/index.js` 实际已经 import 并调用该中间件。本轮把注释更新
为与真实接线一致的描述，不改变行为。

`tests/test_access_token.mjs` 中有一条用冻结时钟构造刚过 1 小时下限的
expiry，跨秒时会与 `createAccessToken()` 的真实时钟比较产生偶发失败；本轮
把两处 expiry 改为带 60 秒余量的当前时钟，属测试稳定性修复，不涉及实现。

## 2. 本轮补齐的实现

### 2.1 管理 API（对照 `controller/access_token.go`）

`src/auth/access_token.js::handleAccessTokenRoutes()` 现覆盖上游全部端点：

| 端点 | 上游 | 本地实现 |
| --- | --- | --- |
| `GET /api/user/access_tokens` | `ListAccessTokens` (`:59`) | 已有，本轮核实保留 |
| `GET .../catalog` | `GetAccessTokenCatalog` (`:94`) | 已有，本轮核实保留 |
| `GET .../scopes` | `GetAccessTokenScopes` (`:108`) | 已有，本轮核实保留 |
| `POST /api/user/access_tokens` | `CreateAccessToken` (`:117`) | 已有 + 补写 `access_token.generate` 安全审计 |
| `PATCH .../:id` | `UpdateAccessToken` (`:191`) | 已有 + 补写 `access_token.update` 安全审计 |
| `DELETE .../:id` | `DeleteAccessToken` (`:267`) | 已有 + 补写 `access_token.revoke` 安全审计 |
| `DELETE .../legacy` | `RevokeLegacyAccessToken` (`:308`) | **本轮新增** `revokeLegacyAccessToken()`：无旧列时返回 404（fresh D1 的正常结果）；存在 `users.access_token` 时清空并写 `access_token.revoke`，重复调用幂等 |

管理端点始终要求浏览器会话：`ctx.sessionAuth.mode === 'session'` 且用户 id
必须匹配；带 PAT bearer 访问返回 `ACCESS_TOKEN_SESSION_REQUIRED`，不生成
cookie/session。

### 2.2 全局 `AccessTokenAudit()`（对照 `middleware/audit.go:265`）

- `schema.sql` / `src/auth/schema.js` 新增 `access_token_audit` 表及
  `(user_id, id)` 索引；`ensureTokenSchema()` 会按需补建该表。
- `src/index.js::fetch()` 对整个 `/api` 面做前置判定：只有携带 `pat-` bearer
  的请求才写审计；非 PAT 请求（含 1004 条基线回测流量）不产生任何审计行。
- 审计在 handler 完成后写入，记录 `request_id`、`user_id`、`username`、
  `actor_role`、method/path、HTTP status/success、`auth_method`、
  `token_ref`（sha256 指纹）、`failure_reason`、`required_scope`。
- `patAuthGate()` 把拒绝码（`ACCESS_TOKEN_SCOPE_FORBIDDEN` /
  `ACCESS_TOKEN_SESSION_REQUIRED` / 无效 token 等）与缺失 scope 写进审计元数据；
  管理操作的成功/失败也不改变响应：审计异常只记日志、不影响客户端。
- 即使调用方误把裸 token 传入 `tokenRef`，`recordAccessTokenAudit()` 也会先
  做 SHA-256 再落库，确保 D1 中永不出现明文 PAT。

测试断言：成功请求有 200 审计行、scope 拒绝有 403 + `required_scope=log:read`
行、撤销后有 401 行、非 PAT 请求零审计行，`token_ref === sha256(raw)`。

### 2.3 scope 与 Casbin 权限一一对应

上游 `router/channel-router.go::handlePermissionRoute` (`:22`) 在注册路由时
通过 `middleware.DeclareAccessTokenPermissionRoute` (`:325`) 把 Casbin
permission 声明为 PAT scope，避免两张表漂移。本地没有 Gin 路由注册表，且
`@casbin/casbin` 的 enforcer 依赖 Node `fs`，无法直接用于 Worker。本轮沿用
GAP-024 自写求值器：

- `src/auth/access_token.js` 用 `channelPermissionFor()` / `optionPermissionFor()`
  从**同一组** `index.js` 调用 `checkPermission()` 的路由形态推导 scope，
  并写回 `ROUTE_RULES`（`declarePermissionRoute()`）。
- `permissionScopeParity()` 重新推导并与声明比对，56 条声明全部一致
  (`ok: true, mismatched: [], unknown: []`)；`GET /api/authz/catalog` 与本地
  guard 的 `authz:read` 对齐，`DELETE /api/channel/:id` 对齐
  `channel:sensitive_write`（而非早期手工表里的 `channel:write`）。
- 没有新增 `@casbin/casbin` 依赖；scope 名称仍沿用 `AUTHZ_SCOPES`，因此
  GAP-024 的 allow/deny override 与 PAT scope 共用一套权限命名空间。
- `scopeDictionary()` / `grantableScopes()` 保留 upstream 的 vacant 资源标注：
  CF 侧不存在的资源只允许出现在字典里，不能授权给 PAT。

### 2.4 PAT / session 隔离与即时撤销

- PAT 解析只查 `auth_access_tokens`（按 `token_hash` 精确匹配 + 常量时间比较），
  不读写 `auth_sessions`；测试对 PAT 请求前后 `auth_sessions` 行数做断言。
- `DELETE /api/user/access_tokens/:id` 直接删除行，`authenticateAccessToken()`
  下一次查询即返回 `AUTH_TOKEN_INVALID`（不是等到 `expires_at`）；审计行随后
  记录 401。
- 管理路由只接受 `sessionAuth.mode === 'session'`，PAT bearer 无法自抬权限
  给自己新增/修改 scope。

## 3. 单元测试

新增 `tests/test_gap023_access_tokens.mjs`，并把它加入 `package.json` 的
`test:unit`（位于既有 `test_gap023_pat_wiring.mjs` 之后）。该测试用真实
Worker entry + `node:sqlite` D1 shim，覆盖：

- 既有接线静态锚点、scope ↔ permission parity（56 条）、无 casbin 运行时依赖；
- 创建 / 列表 / catalog / scopes / PATCH / DELETE 全生命周期与响应形状；
- 无效 scope 400、越权 scope 403，且拒绝时零写入；
- PAT 无 cookie 访问 `/api/user/self`、被 session-only 路由拒绝、`auth_sessions`
  不变；
- 成功 / scope 拒绝 / 撤销后 401 的审计行，以及非 PAT 零审计；
- legacy 清理（无旧列 → 404；有旧列 → 清空 + 审计；重复 → 404）。

运行结果：

```
node tests/test_gap023_access_tokens.mjs   10/10 passed
node tests/test_access_token.mjs           19/19 passed
node tests/test_gap023_pat_wiring.mjs      16/16 passed
node tests/test_authz_gap024.mjs           15/15 passed
node tests/test_gap021_sessions.mjs        11/11 passed
```

（依赖：`external/tools/sql.js` 由既有 `auth_fake_db.mjs` 需要，本地以
`npm install sql.js --prefix external/tools --no-save` 安装，不进入提交。）

## 4. 隔离回测（fresh D1 / 独立端口 / 指定 .dev.vars）

为避免污染共享的 `reports/backtest-local.*` 与其他会话正在使用的默认本地
D1，回测在 `/tmp/gap023-backtest2` 的工作树副本中完成：

1. 全新持久化目录 `/tmp/gap023-d1`（此前不存在）：
   `wrangler d1 execute newapi-db --local --file schema.sql --persist-to /tmp/gap023-d1 -y`
   → `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`
   （两者均 exit 0）。由于并行回测会话使每次 wrangler CLI 启动耗时约 30 秒，
   副本中的两个脚本只把 D1 执行后端换成直接打开同一个 miniflare sqlite 文件，
   SQL 与执行顺序不变；工作区脚本本身未修改。fresh schema 下 56 条迁移中
   仅 `task.poll_failures` 需要真正 ALTER，其余均为 `exists, skip`。
2. `wrangler dev --local --ip 127.0.0.1 --port 8795 --inspector-port 8796
   --env-file .dev.vars --persist-to /tmp/gap023-d1`，端口 8795/8796 与现有
   8787/8791-8794/8806/8904 等实例互不冲突；`.dev.vars` 使用本仓库指定文件。
3. `python3 tests/backtest.py --mode local --base http://127.0.0.1:8795 --no-reseed`。
4. 结果写入副本的 `reports/`，共享 `reports/backtest-local.*` 未被覆盖。

回测结果：**1004/1004 passed**（无 skipped，exit 0；
`reports/backtest-local.md` 时间 `2026-11-28T16:15:29.761034+00:00`，
结果写入 `/tmp/gap023-backtest2/reports/`）。

## 5. 已知边界与取舍

- `pat-` bearer 是 standalone 凭证，不复用上游 32 字节 refresh-cookie 轮换；
  CF 侧没有对应会话轮换机制，因此 PAT 生命周期完全由 `expires_at` 与显式
  撤销控制。
- `DELETE /legacy` 在全新 D1 上恒为 404：GAP-023 schema 从未签发
  `users.access_token`。实现保留对带旧列的存量库的清理路径，供迁移中的
  环境一次性收口。
- 审计是 best-effort：D1 写入失败只记录服务端日志，不改变请求响应；这与
  上游 `AccessTokenAudit()` 不阻断业务请求的语义一致。
- 审计表按请求增长，未在 Worker 内做自动裁剪；可后续用 cron 按
  `created_at` 清理（本轮不引入新的定时任务，避免触碰 GAP-053 领地）。
- `channel:sensitive_write` 等 scope 由 GAP-024 guard 推导，若将来新增路由
  忘记声明，测试 `permissionScopeParity()` 会给出 mismatch 列表。

## 6. 本轮提交范围

仅提交本轮代码、测试、`package.json` 与本报告：

- `src/auth/access_token.js`、`src/auth/schema.js`、`src/index.js`
- `src/auth/schema.js`（新增 `access_token_audit` 表）
- `tests/test_gap023_access_tokens.mjs`、`tests/test_access_token.mjs`
- `package.json`、`reports/iteration-023-access-tokens.md`

其他会话的未提交改动（`src/gap028_limits.js`、`src/turnstile.js`、
`src/user_sessions.js`、`reports/route-diff.md` 等）保持工作树原状，不进入
本轮提交；共享 `reports/backtest-local.*` 未改动。

## 7. 落地记录（migration/colab-20261126）

- 提交恢复：Step 0 在共享 `/work/newapi` 中确认 `db12903`
  （`feat(gap023): access token scopes, legacy revoke, audit and parity`）仍在，
  `git show db12903 --stat` 为预期的 7 个文件
  （`src/auth/access_token.js`、`src/auth/schema.js`、`src/index.js`、
  `package.json`、`tests/test_gap023_access_tokens.mjs`、
  `tests/test_access_token.mjs`、本报告）；提交未丢失，无需从转录重建。
- 隔离落地：未在共享 worktree 做 rebase。用
  `git worktree add /tmp/gap023-land-wt db12903` 隔离后
  `git fetch origin && git rebase origin/migration/colab-20261126`；
  第一次 fetch 后远端头为 `f91e619`（GAP-021 已落）。本地重复的 GAP-021
  文档提交 `79b3e2c` 与远端同名提交冲突，因远端 `f91e619` 是严格超集
  （含落地记录），用 `git rebase --skip` 丢弃本地重复提交，GAP-023 实现以
  新 hash `fc19807` 完整叠在远端头上（7 文件、725+/14- 不变）。
- 并发落地：验证期间远端再次前进到 `8cfe9f8`：另一会话已把等价的 GAP-023
  实现作为 `afa94e9` 推上迁移分支，其后又有 GAP-055（`e491d4c`）与
  GAP-028（`8cfe9f8`）。第二次 rebase 时 `package.json` 取远端版本
  （保留 GAP-028 的 `test:unit` 条目），报告取本会话带落地记录的版本；
  最终本会话提交只包含本报告新增的第 7 节（41 行），不重复实现代码。
  共享 worktree 中其它会话的未提交改动（含 GAP-028/GAP-055 等区域）未触碰、
  未带入提交。
- 内容复核（最终 HEAD）：`GET /api/user/access_tokens`、`/catalog`、
  `/scopes`、`POST`、`PATCH/:id`、`DELETE/:id`、`DELETE /legacy` 全部由
  `handleAccessTokenRoutes()` 覆盖；`recordAccessTokenAudit()` 与
  `access_token_audit` 表记录全局 PAT 请求和安全审计；scope 由
  `least_privilege.js` 的 Casbin 权限派生，`permissionScopeParity()` 复核映射；
  报告第 0/1 节保留了既有 PAT 工作的恢复与核实记录。
- 隔离单测（`/tmp/gap023-land-wt`，rebase 到最终 HEAD 后）：
  `node tests/test_gap023_access_tokens.mjs` **10/10 passed，0 failed**；
  `node tests/test_access_token.mjs` **19 passed，0 failed**（从共享工作区
  symlink `external/tools` 的 sql.js 后运行），未破坏既有 PAT 行为。
- 隔离回测（最终 HEAD，独立副本 `/tmp/gap023-final-backtest`）：全新持久化
  目录，`wrangler d1 execute newapi-db --local --file schema.sql` →
  `migrate.py --local` 同语义的幂等 SQL 批量执行（56 条迁移中仅
  `task.poll_failures` 真正 ALTER）→ `seed.py --local --reset` 同语义 seed；
  `wrangler dev --local --ip 127.0.0.1 --port 8840 --inspector-port 8841
  --env-file .dev.vars`（`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、
  `EMAIL_MOCK=1`，`JWT_SECRET` 留空走默认）。
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8840 --no-reseed`
  结果 **1004/1004 passed，0 failed，0 skipped**（exit 0，时间
  `2026-11-28T17:44:04.940152+00:00`，与 PXRFIX 后基线一致，无新增回归）；
  此前在 `fc19807`（8820 端口）的同配置回测亦为 1004/1004。报告写入隔离副本
  的 `reports/`，共享 `reports/backtest-local.*` 未被本会话覆盖。
- 落地目标：从隔离 worktree 推送 `HEAD:migration/colab-20261126`；未合 main，
  未改动共享 `reports/backtest-local.*`。

GAP-023-DONE
