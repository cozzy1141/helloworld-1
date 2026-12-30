# GAP-020 · 安全套件接入 Worker（iteration 020）

## 目标与范围

`src/security/*`（iteration H 已写好）此前只是独立模块：`src/lib.js::corsHeaders()`
仍反射任意 `Origin` 且带 `allow-credentials: true`，`cookieHeader()` 没有 `Secure`，
`normalizeChannel()` 与 relay 读取 `channel.base_url` 时没有 SSRF 校验。
本轮把这套能力接到 Worker 入口和渠道写入/中继路径，并补一组专门的回归测试。
不改上游源码，不合 main，不改 GAP-056 拥有的 `tests/test_security.mjs`
及其在 `test:unit` 中的命令行，不改共享的 `reports/backtest-local.*`。

## 与上游 QuantumNous/new-api @ `185e1e5` 的对照与取舍

对照仓库：`/tmp/upstream-new-api`，HEAD `185e1e51`。逐项结论如下（均写入本报告，
未把上游代码直接拷入本仓库）：

| 关注点 | 上游实现 | 采用 / 不采用及理由 |
| --- | --- | --- |
| CORS | `middleware/cors.go`：`AllowAllOrigins=true` + `AllowCredentials=true` + `AllowHeaders=*` | **不采用**。这就是需要修掉的反射式 CORS。采用 `src/security/cors.js`：同域或 `CORS_ALLOWED_ORIGINS` 白名单回显 Origin 且才允许 credentials；中继路径 `/v1/`、`/v1beta/` 的跨域改为 `*` 且**不带** credentials；其他 `/api` 跨域不给 allow-origin；无 Origin 的非浏览器客户端给 `*` 不带 credentials；始终 `Vary: Origin`。 |
| Cookie Secure | `common/session_cookie.go`：`SESSION_COOKIE_SECURE` 默认 false；为 true 时强制 `SESSION_COOKIE_TRUSTED_URL`（https origin 列表） | **采用语义**（`resolveSessionCookieSettings()` 完全复刻 true/false 校验与 trusted origin 格式），但**不采用**“必须由运维显式打开才加 Secure”的生产默认值：`finalizeResponse()` 对 HTTPS 请求在 `SESSION_COOKIE_SECURE` 未显式 false 时自动补 `Secure`。`COOKIE_SECURE=false` / 本地回环用于保留 mock 回测和 wrangler dev 的 HTTP 行为。 |
| CSRF / Origin | `middleware/auth_origin.go`：仅在安全 Cookie 模式下保护 `/api/user/auth/{refresh,logout}`，单个 Origin（或 Referer）必须等于请求自身 origin 或 trusted list，否则 403 `AUTH_ORIGIN_FORBIDDEN`；不安装到中继路由 | **部分采用**。采用 origin 归一化、同域/trusted 比较、Referer 回退思路和同样的 403 报文格式；**不采用**“只保护两个端点”的范围：对所有 `/api/` 状态变更请求做检查。为了不破坏 curl/SDK/Python 回测，保留“完全没有浏览器来源头”的旧通道，并接受 `new-api-user` / `x-csrf-token` 自定义头（浏览器无法无预检跨域携带）；严格模式 `SESSION_COOKIE_SECURE=true` 下 Origin 缺失会被拒绝。显式 Bearer/x-api-key 请求不走 cookie CSRF。 |
| SSRF | `common/ssrf_protection.go` + `setting/system_setting/fetch_setting.go`：`EnableSSRFProtection=true`、`AllowPrivateIp=false`，域名/IP 白黑名单、端口默认 `80,443,8080,8443`，覆盖 IANA 私有/保留网段 | **采用**私有/保留网段（IPv4/IPv6）与默认端口集合的思路；**不采用**默认做 DNS 解析 + DoH 复核的同步网络路径，`validateChannelBaseUrl()` 默认只做同步静态校验（可选 `{resolve:true}` 才查 DNS），避免把每个渠道写入变成网络调用。上游没有对 `channels.base_url` 做任何校验，本轮按任务要求**新增**写入与中继两侧校验；本地 mock 回测用 `SSRF_ALLOW_PRIVATE_IP=true` 显式放开。 |
| 请求体限制 | `common/init.go`：`MAX_REQUEST_BODY_MB=128`、`ANONYMOUS_REQUEST_BODY_LIMIT_KB=512`；`middleware/request_body_limit.go` 对注册/登录/reset/webhook 等匿名路由限 512KB；`middleware/gzip.go` 解压后 `MaxBytesReader` | **采用**默认值与匿名路由清单。差异：上游以“是否带凭证头”区分匿名/认证，本轮坚持**验证过**的凭证才放大到 128MB——`makeAuthenticator()` 走真实 `db.getTokenByKey(DB,key,KV)` 和 `verifySession`/session registry；伪造 `Authorization`、`x-api-key`、`?key=` 仍是匿名上限。没有 Content-Length 时用 clone 计量，原始请求体仍可交给 handler。 |

## 接线点

1. `src/index.js`
   - 引入 `withSecurity`、`makeAuthenticator`、`validateChannelBaseUrl`。
   - `export default { fetch, scheduled }` 改为 `const worker = { ... }`，末尾
     `export default withSecurity(worker, { authenticate: makeAuthenticator({ lookupToken: (env, key) => db.getTokenByKey(env.DB, key, env.KV) }) })`。
     `...worker` 保留 `scheduled`（cron 注册）、Durable Object 等其它导出；wrapper
     只替换 `fetch`，在 handler 前 `guardRequest`（CSRF + body），handler 后
     `finalizeResponse`（CORS + Cookie Secure），异常统一 500，不改变正常响应体。
   - **body limit 的认证**：`opts.body.isAuthenticated` 指向上面的 authenticator。
     它先查 D1/KV 中真实存在的 API key，再通过 `src/auth/session.js::resolveSession`
     检查 v2 会话的撤销/`auth_version`，最后才用 `verifySession` 校验 v1 签名 cookie。
     因此伪造 `Authorization: Bearer anything`、`x-api-key`、`?key=` 都不会把
     匿名 512KB 上限抬高；测试里逐一覆盖。
   - `normalizeChannel(body, { partial = false, env = {} })`：写入前对 `base_url`
     调 `validateChannelBaseUrl`，拒绝时返回 `base_url rejected: <reason>`；
     新建/更新两处调用点传入 `env`。
   - 新增 `relayBaseUrl(channel, env)`：先验证 D1 渠道的 `base_url`，失败时按协议
     返回 400（`channel base_url rejected: ...`），4 处 relay 分支全部改用它；
     部署级 `env.UPSTREAM_BASE_URL` 是运维配置，作为兜底保持原样、不校验。
2. `src/relay/pipeline.js`：共享的中继 `fetchRelay` 在解析上游前再次同步校验
   `channel.base_url`，返回 `failure('channel base_url rejected: ...', 400)`。
   这样即使旧数据是在 gate 之前写入的，也无法发起私网上游请求。
3. `src/security/*` 本身未改动；`src/lib.js` 的旧 `corsHeaders()`/`cookieHeader()`
   保留给内部调用，响应出口由 wrapper 统一加固，因此早期返回（鉴权失败、
   413/403 等）也拿到同样的 CORS/Cookie 处理。
4. `package.json`：`test:unit` 末尾追加 `&& node tests/test_gap020_security.mjs`；
   原有的 `node tests/test_security.mjs` 命令与位置未改。

## 测试

- 新增 `tests/test_gap020_security.mjs`：**27 passed / 0 failed**。覆盖接线静态断言
  （`withSecurity` 导出、`makeAuthenticator`、4 处 `relayBaseUrl`、
  `normalizeChannel` 校验），以及 wrapper 级：
  - CORS：反射任意 Origin 被拒（`/api` 无 allow-origin、无 credentials）；
    白名单/同域才回显且带 credentials；中继跨域 `*` 不带 credentials；
    `Vary: Origin` 存在。
  - Cookie Secure：HTTPS 请求自动补 `Secure`，已有 `Secure` 不重复；
    `COOKIE_SECURE=false` 的本地 HTTP 不补。
  - CSRF：跨域写请求 403 `AUTH_ORIGIN_FORBIDDEN`；无来源头/自定义头放行；
    Referer 与 Fetch Metadata 回退。
  - SSRF：私网/回环 IP、非 http(s)、内网端口在写入与 relay 均被拒；
    `SSRF_ALLOW_PRIVATE_IP=true` 时按环境放开。
  - Body limit：匿名超限 413；伪造 `Authorization`/`x-api-key`/`?key=` 仍 413
    （真实 token/session 才走 128MB）；bodyless 请求不受限。
- 既有安全套件 `node tests/test_security.mjs`：**297 passed / 0 failed**。
- 其余单测（gap008 part2 24、gap050 17、gap051 8、gap053 10、gap052 10、
  gap055 followups 13、gap021 11、gap027 11、gap028 7、gap054 13）与
  `python3 tests/test_gap057_route_diff.py`（6）均通过。
- `npm run test:unit` 在 `tests/test_gap029_2fa_admin.mjs` 的
  “after disable: issued v2 sessions are revoked and same-second v1 cookies are stale”
  处失败（18 passed / 1 failed）。在 unmodified `HEAD`（隔离 worktree）单独跑同一文件
  得到**完全相同**的失败，属于并行会话的既有问题，与本轮接线无关；该 suite 在此处
  使用 `&&` 串联，因此后续套件另行逐项执行并记录如上。

## 隔离回测

- 按 GAP-020 backtest config：先在共享 worktree 执行 `git pull --rebase`
  （重复的 GAP-021 报告提交按“远端版本优先”跳过，未合 main，未覆盖并行会话的
  未提交改动）；隔离 worktree `/tmp/gap020-land-wt`（分支
  `gap020/security-wiring`）从 `e491d4c` 起步，回测期间远端又前进到 `e5442cb`，
  提交前再次 rebase 到该头。唯一的冲突在本轮负责的 `package.json` `test:unit`
  一行：保留并行会话新加的 gap010/playground/gap014/gap027/gap028 套件，
  末尾追加本轮套件；其它文件无冲突、未覆盖别人改动。
- 全新 D1：`wrangler d1 execute newapi-db --local --file schema.sql`，
  再一次性应用 `scripts/migrate.py` 的同语义迁移（`task.poll_failures` 等），
  最后 `scripts/seed.py --local --reset`。
- 独立端口：`8994`（inspector `8995`）。`.dev.vars`：
  `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
  `SSRF_ALLOW_PRIVATE_IP=true`、`COOKIE_SECURE=false`、`JWT_SECRET` 留空（走默认）。
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:8994 --no-reseed`
  结果：**1004/1004 passed，0 failed，0 skipped**，与 PXRFIX 后基线一致，无新增回归。
  提交并 rebase 到 `e5442cb` 后，用全新 D1 + 同一端口/环境又跑了一遍最终代码，
  同样是 **1004/1004 passed，0 failed**。
  （首次试跑中断、第二次复用同一 D1 时兑换码已消费且限流窗口未清，出现 3 条自造失败；
  按配置重新 `--reset` 播种并清空 `user_critical_limits` 后，全新单次回测即为上述基线结果。）
- 共享工作目录的 `reports/backtest-local.*` 未改动；回测产物只留在隔离目录。
  `git status`（共享 worktree）中 `reports/backtest-local.*` 无变更。

## 已知边界

- CORS 白名单来自 `CORS_ALLOWED_ORIGINS`；`*` 不能与 credentials 共存。
  无 Origin 的非浏览器客户端仍收到 `*`，这是 keep-compatible 行为。
- Cookie `Secure` 依据 HTTPS / `COOKIE_SECURE` / `SESSION_COOKIE_SECURE` 判定；
  本地 HTTP mock 必须显式 `COOKIE_SECURE=false`，否则 cookie jar 行为会变。
- CSRF 对完全不带浏览器来源头的客户端放行；这是 SDK/curl/backtest 兼容性边界，
  浏览器请求由 Origin / Sec-Fetch-Site / Referer / 自定义头防护。
- SSRF 默认静态校验 URL 文本；`{resolve:true}` 的可选 DNS/DoH 复核并未接到
  Worker 热路径。`SSRF_ALLOW_PRIVATE_IP=true` 是显式运维开关，回测使用。
- `channel.base_url` 校验只覆盖 D1 渠道数据；`UPSTREAM_BASE_URL` 是可信部署配置。
- `src/lib.js` 的旧 helper 未删除，仅出口被 wrapper 覆盖；其它直接 import 旧 helper
  的内部代码不在本轮范围内。
- `tests/test_security.mjs` 与 GAP-056 Ownership 未触碰；GAP-029 的失败为基线既有。

GAP-020-DONE
