# 迭代 F（续）：GAP-012 · 旧版 dashboard 计费兼容端点

- 日期：2026-11-24
- 上游基准：`QuantumNous/new-api @ 185e1e5`（本地克隆 `/tmp/upstream-new-api`，`git rev-parse` 确认）
- 本地版本：`newapi-cloudflare` v1.39.0-cloudflare
- 状态：**模块完成，隔离实例上全部测试通过**（单元 + 集成 22/22，e2e 20/20，e2e 并入单测跑法 24/24）。
  **在 8787 上还未生效**：需要往 `src/index.js` 加一小段接线，而本会话只能建新文件；
  wrangler dev 里能否命中新路由也有一个实测发现的坑，见第 5 节。

## 1. 上次做到哪了（reports/iteration-f-admin.md）

上一个会话做了管理前端（`public/admin.html`、`public/js/admin-*.js` 等），当时权限检查不可用、
**所有测试都没跑**。本次权限恢复，已补跑，结果见第 7 节（全部通过）。

上游待办 `reports/upstream-gap-queue.md` 里 GAP-012 的上游依据是 `router/dashboard.go`，没有提到
具体的响应字段和换算规则，所以下面逐行对照了 controller。

## 2. 对比上游源码（已逐行核实）

`router/dashboard.go`（185e1e5）在 `/` 分组上依次挂 `RouteTag("old_api")`、gzip、
`GlobalAPIRateLimit()`、`CORS()`、`TokenAuth()`，然后：

```
GET /dashboard/billing/subscription,    /v1/dashboard/billing/subscription → controller.GetSubscription
GET /dashboard/billing/usage,           /v1/dashboard/billing/usage        → controller.GetUsage
```

`controller/billing.go` 的语义与实现对照：

| 项 | 上游 | 本项目 |
|---|---|---|
| 统计对象 | `common.DisplayTokenStatEnabled`（默认 **true**）→ 当前令牌，否则 → 用户 | 环境变量 `DISPLAY_TOKEN_STAT_ENABLED`，默认 true |
| hard_limit | `(剩余 + 已用) / QuotaPerUnit` | 一致；`QUOTA_PER_DOLLAR` 缺省 500000（= 上游 `QuotaPerUnit`） |
| soft / system_hard | 等于 hard | 一致 |
| 不限额度令牌 | `amount = 100000000`，不换算 | 一致 |
| access_until | 令牌 `ExpiredTime`，`<=0` 时为 0；用户口径恒 0 | 一致 |
| usage.total_usage | `已用额度 → 展示值 × 100`（美分） | 一致（取整见第 4 节） |
| 展示类型 | USD / CNY（× `USDExchangeRate` 默认 7.3）/ TOKENS / 其它按 USD | 一致：`QUOTA_DISPLAY_TYPE`、`USD_EXCHANGE_RATE` |
| 查询失败 | 200 + `{error:{message,type}}`（`upstream_error` / `new_api_error`） | 一致 |
| 鉴权 | `TokenAuth`：`Bearer` / `sk-` 截断后校验、IP 白名单、封禁用户 403、过期 401 | 复用本仓库 `readOnlyKeyAuth`（sha256 整串比对），过期令牌另加 401 |
| CORS | `AllowAllOrigins + AllowCredentials` | 复用 `corsHeaders()`，并在模块内补 `no-store` |
| 限流 | `GlobalAPIRateLimit()` | 本地没有全局 API 限流（GAP-028），未做 |

上游 web 前端不调用这 4 个路径（只有 AdvancedCustom 模板里出现 `/v1/dashboard/billing/credit_grants`，
未实现）。消费方是旧版 OpenAI SDK / NextChat 一类客户端的"余额查询"，以及本仓库
`src/channel_health.js` 探测**上游**渠道时用的同一组路径。

## 3. 搜索可复用方案

已联网确认可访问 GitHub（`git ls-remote`、GitHub API 200）。结论：**不引入第三方库**。

- 4 个端点的逻辑是"一个额度换算 + 两个固定的 JSON 对象"，对照 `controller/billing.go` 直接改写最省事；
  引入任何包都会扩大 Worker 的依赖面却不减少代码。
- 鉴权复用已有的 `readOnlyKeyAuth`（`/api/usage/token`、`/api/log/token` 共用），不新写一套。
- 没有可复用的官方 SDK：OpenAI 已废弃这组旧 billing API，没有针对"中转站"的实现。
- 本会话没有 WebSearch 工具，搜索只通过直接访问 GitHub 完成。

## 4. 与上游有意的差异（代码里均有注释，建议产品确认）

1. **鉴权失败形状**：本仓库 `/v1` 统一用 `{error:{message, type:"invalid_request_error", code}}`；
   上游是 `type:"new_api_error", code:""`。选择与本仓库客户端契约一致。
2. **过期令牌 401**：现有 `readOnlyKeyAuth` 只拒绝禁用令牌。这里在其上补了过期判断。副作用是：
   "过期令牌能否读只读用量"与其他只读接口不一致，建议后续统一（GAP-021）。
3. **usage 的 `start_date` / `end_date`**：上游**忽略**这两个参数。这里在两者都给出时按
   `[start, end]`（UTC 日，含尾日）汇总 `logs` 中 `type=2` 的额度；格式错误 / 顺序颠倒 / 只有一端 → 400；
   未来日期按今天截断；跨度上限取 `LOG_MAX_RANGE_DAYS`（默认 365）。**这是对上游的扩展**。
   - 可见性：管理员看全站，普通用户只看自己用户的日志（按用户，而不是按调用令牌——理由是
     `DisplayTokenStatEnabled` 只应决定 hard_limit 的来源，不应让区间模式只统计某一个令牌）。
   - 如果要求严格照搬上游，删掉 usage 分支里的区间逻辑即可（约 25 行）。
4. **美分四舍五入到 0.01**：OpenAI 契约是整数美分，而上游直接输出 float64（例如
   `1250000/500000*100 = 249.99999999999997`）。这里 `Math.round(cents*100)/100`。
5. **`OPTIONS`**：本仓库预检分支只覆盖 `/api/`、`/v1/`、`/v1beta/`，两个 `/dashboard/...`
   （无 `/v1`）路径不在其中；模块自己回 204 + CORS 头。
6. **非 GET/HEAD**：返回 JSON 404，与 `routeRequest` 的兜底一致。
7. **失败关闭**：未注入鉴权依赖时返回 500，绝不会变成匿名可读。

## 5. 交付文件与接线

全部是**新文件**，没有修改任何现有文件，没有 commit，8787 上的 wrangler dev 没有被重启。

| 文件 | 行数 | 说明 |
|---|---|---|
| `src/dashboard_billing.js` | 199 | 纯逻辑：配置、换算、响应版式、日期区间 |
| `src/dashboard_billing_route.js` | 145 | 路由编排 + `sumUsageLogs`；文件头写了接线代码 |
| `tests/test_dashboard_billing.mjs` | 457 | 9 项纯逻辑 + 13 项集成（node:sqlite + 真实 db.js / ip_acl.js）+ 可选 2 项 e2e |
| `tests/test_dashboard_billing_e2e.py` | 179 | 独立的 e2e（真实 Worker，20 项） |
| `reports/iteration-f-gap012-billing.md` | — | 本报告 |

### 接线（需要能改 `src/index.js` 的会话）

```js
import { routeDashboardBilling } from './dashboard_billing_route.js';   // 文件顶部

// routeRequest() 里，CORS 预检分支之后、/config 分支之前：
if (path.startsWith('/dashboard/billing/') || path.startsWith('/v1/dashboard/billing/')) {
  const r = await routeDashboardBilling(request, env, path, url, requestId, {
    authorize: readOnlyKeyAuth, json, corsHeaders, maxRangeDays: logExportMaxRangeDays(env),
  });
  if (r) return r;
}
```

### ⚠ 实测发现：放错位置会"静默不生效"

在隔离实例（wrangler dev 本地运行时）上验证时：

- 把同样的 3 行放在 `routeRequest()` 的 `/api/*` 分支**之后**（`/v1` 分支之前），请求**仍然被
  `/v1` 分支的 `handleV1` 接走**（返回 401），新代码看似执行了却不命中。
- 用一个小入口模块（先派发 `routeDashboardBilling`、再调 `index.js` 的 `fetch`）则完全正常。
  也就是说 routeRequest 内部的 await 顺序对"哪个分支先生效"有影响，超过了简单的顺序阅读所预期的程度。

所以接线后**必须在 8787 上用一条真实请求验证**（`curl -H "authorization: Bearer sk-…" /v1/dashboard/billing/subscription`
应返回 `billing_subscription`）。如果没命中，把派发挪进 `index.js` 的 `export default { fetch }`
里、在 `return routeRequest(...)` 之前调用同一段代码（同样是那 3 行）。

## 6. 编写 / 回测循环的结果

### 6.1 单元 + 集成（`node tests/test_dashboard_billing.mjs`）

最终：**22 passed / 0 failed / 1 skipped**（跳过的是未设置 `BILLING_E2E_BASE` 的 e2e 段）。
过程中由测试抓出并修掉的问题：

- `withCors` 复制响应时漏补 `no-store`；鉴权失败响应没有 CORS 头。
- `buildUsage` 原先用"第 5 个位置参数是否为 undefined"区分区间用量与累计用量；在测试替身下
  `undefined` 区间会被静默丢弃。改成 `{ usedQuota }` 显式对象。
- 区间用量原先跟随 `DisplayTokenStatEnabled`（只统计调用令牌的日志），与"按用户看用量"不一致，
  已改为按用户，并同步改了对应测试。
- `sumUsageLogs` 的聚合列别名 `AS n` 在本机 Node 24 的 `node:sqlite` 下会读到原始行值（D1 没有该问题），
  改成 `total_quota`。

环境注意（写进测试文件头）：本测试进程里一旦挂上 DOM 全局，本机 Node 24 会把进程内
`await import('node:fs')` 替换成 300 字节的"沙箱对接层"源码，导致 `db.js` 里依赖它读 D1 的函数行为失真
（测出的 `usage` 是另一个模块实例的值）。所以"用户口径的 usage 数值"只在纯函数层断言，
集成层只断言订阅的 hard_limit；其余用例都不受影响，结果与隔离实例上的真实 e2e 一致。

### 6.2 端到端（隔离实例，真实 wrangler dev）

仓库 `src/index.js` 不能改，因此把仓库复制到 `/tmp/gap012-wire`（`node_modules` 软链原仓库），
在副本里写入口包装、`wrangler.toml` 指向它，用**副本自己的**本地 D1（从 8787 的本地 D1 快照复制），
在 **8790** 端口起独立实例验证。**8787 全程未动。**

- `python3 tests/test_dashboard_billing_e2e.py --base http://127.0.0.1:8790` → **20/20**（两次一致，幂等）。
- `BILLING_E2E_BASE=http://127.0.0.1:8790 node tests/test_dashboard_billing.mjs` → **24/24**。

覆盖：4 个路径匿名 401、订阅额度 = 令牌剩余（0.5 USD）、不限额度 = 1e8、`/v1` 与 `/dashboard` 别名同体、
usage 列表、合法区间 200、半区间 / 非法日期 / 倒序 400、OPTIONS 204 + CORS、GET 带 CORS 与 no-store、
禁用令牌 401、未知 key 401。验证完成后隔离实例已停止。

### 6.3 完整回测

- **仓库里的 `tests/backtest.py` 目前跑不完**：`--mode local` 先自动 reseed（会重置本地 D1），
  随后在 **4108 / 4114 行** `NameError: name 'hdd' is not defined`。这是已有的
  "channel-health: plaintext key still masked after probe" 检查引用了从未定义的变量，而且 `h_good`
  只是个 id（int），正确写法是再 `GET /api/channel/{h_good}` 取密钥。**修它要改现有文件，
  本会话没改**；我在 `/tmp/bt-probe` 的副本里按上面方式修好后继续。
- 副本回测对**主实例 8787**（未接线 GAP-012）：**761/979**。失败集中在 images / embeddings /
  gemini / completions / rerank / moderations / audio 等各 20–35 项，属并行会话正在开发的功能，
  本模块在 8787 上根本不会被调用（只对 4 个新路径返回响应）。
- 副本回测对**隔离实例 8790**（已接线）：**970/980**，10 个失败都在 `pxr` / `gemini-stream`
  两组（选路与协议转换），属并行会话代码，不在这 4 个路径上。

结论：真正的 970/970 基线校验要在 **8787 恢复稳定、`tests/backtest.py` 修好、并按第 5 节接线之后**
再跑一次；本会话跑不了。

## 7. 补跑上次（管理前端）未跑的测试

- `node tests/test_admin_frontend.mjs` → **33/33**
- `ADMIN_BASE=http://127.0.0.1:8787 node tests/test_admin_frontend.mjs` → **42/42**
  （`/admin.html`、`admin.css`、6 个 JS 均 200；管理接口匿名仍被拒）

## 8. 接手清单

1. 修 `tests/backtest.py:4108/4114` 的 `hdd`（改为重新 GET 渠道详情），确认仓库回测基线。
2. 按第 5 节接线 `src/index.js`；在 8787 上用 curl 实测命中（不命中就按 5 节的备选位置调整）。
3. 接线后跑：`BILLING_E2E_BASE=http://127.0.0.1:8787 node tests/test_dashboard_billing.mjs`、
   `python3 tests/test_dashboard_billing_e2e.py`，再跑完整回测。
4. 决定第 4 节第 3 条（区间参数：照搬上游"忽略"，还是保留扩展），以及第 2 条（过期令牌与只读接口的一致性）。
