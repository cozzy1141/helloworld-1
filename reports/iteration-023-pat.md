# Iteration GAP-023 · 面板访问令牌（PAT）接线

上游基线：QuantumNous/new-api @ `185e1e5`（本地源码 `/tmp/upstream-new-api`，
无 `.git`；`middleware/access_token_routes.go` 的 sha256 与 GitHub raw @185e1e5 一致，
d45ca7a0…，故该目录可作为对照基准）

模块层：`src/auth/access_token.js`（本迭代前已就绪，`node tests/test_access_token.mjs` 19/19）
策略层：`src/auth/least_privilege.js`（已就绪，用例在 `tests/test_authz.mjs` 内，16/16，未改动）

## 0. 磁盘现状与起点

开工前先核对磁盘，确认“模块已就绪、接线为零”：

| 检查项 | 现状 |
| --- | --- |
| `src/auth/access_token.js` | 已在工作树，导出 `authenticateAccessToken/authorizeAccessToken/handleAccessTokenRoutes/routeRule/ROUTE_RULES/KIND_SESSION/PAT_PREFIX` |
| `tests/test_access_token.mjs` | 19 passed / 0 failed |
| `src/index.js` 中 `access_tokens` | 0 处（路由未接线） |
| 全局 `pat-` Bearer 处理 | 无：`pat-…` 落到 `handleUser` 的会话分支，得到 401 |
| 本迭代产物 `reports/iteration-023-pat.md` | 不存在 |

结论：本报告代码改动全部是**接线**；`access_token.js` / `least_privilege.js` 一行未改。

## 1. 上游对照

### 1.1 凭据分类与查找

| 上游 | 本地接线 |
| --- | --- |
| `middleware/auth.go:205 classifyDashboardCredential` 判定本次请求是 cookie / PAT / legacy 令牌，一次请求只允许一种面板凭据 | `src/index.js:493 patAuthByRequest`（WeakMap）+ `:530 resolvePatCredential`：每个 Request 至多校验一次，PAT 与 cookie 天然不会混用 |
| `middleware/auth.go:256 strings.HasPrefix(raw, model.AccessTokenPrefix)` → 前缀命中才查表 | `resolvePatCredential` 只对 `Bearer pat-…` 前缀走 PAT 分支（`authenticate` 里先用正则短路），其余路径零额外查库 |
| `model.AccessTokenFingerprint` = sha256，库里只存 hash；`model/user_access_token.go:223 AccessTokenHint` 只回显尾 4 位 | 同：`hashToken()` sha256 + `tokenHint()`，`listTokens()` 从不返回明文 |
| 查找失败 → `AUTH_TOKEN_INVALID`；过期 → `AUTH_TOKEN_EXPIRED` | 同（`access_token.js:452/456/457`） |

### 1.2 全局强制（顺序与 fail-closed）

| 上游 | 本地接线 |
| --- | --- |
| `middleware/auth.go:52 authHelper`：先 `authenticateDashboardRequest`（401）再 `enforceAccessTokenRoute`，最后才进 handler | `src/index.js:346` 的 `patAuthGate()` 在 `routeRequest` 中、**所有** `/api/*` 路由之前调用（仍在 GAP-020 安全壳内：CSRF + body 上限已先跑），`handleUser/currentUser` 之后看到的是 PAT 身份 |
| `middleware/auth.go:289 enforceAccessTokenRoute`，未声明路由 → `403 ACCESS_TOKEN_ROUTE_UNDECLARED`（**fail closed**，日志 `access token route is not declared`） | `authorizeAccessToken()` → `403 ACCESS_TOKEN_ROUTE_FORBIDDEN`（本地既有 code，模块已定，未改）；未声明一律拒绝，无隐式放行 |
| `rule.kind == session` → `403 AUTH_SESSION_REQUIRED`（先于 legacy 判断） | 同 → `403 ACCESS_TOKEN_SESSION_REQUIRED` |
| `rule.kind == any` 或无 scope 命中 → `403 ACCESS_TOKEN_SCOPE_DENIED` + `required_scope` 审计参数 | → `403 ACCESS_TOKEN_SCOPE_FORBIDDEN` + 响应体 `scope` 字段 |
| `middleware/auth.go:319 setAccessTokenContext`：把 token 身份塞进 context，并把 `TouchUserAccessToken` 的写操作放后台 | `patAuthGate` 把 `{userId, tokenId, scopes}` 写回 WeakMap；`resolveCurrentUser()`（`:540`）凭 memo 返回 `mode:'pat'` 身份；touch 由模块内部处理（节流写） |

### 1.3 路由声明（“声明一次、两处使用”）

| 上游 | 本地接线 |
| --- | --- |
| `router/channel-router.go:22 handlePermissionRoute` 在**注册路由的同一次调用**里 `DeclareAccessTokenPermissionRoute(method, fullPath, permission)`（`middleware/access_token_routes.go:325`），路由表与 scope 表因此不可能漂移 | 本地没有 Gin 式注册表，用等价手段：`src/index.js:770` 的分发分支先 `routeRule(method, path)` 断言该 shape 已被声明为 `KIND_SESSION`，**未声明则 404 + 错误日志**，然后才转给 handler。方向一（声明→服务）与方向二（服务→声明）都由 `tests/test_gap023_pat_wiring.mjs` 双向断言 |
| 同上，`router/api-router.go:104-113` 的 `selfRoute.Group("/access_tokens")` | `handleUser` 的 `access_tokens` 分支，7 个 shape：`GET /`、`GET /catalog`、`GET /scopes`、`POST /`、`PATCH /:id`、`PUT /:id`、`DELETE /:id`（上游 `DELETE /legacy` 在 CF 版无对应历史令牌，不注册） |

### 1.4 控制器

| 上游 | 本地接线 |
| --- | --- |
| `controller/access_token.go:59 ListAccessTokens` | `handleAccessTokenRoutes` → `listTokens`（`{items, max_tokens, default_expiry_days}`，去掉上游 `legacy` 字段） |
| `:94 GetAccessTokenCatalog` | `{scopes: grantableScopes(user), max_tokens, default_expiry_days}`（上游是 `{groups: 角色资源组}`；CF 版按扁平 scope 授权，故无 groups） |
| `:108 GetAccessTokenScopes` | `{resources: scopeDictionary()}` |
| `:117 CreateAccessToken` | `createAccessToken`：name 1–64 → 400 `ACCESS_TOKEN_NAME_INVALID`；`expires_at` 0 或 ≥ now+3600 → 400 `ACCESS_TOKEN_EXPIRY_INVALID`；scope 不在可授集合 → `ACCESS_TOKEN_SCOPE_FORBIDDEN`；每用户 20 枚上限；明文只返回一次 |
| `:191 UpdateAccessToken` / `:267 DeleteAccessToken` | `updateAccessToken` / `deleteAccessToken`（owner 校验失败 → 404，不泄漏存在性） |
| `:308 RevokeLegacyAccessToken` | 不适用（CF 版从未签发 `users.access_token` 旧令牌，没有可吊销对象） |
| `controller/auth_session.go:151 requireBrowserSession`：无会话 → `403 AUTH_SESSION_REQUIRED` | 分支内先 `resolveSession`：无凭据/凭据无效 → **401**（上游是 `UserAuth` 先返回 401），合法但非浏览器会话 → 403 `AUTH_SESSION_REQUIRED`，与上游 `UserAuth → requireBrowserSession` 的两段顺序一致 |

### 1.5 scope 归一化

| 上游 | 本地接线 |
| --- | --- |
| `service/access_token_scope.go:174 NormalizeAccessTokenScopes`：未知 scope → `ErrAccessTokenScopeInvalid`（400 `ACCESS_TOKEN_SCOPE_INVALID`）；已知但本角色不可授 → `ErrAccessTokenScopeForbidden`（400 `ACCESS_TOKEN_SCOPE_FORBIDDEN`） | `normalizeAndValidateScopes`（`access_token.js:247`）语义一致：`ACCESS_TOKEN_SCOPE_INVALID` / `ACCESS_TOKEN_SCOPE_FORBIDDEN`；**状态码差异**见 §5 |

## 2. 开源复用调研

仓库 `package.json` **零运行时依赖**（仅 devDependency `wrangler`），这是取舍的前提。

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| 直接照搬上游 Go 中间件（`authHelper` + `enforceAccessTokenRoute` + `DeclareAccessTokenPermissionRoute`）的**设计** | **采纳** | fail-closed 路由表 + 三类规则（`any`/`scope`/`session`）+ “声明与注册同处”这三个性质正是本任务要复刻的语义；本地用分数极小的等价实现（一个 WeakMap + 一个 gate + 一个分支）即可，不引入框架 |
| `hono` + `hono/bearer-auth` | 拒绝 | `bearer-auth` 只做静态 token 比对，scope 表/路由表/fail-closed 仍需自建；为 30 行逻辑引入首个运行时依赖（~20 KB）并改动既有手写路由层，收益为负 |
| `casbin`（上游历史遗留） | 拒绝 | 上游 `185e1e5` 已不再使用；RBAC 目录由 GAP-024 自有 `authz.js` 提供，PAT scope 是它的投影（`least_privilege.js`），引入 casbin 会形成第三套权限真源 |
| `jose` / `jsonwebtoken` 做 PAT 签发 | 拒绝 | PAT 需要可即时吊销 + 只存 hash，JWT 的无状态特性反而是负担；上游同样是随机串 + sha256 表（`model.AccessTokenFingerprint`） |
| `@cloudflare/workers-types`/`itty-router` | 拒绝 | 只影响类型/路由糖，不解决语义 |
| 复用本仓库既有能力：GAP-020 安全壳 `withSecurity`、GAP-021b `resolveSession`、GAP-024 `least_privilege.js` 的 `tokenScopeOf()` | **采纳** | PAT 的 401/403 全部走既有 `json()`/`fail()` 出口；scope 表直接由 `tokenScopeOf(permission)` 从 authz 目录导出，不另建映射 |

## 3. 改动文件

| 文件 | 改动 |
| --- | --- |
| `src/index.js` | ① `:206` 引入 `authenticateAccessToken, authorizeAccessToken, handleAccessTokenRoutes, routeRule, KIND_SESSION`；② `:290-302` 原 authenticator 更名 `baseAuthenticator`，新增 `withSecurity({ authenticate })` 包装，`pat-…` 前缀命中时判定为“已验证调用方”（body 上限按已认证档，与上游按 header 判定一致）；③ `:493-528` `patAuthByRequest` + `resolvePatCredential()` + `patAuthGate()`（存储异常 → 当作“凭据失败”，绝不会退化成匿名）；④ `:346-348` `/api/*` 进入任何路由前调用 `patAuthGate`（CORS 预检之后）；⑤ `:540-552` `resolveCurrentUser()` 优先返回 PAT 身份（`db.getUserById` 过滤 `status=1` → 被封禁账号即时失效）；⑥ `:754-786` `handleUser` 的 `access_tokens` 分支（先 `routeRule()` 断言声明，再 401/403 两段会话校验，再转 handler） |
| `tests/test_gap023_pat_wiring.mjs` | **新增** 16 条端到端用例，直接驱动 `src/index.js` 默认导出（真安全壳 + 真路由 + 假 D1） |
| `package.json` | `test:unit` 末尾追加 `node tests/test_gap023_pat_wiring.mjs`（CI 单入口自动纳入） |
| `reports/backtest-local.{json,md}` | 回测产物重新生成（974/981） |

未改动：`src/auth/access_token.js`、`src/auth/least_privilege.js`（无需修 bug）、`tests/backtest.py`、`tests/test_access_token.mjs`、`src/billing/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js`、订阅/支付/令牌/白名单路由。

## 4. 验收与测试

### 4.1 新增接线用例（`tests/test_gap023_pat_wiring.mjs`，16/16）

1. 7 个 shape 在 `ROUTE_RULES` 中均为 `KIND_SESSION`，且 worker 全部实际服务（list/catalog/scopes 200，`data.items==[]`）；同前缀未声明子路径 → 404
2. 匿名 → 401 `AUTH_UNAUTHORIZED`；伪造会话签名 → 401（不是 403）
3. `ROUTE_RULES` 里每个 `scope` 都在 `knownScopes() ∪ grantableScopes(admin)` 内（与 `least_privilege.js`/authz 目录无漂移）
4. `POST /api/user/access_tokens` 会话创建：明文 `pat-[A-Za-z0-9]{44}` 只回一次，list 只给 `token_hint`
5. PAT 打 `/api/user/self`、`/api/user/models`（`profile:read`）→ 200，`currentUser` 认到 token 属主
6. 缺 scope → 403 `ACCESS_TOKEN_SCOPE_FORBIDDEN` 且响应体带 `scope: log:read`
7. **未声明路由一律 403**：`/api/user/definitely-not-a-route`、`DELETE /api/subscription/admin/plans/5`、`POST /api/user/topup` → 403 `ACCESS_TOKEN_ROUTE_FORBIDDEN`
8. 会话专属路由对 PAT 一律 403 `ACCESS_TOKEN_SESSION_REQUIRED`（含 PAT 自身管理面、`/api/user/sessions`、`POST /api/user/login`）
9. 带 `log:read` 的管理员令牌可打 `/api/log/search`，但 `/api/user/search` 仍 403 `user:read`
10. 普通用户授 `log:read` → 403 `ACCESS_TOKEN_SCOPE_FORBIDDEN`
11. `last_used_at` / `last_used_ip` 落库
12. 会话 DELETE 吊销后，同一 Bearer → 401 `AUTH_TOKEN_INVALID`（闭环）
13. 过期 → 401 `AUTH_TOKEN_EXPIRED`；`pat-SHORT` → 401 `AUTH_TOKEN_INVALID`；`sk-…` 走原路径 401
14. 属主被封禁 → 401；解封后同一令牌复活（令牌不被烧毁）
15. 非 PAT 请求行为不变（匿名 401、`sk-` 401、会话 200）
16. 600 KB 请求体：PAT 调用得到 403（已过 body 门），匿名同体得到 413 —— 证明 `pat-` 被判为已验证调用方（GAP-020 body 上限）

### 4.2 真实 :8787 闭环（共享 wrangler dev，代码热重载后实测）

```
login(admin)                              → 200
POST /api/user/access_tokens              → 200 pat-Vk2LGRVR…RLqH  (item.id=1, scopes=[profile:read])
GET  /api/user/self   Bearer pat-…        → 200 {"id":1,"username":"admin",…}
GET  /api/user/access_tokens Bearer pat-… → 403 ACCESS_TOKEN_SESSION_REQUIRED
GET  /api/definitely-not-a-route Bearer    → 403 ACCESS_TOKEN_ROUTE_FORBIDDEN
GET  /api/log/search  Bearer pat-…        → 403 ACCESS_TOKEN_SCOPE_FORBIDDEN scope=log:read
DELETE /api/user/access_tokens/1 (cookie) → 200
GET  /api/user/self   Bearer pat-…        → 401 AUTH_TOKEN_INVALID
```

### 4.3 单元测试全量

`npm run test:unit` → **EXIT=0**，全部文件 0 failed（含新增 16 条与既有 `test_access_token.mjs` 19 条）。

### 4.4 完整回测

`python3 tests/backtest.py --mode local --base http://127.0.0.1:8787`
→ **974/981 passed，7 failed**，与基线完全一致，无新增失败：

| # | 已知失败 | 与 GAP-023 的关系 |
| --- | --- | --- |
| 1 | `oracle verifies session signature` | 回测 oracle 硬编码旧 cookie 格式 |
| 2 | `self uid == oracle uid` | 同上（同一组） |
| 3 | `oauth callback: oracle verifies session` | 同上（同一组） |
| 4 | `pxr: previous_response_id reaches a same-wire Responses channel` | GAP-015b 已知 |
| 5 | `pxr: chained request is billed once (consume log written)` | GAP-015b 已知 |
| 6 | `pxr: the same cross-wire call without the reference reaches the channel` | GAP-015b 已知 |
| 7 | `gemini-stream: fragmented functionCall args reach chat as one call` | GAP-015b 已知 |

回测全程不发送 `pat-` 凭据，PAT 分支对既有流量零影响（第 15 条用例另有断言）。

## 5. 与上游的已登记偏差

| 偏差 | 上游 | 本地 | 理由 / 后续 |
| --- | --- | --- | --- |
| 令牌前缀与长度 | `AccessTokenPrefix = "nap_"` + 43 字符 | `pat-` + 44 字符（62 符号表，≈262 bit） | 模块为既定交付物（19 条模块用例已固化），且 PAT 不跨 Go/CF 边界，无互操作需求；如需 1:1 对齐，只改 `PAT_PREFIX`/`TOKEN_PATTERN` 一处 |
| 403 code 命名 | `ACCESS_TOKEN_ROUTE_UNDECLARED` / `ACCESS_TOKEN_SCOPE_DENIED`（强制层）、`ACCESS_TOKEN_SCOPE_FORBIDDEN`（创建层） | 统一 `…_ROUTE_FORBIDDEN` / `…_SCOPE_FORBIDDEN` | 模块已固化；语义完全对应，前端按 code 分支即可 |
| scope 校验失败的状态码 | 400 | 403 | 语义上“无权重（禁止授权）”→ 403 比 400 更准确，且与强制层的 403 保持一族；无安全影响 |
| 目录接口形状 | `{groups: 角色资源组}` | `{scopes: 扁平可授 scope}` | CF 版 scope 即授权单位，无“资源组”概念 |
| step-up 安全证明 | 创建/改授/吊销都要 `RequireSecurityProof`（`VerificationScopeAccessToken*`） | **未接线** | `src/auth/passkey_session_proof.js:29 VERIFICATION_SCOPES` 只有 `passkey:register/delete/view`、`admin:user:reset_passkey`，没有任何地方能为 `access_token.*` 签发证明；此刻接线会把该功能整体锁死（无法完成 create→use→delete 闭环）。后续需先扩展 step-up 签发路径再补 |
| 用户安全审计 | `recordUserSecurityAudit(access_token.generate/revoke/...)` | 未写审计行 | 同上：需与本地 `audit_logs` 分类对齐后单独补 |
| 限流 | `CriticalRateLimit` + `UserCriticalRateLimit("access-token")` | 无 | 本地只有登录失败闸（`auth_failures`），没有 per-user 关键操作限流器；属 GAP-0xx 限流议题 |
| 旧令牌吊销 | `DELETE /legacy` | 不注册 | CF 版无旧 `users.access_token` |
| 请求体上限 | 按路由判定 | 按“是否已验证调用方”判定；PAT 被判为已认证 | 既有 GAP-020 设计；用例 16 覆盖 |

## 6. 并发与边界

- 只改了授权文件：`src/index.js`（PAT 中间件 + `access_tokens` 路由段）、新增测试、`package.json` 测试列表、回测产物。
- `src/index.js` 被其他会话（GAP-013b/013c、GAP-034、GAP-035）同时编辑；写入前重读，落盘后复查 9 个 GAP-023 锚点全部在位，`node --check` + 全量单测 + 回测重新验证。
- 未启动新的 wrangler 实例，全程复用共享 `:8787`；未执行 `find /work` 全盘扫描；未调用 gpt-load 管理接口。
- **未提交**（工作树保留改动）。
