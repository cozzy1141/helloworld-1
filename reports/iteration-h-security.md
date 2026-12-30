# 迭代 H 执行报告 — 安全加固（CORS / Cookie / CSRF / SSRF / 请求体限制）

- 日期：2026-11-23
- 对标上游：QuantumNous/new-api @ `185e1e5`
- 状态：**已被 `reports/iteration-h-gap020-wiring.md` 取代**（后续会话已核对上游 185e1e5、联网搜索开源方案、单测 288/288、端到端与对照回测；本文第 1、2、5 节多处结论已更正）。本文保留作历史记录。

## 0. 必读：本轮被阻塞的部分

本会话的权限模式拦截了 Bash、WebFetch、WebSearch 和 codeg-mcp 工具（只有 Read / Write / Edit 可用）。恢复连接后再次尝试，仍然被同一拦截挡住（codeg-mcp 也已断开）。因此：

| 工作流要求 | 实际情况 |
| --- | --- |
| 读上游 `185e1e5` 源码 | **未做到**。无法抓取。第 1 节的上游描述来自我对上游代码的既有记忆，未在该 commit 上核对 |
| 上网搜索开源方案 | **未做到**。第 2 节是凭既有知识的评估，不是搜索结果 |
| 跑自己的测试 | **未运行**。`tests/test_security.mjs` 一次都没有执行过 |
| 跑完整回测（基线 970/970） | **未运行**。新文件没有被任何现有文件 import，逻辑上不会影响回测，但这一点没有实测 |

遵守的硬约束：只新增了下列文件，没有修改任何已存在文件，没有 commit，没有启动 wrangler。

## 1. 与上游的对比（凭记忆，待核对）

| 项目 | 上游 new-api（记忆） | 本地迭代前 | 本轮处理 |
| --- | --- | --- | --- |
| CORS | `middleware/cors.go` 用 gin-contrib/cors，`AllowAllOrigins` + `AllowCredentials`，上游自身也是宽松配置 | `src/lib.js:192` 反射任意 Origin + `allow-credentials: true`；无 Origin 时是 `*` + credentials | 这里比上游更严：白名单 Origin |
| 会话 Cookie | gin-contrib/sessions，`HttpOnly`，`Secure: false`，`SameSite=Strict` | `src/lib.js:167` `HttpOnly; SameSite=Lax`，无 `Secure` | HTTPS 请求自动加 `Secure` |
| CSRF | 无 Origin 校验；靠 `SameSite=Strict` 加 `New-Api-User` 自定义头与会话 uid 比对 | 仅 `SameSite=Lax` | Origin → Sec-Fetch-Site → Referer 校验 |
| SSRF | `common/ssrf_protection.go` + `fetch_setting`：私网 IP 拦截、域名/IP 黑白名单（CIDR）、端口白名单（含区间，默认 80/443/8080/8443）、可选对域名解析结果应用 IP 过滤 | `src/index.js:1139` 只做长度截断和去尾斜杠 | 按上游字段语义移植 |
| 请求体上限 | `MAX_REQUEST_BODY_MB` 全局上限（默认值我记得是 32，不确定） | 只有个别 relay 路径检查上游响应的 `content-length` | 匿名 64 KiB，带凭证 `MAX_REQUEST_BODY_MB`（默认 32） |

## 2. 开源方案评估（未联网搜索，凭既有知识）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| Hono `cors` / `csrf` / `secure-headers` 中间件 | 不采用 | 项目是手写路由，不是 Hono；且不能改 `package.json` |
| itty-router `cors()` | 不采用 | 同上，需要新依赖 |
| `ssrf-req-filter`、`request-filtering-agent` | 不采用 | 依赖 Node `http.Agent` / `net`，Workers 运行时没有 |
| `ipaddr.js` | 不采用 | 可用于 Workers，但要新增依赖；改为约 100 行自实现的 IPv4/IPv6/CIDR 解析 |
| OWASP CSRF Cheat Sheet「Verifying Origin with Standard Headers」 | 采用（思路） | `csrf.js` 按其 Origin/Referer 校验顺序实现，并加上 Fetch Metadata |
| Cloudflare DoH JSON API（`cloudflare-dns.com/dns-query`） | 采用（可选） | Workers 没有 DNS API，用它做域名解析结果的私网检查 |

## 3. 新增文件

- `src/security/cors.js` — 白名单 CORS。同源或在 `CORS_ALLOWED_ORIGINS`（逗号分隔，支持 `https://*.example.com`）内：回显 Origin + credentials。其他 Origin：`/v1`、`/v1beta` 返回 `*` 且不带 credentials（中转靠 API key，不靠 Cookie）；`/api/*` 不返回 allow-origin。`*` 永不与 credentials 同时出现。
- `src/security/cookie.js` — HTTPS 请求给所有 `Set-Cookie` 追加 `Secure`；`Host` 是 localhost/127.0.0.1 时不加；`COOKIE_SECURE=true|false` 可强制。
- `src/security/csrf.js` — 对 `/api/` 下的非 GET/HEAD/OPTIONS 请求校验来源；带 `Authorization` / `x-api-key` / `x-goog-api-key` 的请求豁免；三个浏览器头都没有的请求（curl、SDK、回测脚本、webhook）放行。
- `src/security/ssrf.js` — `validateUrl`（同步）和 `validateUrlResolved`（DoH 解析后再查）。拦截非 http(s)、URL 内嵌凭证、私网/保留 IPv4 和 IPv6（含 `::ffff:`、NAT64 内嵌地址）、`localhost` / `*.internal` / 单标签主机名、非白名单端口；支持域名和 IP 黑白名单。
- `src/security/body_limit.js` — 匿名请求 `ANON_MAX_BODY_BYTES`（默认 65536），超限 413；没有 `Content-Length` 的匿名请求在 clone 上计量，原请求体仍可读。
- `src/security/index.js` — `withSecurity(worker)` 包装器、`guardRequest`、`finalizeResponse`、`validateChannelBaseUrl`。
- `tests/test_security.mjs` — 约 230 条断言（`node tests/test_security.mjs`），**未运行**。

## 4. 接线（需要 `src/index.js` 的负责人来做，本轮按约束没有动）

在接线之前，以上五个问题在线上**一个都没有真正修复**。

1. `src/index.js` 入口：`import { withSecurity } from './security/index.js'`，把默认导出改为 `export default withSecurity({ fetch, scheduled })`。CORS、Cookie、CSRF、请求体限制由这一处生效。
2. `src/index.js:1139` 渠道 `base_url` 写入处：`const v = validateChannelBaseUrl(out.base_url, env); if (!v.ok) return fail(v.reason)`。
3. 本地开发变量（`.dev.vars`），否则回测会回归：
   - `SSRF_ALLOW_PRIVATE_IP=true` 和 `SSRF_ALLOWED_PORTS=`（空）——回测的 mock 上游很可能在 `127.0.0.1` 的非标准端口上。
   - `COOKIE_SECURE=false`——如果 wrangler dev 把 `Host` / `request.url` 改写成线上域名，Cookie 会被加上 `Secure`，Python cookie jar 在 http 下不会回传它。
4. 线上 `wrangler.toml`：如有跨域前端，设置 `CORS_ALLOWED_ORIGINS`；不设则只允许同源。

## 5. 已知风险与未决项

- **回测断言未核对**：我没能检索 `tests/backtest.py` 里对 `access-control-allow-origin` / `allow-credentials` 的断言。如果有断言要求「任意 Origin 被回显」或「credentials 恒为 true」，接线后会失败，需要改断言（那正是本迭代要去掉的行为）。
- **请求体限制可被伪造头绕过**：默认按「是否带凭证头」区分匿名，随便带一个 `Authorization` 就能拿到 32 MB 上限。要严格区分，需在接线时给 `withSecurity` 传 `body.isAuthenticated`（用现有的 `verifySession` / key 查询）。
- **32 MB 默认上限**可能小于现有图片/音频上传的实际需要，接线前请确认。
- **DNS rebinding 无法完全封死**：Workers 的 `fetch` 不能钉住解析出的 IP，`validateUrlResolved` 只在保存渠道时检查一次。上游 fetch 需继续保持 `redirect: 'manual'`。
- **存量渠道**：SSRF 校验只在创建/更新时触发，库里已有的私网 `base_url` 不会被追溯拦截；可在 relay 取 `channel.base_url` 时再同步调用一次 `validateUrl`。
- CSRF 对 `Sec-Fetch-Site: same-site`（兄弟子域）一律拒绝；如果控制台部署在兄弟子域，需把它加进 `CORS_ALLOWED_ORIGINS`（带 Origin 头时走白名单分支）。

## 6. 恢复权限后的下一步

1. `node tests/test_security.mjs`，修到全绿。
2. 抓取上游 `middleware/cors.go`、`common/ssrf_protection.go`、`setting/system_setting/fetch_setting.go`、会话初始化与请求体限制中间件，核对第 1 节。
3. 联网搜索补全第 2 节。
4. 接线后跑 `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787`，确认 970/970。
