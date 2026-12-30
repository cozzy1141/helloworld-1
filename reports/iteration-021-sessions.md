# GAP-021 · 会话管理与 auth_version（对标 QuantumNous/new-api @ 185e1e5）

分支：`migration/colab-20261126`。本轮提交：`512f242`（新增会话模块/测试）、`b1ade24`（DDL、路由与版本联动）。回测前执行 `git -c rebase.autoStash=true pull --rebase origin migration/colab-20261126`，结果 `Current branch ... is up to date`，autostash 已原样恢复其它并行会话的未提交改动；未合入 main，未覆盖他人在途文件。

## 上游对照

- `router/api-router.go`：`POST /api/user/auth/refresh`、`POST /api/user/auth/logout`、`GET /api/user/sessions`、`DELETE /api/user/sessions/:sid`、`POST /api/user/sessions/revoke-others`，会话类路由禁止 PAT。
- `controller/auth_session.go` / `service/auth_session.go`：服务端会话清单、按 sid 撤销、按用户版本失效；改密时 `auth_version++`，当前会话在原版本推进（AdvanceCurrentSessionToUserVersion），其余会话撤销。
- `service/auth_token.go`：access_token claims 携带 session id 与用户版本。

## 实现要点

1. **D1 表**：`schema.sql` 与 `scripts/migrate.py` 新增 `sessions(sid,user_id,ip,ua,created_at,last_active,revoked,auth_version)`（前 7 列为任务要求，`auth_version` 对齐上游版本字段）及 `idx_sessions_user(user_id, revoked, created_at DESC)`；migrate 增加 `sessions.auth_version` 列升级。`users.auth_version`（GAP-030 已加列）是版本真值，缺失时回退 `auth_user_versions`。
2. **Cookie 兼容**：`src/lib.js::signSession` 支持第 4 个 `{sid, av}` 参数，把 sid/av 写进原有 v1 HMAC payload；不传时 payload 逐字段保持旧格式，`tests/backtest.py` 的 oracle 与旧客户端不受影响。`clearCookieHeader` 仍为同一 cookie 名。
3. **登录/2FA 登录**：`issueLoginCookie` 创建 D1 会话行并签发带 sid/av 的 cookie；建表失败时回退旧签名 cookie（渐进部署）。
4. **热路径**（GAP-050）：`CACHE_KEYS.session(sid)` 缓存会话身份到 KV（TTL 300s）；命中后不再查 sessions 表，`last_active` 每 300s 才写一次 D1。撤销/刷新/改密/登出立即删除对应 KV key；`invalidateUserForDB` 同步清理用户缓存。
5. **`currentUser`**：sid-bearing JWT 先经 `resolveCurrentUser`/`identifySession` 校验（sid 存在、未撤销、用户匹配、auth_version 不倒挂、创建/空闲 TTL）；失败直接匿名。v1 无 sid cookie、v2 `<64hex>.<sig>` 分支保持原逻辑。`src/billing/index.js` 的独立 currentUser 也加了等价 sid 校验，避免绕过；PAT 路由表把 refresh/logout 标为 KIND_SESSION。
6. **新端点**：`src/user_sessions.js` 实现 refresh（轮换 sid、撤销旧 sid、返回新 cookie 与 access_token）、logout（幂等撤销+清 cookie）、会话列表（含 `current` 标记）、删除单会话（跨用户 404）、revoke-others；统一由 `handleUser` 在鉴权门之前分发。
7. **改密联动**：`PUT /api/user/self` 与令牌式重置会 `users.auth_version++` 并同步 `auth_user_versions`；当前会话（若有）推进到新版本并换新 cookie，其他会话全部撤销；无当前会话上下文的重置路径撤销全部。历史遗留的 `auth/session.js::bumpAuthVersion` 首次 bump 不递增问题一并修复：v2 会话签发时物化版本行，原测试从 23/24 提升到 24/24。`self_account.bumpAuthVersion` 与 `auth/session.js::bumpAuthVersion` 也会同步 users 列并撤销服务端会话。

## 测试

- 新增 `tests/test_gap021_sessions.mjs` 并追加到 `package.json::test:unit`：**11/11 通过**。覆盖 sid/av 签名与 v1 兼容、登录建行、refresh 轮换、logout 撤销、revoke-others 仅留当前、改密版本递增/其他会话失效/当前推进、全量撤销、已撤销 sid 不能再访问、跨用户撤销 404、KV 热路径命中与撤销即时生效、PAT 路由约束。
- 相关回归：`node tests/test_auth_session.mjs` **24/24**；`test_passkey_login_verification.mjs` **18/18**；`test_gap050_hotpath_cache.mjs` **17/17**。（`test_gap030_user_fields.mjs` 的 HTTP 段指向共享的 8787 实例，失败项来自该实例的既有数据状态，本轮隔离实例上的等价路径已验证。）
- 隔离实例 HTTP 冒烟（curl）：login → sessions 列出 sid → refresh 后旧 cookie 401 / 新 cookie 200 → logout 后新 cookie 401 → revoke-others 仅留当前 → 改密后其他会话 401、当前会话推进且旧密码失败。

## 隔离回测

- 全新 D1：从 `HEAD` 导出干净工作区到 `/tmp/gap021-backtest`（软链 node_modules），`.dev.vars` 为 `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（默认密钥）。执行 `wrangler d1 execute newapi-db --local --file schema.sql`、`scripts/migrate.py --local`、`scripts/seed.py --local --reset`；迁移脚本在数百个 wrangler 冷启动竞争下已完成列/表升级，剩余幂等索引与一次性数据迁移按脚本内同一 SQL 批量落库。
- 独立端口 `8797`（inspector `8798`），`python3 tests/backtest.py --mode local --base http://127.0.0.1:8797 --no-reseed`。
- 结果：**1004/1004 passed**（PXRFIX 后新基线）；报告写在隔离目录 `reports/backtest-local.json`，共享 `reports/backtest-local.*` 未改动。

## 已知边界

- 为保持既有回测 oracle 与旧客户端可用，cookie 仍是 v1 HMAC JSON  envelopes；sid/av 是附加 claims，v2 `<sid>.<sig>` 方案继续并存。
- 改密请求携带当前 session cookie 时采用上游的“当前会话推进、其余撤销”语义；被盗的其它会话立即失效。令牌式密码重置（无当前会话）撤销全部。
- KV 会话缓存 TTL 300s，但所有写路径显式失效；无 KV 绑定时自动退化为 D1 查询。
- `sessions` 表 IP/UA 仅作审计展示；限流/风控仍由 GAP-028 负责。
- 未提交其它并行会话的未落地改动（GAP-023/028/057 等）；本轮只提交本任务代码、测试、`package.json` 与本报告。

## 落地记录（migration/colab-20261126）

- 提交恢复：共享 `/work/newapi` 中 `512f242`、`b1ade24`、报告提交 `79b3e2c` 均仍存在，未丢失、未从转录重建。隔离 worktree `/tmp/gap021-land-wt` 从 `512f242` 出发并带上报告提交，未在共享 worktree rebase。
- rebase：`git fetch origin` 后远端头仍为 `ad0dfc6`（GAP-057）；在隔离 worktree 中 `git rebase origin/migration/colab-20261126` 无冲突，三个提交完整叠在远端头上。共享 worktree 中其它会话的未提交改动未触碰、未带入提交。
- 内容复核：`sessions(sid,user_id,ip,ua,created_at,last_active,revoked,auth_version)` DDL 在 `schema.sql`/`scripts/migrate.py`；`signSession` 附加 `sid`+`av`；`currentUser` 经 `userSessions.identifySession` 校验撤销/版本；改密令 `users.auth_version` 递增并撤销其它会话、推进当前会话；`POST /api/user/auth/refresh`、`POST /api/user/auth/logout`、`GET /api/user/sessions`、`DELETE /api/user/sessions/:sid`、`POST /api/user/sessions/revoke-others` 五个端点已接线；热路径走 KV `session:` 键且写路径显式失效。
- 隔离单测：`node tests/test_gap021_sessions.mjs` **11 passed / 0 failed**；`node tests/test_gap050_hotpath_cache.mjs` **17 passed / 0 failed**。
- 隔离回测：全新本地 D1（`schema.sql` → `migrate.py` 的同语义幂等 SQL 批量执行 → `scripts/seed.py --local --reset`；因同机多会话下 wrangler CLI 冷启动极慢，按历史会话惯例将 `TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS` 合并为一次 `--file` 执行，并补齐 `task.poll_failures`，已核对列/索引/迁移标记），独立端口 `8981`（inspector `8982`），`.dev.vars` 为 mock OAuth/email 且 `JWT_SECRET` 留空走默认。`python3 tests/backtest.py --mode local --base http://127.0.0.1:8981 --no-reseed` 结果 **1004/1004 passed，0 failed，0 skipped**，与 PXRFIX 后基线一致，无新增回归。
- 落地目标：从隔离 worktree 推送上述三个提交到 `origin/migration/colab-20261126`；未合 main，未改共享 `reports/backtest-local.*`，回测产物只留在隔离目录、不进入提交。

GAP-021-DONE
