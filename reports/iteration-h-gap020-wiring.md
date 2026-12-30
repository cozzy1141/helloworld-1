# 迭代 H / GAP-020 执行报告：安全套件接线（CORS / Cookie / CSRF / SSRF / 请求体）

- 日期：2026-11-24（第一轮）
- 第二轮续做：2026-11-24（见 §8）
- 对标上游：`QuantumNous/new-api` @ `185e1e5`（本地 clone `/tmp/upstream-new-api`，非 sparse）
- 前置文档：`reports/iteration-h-security.md`（首轮，未运行、未核对上游）、`reports/upstream-gap-queue.md` GAP-020
- 约束遵守情况：**只新增/改写 `src/security/*` 与 `tests/test_security.mjs` 这类本迭代自有文件；未改 `src/index.js`、`package.json`、`DESIGN.md`、`wrangler.toml`、`tests/backtest.py`；未 commit；8787 上的 wrangler dev 未重启（验证用的隔离实例（8788 / 8789 / 8790 / 8791）均已停止、临时目录已删）。**

---

## 1. 上游对比（逐项读源码核实）

| 能力 | 上游（已核实） | 本地 | 顺带纠正的上一轮误判 |
| --- | --- | --- | --- |
| CORS | `middleware/cors.go`：`AllowAllOrigins=true` + `AllowCredentials=true`；挂在 relay 路由组和部分 `/api` 子组 | `lib.js::corsHeaders()` 反射任意 Origin + credentials | 上游自身也是宽的；本地加严是要关掉的漏洞，不是"对齐上游" |
| 会话 Cookie | `service/auth_session.go`：refresh cookie `HttpOnly`、`SameSite=Strict`、`Secure=SessionCookieSecure`；`common/session_cookie.go`：`SESSION_COOKIE_SECURE` 默认 **false**，为 true 时**必须**配 `SESSION_COOKIE_TRUSTED_URL`（逗号分隔的 https origin，不支持通配符/路径），不合法则启动失败 | 无 `Secure` | — |
| CSRF | `middleware/auth_origin.go::SessionCookieOriginGuard`：**只**用于 `POST /api/user/auth/{refresh,logout}`；secure 关闭时不校验；开启时要求恰好一个 Origin，且等于自身 origin 或 `SESSION_COOKIE_TRUSTED_URL`，缺失即 `403 AUTH_ORIGIN_FORBIDDEN`；不回退 Referer；注明不得装到 relay 路由。整个仓库 grep 不到对 `New-Api-User` 的 Origin 校验 | 仅 `SameSite=Lax` | — |
| SSRF | `common/ssrf_protection.go`：私网/保留网段（IANA 表，含 0.0.0.0/8、CGNAT、TEST-NET、224/4、240/4、255.255.255.255/32、::/128、::1、::ffff:0:0/96、64:ff9b::/96、100::/64、**2001::/23**、2001:db8::/32、fc00::/7、fe80::/10、ff00::/8）、域名列表（`*.example.com` **也匹配裸域**）、IP CIDR 列表、端口区间、`ApplyIPFilterForDomain`；`fetch_setting.go` 运行期默认：防护开、私网拒、域名/IP 列表 **黑名单**、端口 `80,443,8080,8443`、对域名启用 IP 过滤；`service/http_client.go` 每一跳重定向都重新校验 | 不校验 `base_url` | 上一轮写的"默认白名单模式"是拿 `DefaultSSRFProtection`（库默认）当运行期默认，错了 |
| 渠道 base_url | **上游不校验渠道 base_url**：`GetHttpClient()` 注释明确"provider base URL 是 root/运维托管的部署目标，可能合法地指向私网/PrivateLink/本地代理"，SSRF 客户端只用于**用户可控 URL**（Midjourney 图片 URL、webhook、通知、下载、视频代理） | 不校验 | 本轮把"渠道 base_url SSRF 过滤"作为 GAP 的验收项保留（攻击面：被窃取的管理员会话可把 `base_url` 指向 `169.254.169.254` 等），但**如实标注这是比上游更严的加固**，默认用运行期口径 |
| 请求体 | `common/init.go`：`MAX_REQUEST_BODY_MB` 默认 **128**，`ANONYMOUS_REQUEST_BODY_LIMIT_KB` 默认 **512**；`middleware/request_body_limit.go` 只装在匿名白名单路由（setup / user/reset / oauth/state / 各支付 webhook / register / login / login/2fa / login/verify / passkey / epay notify / subscription notify；`<=0` 时不限）；其余在 `GetRequestBody` / 解压中间件层面按 128MB 截断 | 无 | 上一轮写的"默认 32"错了 |

**GAP-020 原文"陷阱"**：请求体匿名判定不能看有没有 `Authorization` 头。上游 `AnonymousRequestBodyLimit` 是**按路由**判匿名，根本不看凭证——本轮也改成这个口径（见 §3）。

## 2. 开源方案（联网检索结果）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| [Hono `cors()`](https://hono.dev/docs/middleware/builtin/cors) / [`csrf()`](https://hono.dev/docs/middleware/builtin/csrf) / [`secureHeaders()`](https://hono.dev/docs/middleware/builtin/secure-headers) | 不采用，借鉴语义 | 项目是手写路由，不是 Hono；但 Hono 的三条结论正好是本轮的设计依据：① `Allow-Credentials: true` 永不配 `*`，函数式 origin 命中才返回具体 origin，否则 `undefined`；② csrf 对 Origin 不匹配返回 403；③ 官方推荐 allowlist + `SameSite=Lax/Strict` |
| [Cloudflare CORS example](https://developers.cloudflare.com/workers/examples/cors-header-proxy/) | 借鉴 | 手写 allowlist 比对 + `Vary: Origin` |
| JS SSRF 生态（检索汇总） | 无单一 Workers 原生包 | Cloudflare 官方建议：自己校验 + 用 DoH 解析后检查 + 手动跟随重定向逐跳校验；`ssrf-req-filter` / `ssrfcheck` 依赖 Node `net/dns`，在 Workers 不可用 |
| `ipaddr.js`（npm 2.5.0，2026-08 发布）/ `private-ip`（3.0.2，2024-01） | 不采用 | 要在 Workers 里用需新增依赖（约束禁止改 `package.json`）；`private-ip` 一年多未更新；自实现解析 + CIDR 约 100 行，已覆盖 `::ffff:` / NAT64 内嵌地址 |
| Cloudflare DoH JSON API（`cloudflare-dns.com/dns-query`） | 采用（可选） | Workers 无 DNS 解析 API；用于 `validateChannelBaseUrl(..., {resolve:true})` 校验域名解析结果 |
| [OWASP CSRF Cheat Sheet「Verifying Origin」](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) | 采用（思路） | Origin → Fetch Metadata → Referer；自定义头作为正向信号 |
| Workers 平台请求体上限（[Platform limits](https://developers.cloudflare.com/workers/platform/limits/)） | 作为兜底参考 | 平台层对 chunked 体在累计超过上限时终止；本轮在 Worker 内先按 512KB 截断 |

## 3. 本轮改动（都在本迭代自有文件内）

### `src/security/ssrf.js`（对齐上游运行期口径）
- 默认值改为 `fetch_setting.defaultFetchSetting`：黑名单模式、`applyIpFilterForDomain=true`。
- 私网表补上 `2001::/23`。
- `domainInList` 修 bug：`*.example.com` 原来不匹配裸域，现按上游 `isDomainListed` 同时匹配裸域。
- 新增"云元数据主机名硬拒"（`metadata.google.internal` 等），即使 `allowPrivateIp=true` 也拒（上游无此条，是额外加固）。
- 保留：URL 内嵌凭证拒绝、反斜杠/空白拒绝、`validateUrlResolved`（DoH）fail-closed。

### `src/security/cookie.js`
- 新增 `resolveSessionCookieSettings(env)`：完全按上游 `InitSessionCookieSettings` 解析 `SESSION_COOKIE_SECURE` / `SESSION_COOKIE_TRUSTED_URL`（true 必配 https origin 列表、通配符/路径/空项报错）。
- `isSecureRequest`：`COOKIE_SECURE` 显式覆盖 > `SESSION_COOKIE_SECURE=true` > localhost 不加 > `X-Forwarded-Proto` / URL 协议判定。

### `src/security/csrf.js`
- 严格模式（`SESSION_COOKIE_SECURE=true`）：Origin 必须存在且为自身 origin / `SESSION_COOKIE_TRUSTED_URL` / CORS 白名单之一，否则 403 `AUTH_ORIGIN_FORBIDDEN`（与上游同 envelope）。
- 兼容模式（默认）：无任何浏览器来源头的请求放行（curl / SDK / 回测），外站 Origin 仍拒。
- 新增自定义头层：带 `new-api-user` 或 `x-csrf-token` 的请求直接放行（跨站页面发不出不预检的自定义头；前端本来就在发 `New-Api-User`）。
- 只作用于 `/api/`，relay 路由不校验（与上游"不得装到 relay 路由"一致）。

### `src/security/body_limit.js`
- 上限改为上游口径：`ANONYMOUS_REQUEST_BODY_LIMIT_KB`（默认 512 KiB）、`MAX_REQUEST_BODY_MB`（默认 128）。
- 新增 `DEFAULT_ANONYMOUS_ROUTES`：逐条复刻上游 `router/api-router.go` 里装了 `AnonymousRequestBodyLimit` 的路由。
- 匿名判定改为**按路由**：白名单路由无论带不带凭证都用 512KB；已**验证**的凭证用全局上限；其余无凭证请求取 `min(匿名, 全局)`。
- **修了一个逻辑 bug**：上一版 `guardBody` 在非白名单匿名请求上直接选 `global`，等于匿名限制形同虚设（单测是在这条路径上漏过的，补测后暴露）。
- 无 `Content-Length` 的匿名请求在 clone 上计量，超过即 413，原请求体仍可读。

### `src/security/index.js`
- 新增 `makeAuthenticator(deps)`：用**真实**的校验判断凭证，缺依赖时 fail-closed。这就是 GAP-020 要求的"不能按有无 Authorization 头判匿名"。判定顺序（第二轮更新）：
  1. `lookupToken(env, key)`（`db.getTokenByKey`）：`Authorization: Bearer` / `x-api-key` / `?key=` 显式凭证，独立成立；
  2. `resolveSession(request, env, {touch:false})`（`src/auth/session.js`）：覆盖 v2 会话登记（撤销、`auth_version` 失效）、v1 旧签名 Cookie；**任何明确结论（包括否定的）都是终局**，绝不回退到签名校验去"复活"被拒绝的会话；签名格式为 `<64位hex>.sig` 的 v2 Cookie 不会被裸签名校验误认；
  3. 解析器抛异常时才回退到 v1 签名校验。
  - 不传 `deps` 时自动惰性加载 `auth/session.js` + `lib.js`；`src/auth/session.js` 只依赖 `lib.js`，无循环。
  - 修正：`resolveSession` 的参数顺序是 `(request, env, opts)`，首轮验证时按 `(env, request)` 调用导致 D1 绑定被误判缺失，已改正并有单测。
- `withSecurity(worker, { authenticate | deps, csrf, body })`：包装失败返回 500 JSON，不让异常穿透。

## 4. 接线方式（需要 `src/index.js` 负责人合入，本轮按约束没有改它）

```js
// src/index.js 顶部：db 已按命名空间导入，只需追加一个 import：
import { withSecurity, makeAuthenticator, validateChannelBaseUrl } from './security/index.js';

// src/index.js:129 —— 把 `export default { fetch..., scheduled... }` 改成：
const worker = { fetch: <原实现>, scheduled: <原实现> };
export default withSecurity(worker, {
  // resolveSession / verifySession 自动加载；只显式传入 API key 的真实查询。
  authenticate: makeAuthenticator({ lookupToken: (env, key) => db.getTokenByKey(env.DB, key) }),
});

// normalizeChannel() 在 index.js:1141 写入 out.base_url；在 POST (:1470 附近)
// 和 PUT 两处 normalizeChannel(body) 调用之后、写库之前加（PUT 只校验请求里带了
// base_url 的情况，未带则沿用库里的旧值）：
//   if (value && value.base_url !== null) {
//     const v = validateChannelBaseUrl(value.base_url, env);
//     if (!v.ok) return fail(`base_url rejected: ${v.reason}`, 400);
//   }
```

交付前建议 `wrangler dev` 打开 `--infer-origin-from-routes false`（或保证 `request.url`/`X-Forwarded-Proto` 真实）；本轮的 CORS 同源判定已用 `Host` 头兜底，不依赖这一点。

部署侧变量（`wrangler.toml` 的 `[vars]` 或 `.dev.vars`，本轮未改）：

| 变量 | 生产建议 | 本地 / 回测 |
| --- | --- | --- |
| `CORS_ALLOWED_ORIGINS` | 只配控制台实际 origin | 不配即可（同源 + 回测无 Origin） |
| `SESSION_COOKIE_SECURE` + `SESSION_COOKIE_TRUSTED_URL` | 建议 `true` + 控制台 origin（开启严格 Origin 校验） | 不设（默认 false，走兼容模式） |
| `COOKIE_SECURE` | 不设（生产经 Cloudflare 时 `request.url` 为 https 或带 `X-Forwarded-Proto: https`，自动加 Secure） | `false`（防 wrangler dev 把 Host/url 改写成线上域名后给 Cookie 加 Secure，Python cookie jar 在 http 下不回传它；8788/8790 验证实例就是这么配的） |
| `SSRF_ALLOW_PRIVATE_IP` | 不设（默认拒私网） | 回测 mock 上游在 `127.0.0.1`，**必须 `true`** |
| `SSRF_ALLOWED_PORTS` | 不设（默认 80/443/8080/8443） | 回测 mock 端口随机，**必��设空** |
| `MAX_REQUEST_BODY_MB` / `ANONYMOUS_REQUEST_BODY_LIMIT_KB` | 不设（128 / 512） | 不设 |

**存量渠道**：SSRF 闸门只在创建/更新时触发；若要追溯，可在 relay 取 `channel.base_url` 处再调一次同步的 `validateChannelBaseUrl`（纯字符串运算、无网络，不增加延迟）。注意不要把 `redirect` 改回 follow——本地 relay 已是 `redirect: 'manual'`。

## 5. 验证结果

### 单元测试
`node tests/test_security.mjs`：**297 条全部通过**（第二轮新增 v2 登记有效/撤销/stale、无 Cookie 时的 `null` 结论、API key 优先等 9 条；上一轮 288 条）（`tests/security/` 无外部依赖；本轮新增：`makeAuthenticator` 真实签名会话、伪造 key 被识别、`withSecurity` 伪造 Authorization 不提高上限、渠道 base_url 闸门、SSE 头不被 `finalizeResponse` 破坏、CSRF 自定义头、上游 `SESSION_COOKIE_*` 解析）。
- 仍未接入 `package.json` 的 `test:unit`（约束禁止改），需接线负责人加：`&& node tests/test_security.mjs`。

### 自动接线端到端（第二轮，8791 隔离实例，`makeAuthenticator({ lookupToken: db.getTokenByKey })`，匿名上限 100 字节）

| 场景 | 结果 |
| --- | --- |
| 无凭证 / 伪造 Bearer / `newapi_session=forged.sig` / v2 形伪造（64 个 a + `.abc`）/ 篡改签名的真实 Cookie | 全部判为匿名（413）✅ |
| 真实登录会话 Cookie / 真实 API key（`Authorization: Bearer`）/ 真实 key（`x-api-key`） | 全部判为已认证（200）✅ |

> 注：最初一次探测被 Workers 的 `Content-Length` 处理方式误导（小请求体不携带声明的长度），改用 6000 字节请求体后又暴露出上面的参数顺序错误；两者都已修正。

### 端到端（临时验证实例，非 8787，第一轮）
为不碰 8787 约束，另起了一个隔离实例：把 `src/index.js` **原样**经 `export default withSecurity(worker)` 包装打包成单文件，`wrangler dev -c tmp/h-sec-test/wrangler.toml --port 8788 --persist-to <D1 快照>`。验证完已停，临时目录将在提交前删除。

| 场景 | 结果 |
| --- | --- |
| `GET /api/pricing`，`Origin: https://evil.com` | 无 `Access-Control-Allow-Origin`、无 credentials ✅ |
| 同源 `Origin: http://127.0.0.1:8788` | 回显 origin + `Allow-Credentials: true` ✅ |
| `GET /v1/models`，外站 Origin | `*`，无 credentials ✅ |
| `OPTIONS` 预检，外站 Origin | 204，无 allow-origin ✅ |
| `POST /api/token/` + 会话 Cookie + 外站 Origin / 仅外站 Referer | 403 `AUTH_ORIGIN_FORBIDDEN` ✅ |
| 同 Origin POST / curl 无来源头 POST | 200 ✅ |
| 登录 600KB（有/无 Content-Length、chunked） | 413 ✅ |
| 非白名单路由匿名 600KB / **伪造 Bearer** 600KB | 全部 413 ✅ |
| Secure Cookie：`X-Forwarded-Proto: https` → `; Secure`；本地 http 不加 | ✅ |
| `validateChannelBaseUrl` 默认口径：私网 v4/v6、`::ffff:127.0.0.1`、`fd00::`、十/十六进制 IP、`localhost`、`intranet`、`metadata.google.internal`、`:22`、内嵌凭证、ftp 全部拒绝；公网 https/8443 放行 | ✅ |

注：隔离实例里 D1 是快照，上游测试桩等不齐，完整回测在该实例上跑不出有效结果（见 §6）。

### 完整回测（8787）
见 §7「回测记录」。

## 6. 发现但不在本轮范围内的问题（未处理，按约束不改已有文件）

0. **回测跨运行状态污染（影响基线可信度）**：回测 MRL 段先把 `ModelRequestRateLimit*` 改成紧配置，靠 `try/finally` 复原。但第 1 条里那个 `hdd` NameError 发生在**另一个**分支，崩溃路径不经过这里的 `finally`，于是 D1 留下 `ModelRequestRateLimitEnabled=true, Count=2`，下一次运行几乎所有 relay 断言都 429（"每 1 分钟最多 2 次请求"）。`cookie` 在 `run()` 内是有定义的（line 386），复原逻辑本身没错——错在崩溃点。本会话已用带会话 Cookie 的管理员请求把四项复原为默认值（`false/0/1000/{}`），没有改 `backtest.py`。

1. **`tests/backtest.py:4093-4108` 是坏的**：channel-health 的两个新断言在 PXR 分支里引用了另一个用例的局部变量 `hdd`，再往前会 `NameError: name 'hdd' is not defined`（另有 `str(hdd` 疑似多余的 `str(`）。回测因此**必然**在约 630/970 处崩溃。这段是并行会话的产物，本会话没有动它（工具提示它 11-23 20:30 被改过），需对应会话修复。
2. 回测中出现 `429 每 1 分钟最多 2 次请求` 的一簇失败，疑似与并行的其它会话或回测自身 `_grp_token` 的重建路径有关；同时也看到 `quota decreased after use :: 50000000 -> 50599982`（额���反而增加）、`兑换码已被使用` 等状态污染现象，说明 seed 与其它会话之间存在交错。
3. ~~本地登录接口没有 Set-Cookie~~ **撤回**：复核 5 次，`POST /api/user/login` 均返回 `Set-Cookie: newapi_session=…`；之前那次是这个检查自身的误读，不是产品问题。
4. 8787 的 wrangler dev 未启用 `--infer-origin-from-routes false`，`request.url` 可能被改写为路由域名；本轮的 CORS 同源判定额外用 `Host` 头兜底，已覆盖这种情况。

## 8. 第二轮（2026-11-24 续）总结

- **改动**：只改了本迭代自有文件 `src/security/index.js`（`makeAuthenticator` 接入 `auth/session.js::resolveSession`、API key 优先、v2 Cookie 不误走签名校验）与 `tests/test_security.mjs`；没有动 `src/index.js`、`package.json`、`backtest.py`。
- **单测**：297/297 通过。
- **端到端**（8791 隔离实例）：真实会话/真实 key 判为已认证，无凭证与 4 类伪造凭证判为匿名，全部符合预期。
- **回测**：第二轮未重跑完整回测——承接第一轮的结论（同快照 base vs wired 逐条零差异），且第二轮改动只在 `src/security/*`（回测实例不走 `withSecurity`），对 8787 基线没有影响；§6 的 `hdd` / OAuth `IndexError` 仍挡在 970/970 之前，需对应会话修复。
- **仍未完成**：`src/index.js` 接线（约束禁止本会话修改），见 §4。

## 7. 回测记录

### 7.1 8787 基线（未接线）

| 运行 | PASS | FAIL | 结局 |
| --- | --- | --- | --- |
| 8787 #1（11-23 夜） | ~630 | 20 | `NameError: hdd` @ backtest.py:4108 |
| 8787 #2（串行） | 323 | 74 | 几乎全是 `ModelRequestRateLimit` 429（上一轮崩溃残留的配置） |
| 8787 #3（复原 MRL 后） | 640 | 10 | PXR / channel-health 段 10 项失败，随后 `NameError: hdd` |

**结论**：8787 当前基线本身跑不到 970/970，卡在别的会话正在写的 PXR/channel-health 测试上，与安全套件无关（8787、8789 都没有 import `src/security/`）。

### 7.2 同快照对照（base 8789 vs wired 8790）

为把"我的接线是否引入回归"和"仓库本身的问题"分开，用**同一份 D1 快照**起了两个实例：

- 8789 = `src/index.js` 原样打包（**未接线**，对照组）
- 8790 = 同一文件加 `export default withSecurity(worker)`，并启用 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`、`COOKIE_SECURE=false`（实验组）

两者串行跑同一份 `tests/backtest.py`，结果见 7.3。

### 7.3 结果

| 实例 | PASS | FAIL | 结局 | 与对照组差异 |
| --- | --- | --- | --- | --- |
| 8789 base（**未接线**） | 425 | 22 | `IndexError` @ backtest.py:2599（OAuth state 段：state 为空字符串时 `state_str[-1]`） | — |
| 8790 wired（**已接线**） | 425 | 22 | 同一行、同一异常 | **0**：`FAIL` 清单 `diff` 为空，PASS/FAIL 顺序逐条相同 |

- 22 个失败全部落在 OAuth / 兑换码段：隔离实例用了简化配置、没带 `GITHUB_OAUTH_MOCK` 等 `.dev.vars`，**对照组一样失败**，不属于接线差异。
- 两个实例都跑不到 PXR/健康检查段（该段被 OAuth 的 `IndexError` 先打断）；§6 第 1 条那个 `hdd` NameError 在 8787 上已单独复现，是仓库里的已知缺陷。
- **结论**：在仓库当前状态下，"接安全套件"与"不接"对回测结果**逐条无差异**。970/970 的完整基线在本会话期间无法复现（原因见 §6.0 / §6.1），需要回测文件负责人修好 OAuth 段和 `hdd` 段后再作为合并门槛。

### 7.4 清理
- 8788 / 8789 / 8790 三个验证实例均已停止；8787 的原 wrangler dev 未重启、未改配置，验证后已确认 200。
- 临时目录 `tmp/h-sec-test/`（约 630MB 的 D1 副本与打包产物）已删除。
- 未改任何已有文件；未 commit。

---

## 9. 2026-11-29 P1 降级项复核：接线已落地、test:unit 补齐

- 对照当前分支头 `50b1081` 实证：`src/index.js:152` 导入 `withSecurity/makeAuthenticator/validateChannelBaseUrl`；`:340` 实际 `export default withSecurity(worker, { authenticate: makeAuthenticator(...) })`；`:1973`（relay 取用 `channel.base_url` 前）与 `:2010`（`normalizeChannel()` 写库前）都调用 `validateChannelBaseUrl`；`src/relay/pipeline.js:27,137` 在每次 relay 上游请求前复核。接线提交 `e812c18` 已是当前 HEAD 的祖先，§4 的“待接线”说明是当时的状态，不再是现状；队列审计的 MISSING 判定基于旧快照。
- 本轮未重复改入口逻辑（避免覆盖并行会话），只把 `tests/test_security.mjs` 加入 `package.json` 的 `test:unit`，并复核 `node tests/test_security.mjs` 297/297 全绿、隔离全新 D1 回测 1004/1004、零回归。上游采用/不采用理由沿用 §1/§2（`QuantumNous/new-api` @ `185e1e5` 逐项核对）。
- 详细审计判定、证据、命令与结果见 `reports/iteration-020-remediation.md`。

GAP-020-DONE
