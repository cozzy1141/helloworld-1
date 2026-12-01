# OA-MCP-AUTH-B-FAILOPEN · MCP 网关鉴权改写为「模型 B + fail-open」（分支-only，未合 main）

- 基线：`stickland1101/one-agent` @ `0198d281daff735029d434b2d50cf78073ef3fb3`（`main`，开工前 `ls-remote` 实测；1567 Pyodide 接线合入后的头）
- 分支：`oa-mcp-auth-b-failopen-20261201`（从 `0198d281` 切出；远端开工前**不存在**，实测 `ls-remote` 无该 ref ⇒ 从头做）
- 代码提交：`dfd7a33`（实现 + 测试）、`8559e77`（`_token` 路由脱开共享 `url` 局部变量，便于与 1541 任意顺序合并）；本报告为第三个提交
- 依据：用户 2026-12-01 12:54 拍板 ⑥ = **模型 B（浏览器直接持鉴权调 server）+ fail-open**；`oa-mcp-auth-gate-20261201 @ 77eced1c`（1528，fail-closed）作为 hunk 位置图与测试骨架来源，**门语义整体改写**
- 性质：分支-only。不合 main、不部署、不改生产默认、不碰 vault、不写任何密钥

---

## 0. 结论（先看这一段）

1. **模型 B 落地**：凭据持有方从「Worker 代持、浏览器不可达」改为「浏览器持有、每请求呈现」。浏览器发 `Authorization: Bearer <token>`；Worker 常数时间校验后，才把允许清单里配置的**上游** `headers` 附加到去上游的请求上。两种令牌都被接受：① 长期静态令牌（`MCP_GATEWAY_TOKEN`）；② `POST /api/mcp/_token` 用长期令牌换来的**短时签名令牌**（默认 300s、上限 3600s、`scope=["mcp:call"]`、可绑 `srv` 服务器 id），HMAC-SHA256(WebCrypto) 签名 + 常数时间比对 + `exp`/`scope`/`srv` 三重校验。
2. **fail-open 的语义（本 lane 的口径，必须让评审看见）**：分三档，任何一档都**不会阻断主流程**——
   - `MCP_GATEWAY_TOKEN` 未配置 ⇒ `open`：完全保留今天的行为（附加上游凭据、200 透传），只多一个 `x-oa-mcp-auth: open` 与日志字段。这是「鉴权基础设施没上」的 degrade。
   - 已配置 + 令牌缺失/过期/签名不符/作用域不符/服务器不匹配 ⇒ `degraded`：请求**照常转发**，但**剥掉**配置里的上游凭据（`buildUpstreamHeaders(..., false)`），响应带 `x-oa-mcp-auth: degraded`。即「fail-open 但绝不 fail-open 到借用网关身份」——这是本轮对 1522 §7 那处「fail-open 会不会等于不修」的直接回答。
   - `MCP_AUTH_MODE=closed`（显式选择）⇒ `denied`：401 `MCP_AUTH_REQUIRED` + `www-authenticate`，上游零字节（1528 的 fail-closed 语义，保留为运维可选，不默认）。
3. **门禁实测**：`tests/run_oa_wave2_p8_backtest.sh` **13/13**（与基线同数，说明 fail-open 让既有「浏览器发 Bearer、上游收配置头」契约原样成立）；新增 `tests/run_oa_mcp_auth_b_20261201.sh` **10/10**；全量 TS 套件 **297/297, 0 fail**（`0198d281` 干净 worktree 基线 **287/287** ⇒ +10 = 新增用例，零回归）；`npm run typecheck:app` **exit 0**；i4 真实 SDK MCP server 联调 **24/24 PASS**。
4. **与 1541 无文本 hunk 重叠（实测，非引述）**：1541 最后改动基行 `:376`，本 lane/1528 的门控 hunk 基行 `:395`，间隔 19 行。但存在**一处语义耦合**（1541 删掉了本 lane 的 `_token` 路由原本会用的 `const url = …`），已在本 lane 侧用 `new URL(request.url).pathname` 内联消除 ⇒ 两分支可任意顺序合并。详见 §5。
5. **main 未动自证**：push 前后 `git ls-remote` 实测 `refs/heads/main = 0198d281…`（§7.1）。

---

## 1. 交付物

| 文件 | 变化 | 说明 |
|---|---|---|
| `worker/src/mcp.ts` | +270 / −5（12 处 hunk，sha256 `9c076203…` → `62c36651…`） | env 契约、CORS、令牌签名/校验、门控、degrade、`POST /api/mcp/_token`、日志 `auth` 字段 |
| `src/mcp/client.ts` | +18 / −0 | `authToken` 选项 + `setAuthToken()`；**浏览器侧**持有并呈递凭据（模型 B 的另一半） |
| `tests/oa_mcp_auth_b_failopen_20261201.test.ts` | 新增 235 行 | B1–B10 用例矩阵 |
| `tests/run_oa_mcp_auth_b_20261201.sh` | 新增 | 与 `run_oa_wave2_p8_backtest.sh` 同构的 tsc→node 编译/运行 harness |
| `reports/oa-mcp-auth-b-failopen-20261201.md` | 新增 | 本报告 |

未触碰：`src/index.js`、`src/app/main.tsx`、`src/ui/Terminal.tsx`（1567 的 Pyodide 三文件）、`worker/src/mcp-entry.ts`、`worker/src/ratelimit.ts`、`wrangler.toml`、`schema.sql`、`package.json`/`package-lock.json`、`OA_SECRET_SOURCE` 相关文件、`eval/**`（i4 跑完已 `git checkout` 还原，未入提交）。

---

## 2. 改动 hunk 清单（行号为**改动后**的 `worker/src/mcp.ts`）

| # | 位置 | 内容 |
|---|---|---|
| H1 | `:68-83` | `McpProxyEnv` 新增 `MCP_GATEWAY_TOKEN`（长期凭据）、`MCP_AUTH_MODE`（`open` 默认 / `closed`）、`MCP_AUTH_TOKEN_TTL_S`（默认 300，夹取 30..3600） |
| H2 | `:108-109` | `McpLogEntry.auth?: string`（`open/ok/degraded/denied`），进 D1 `attrs` JSON |
| H3 | `:167-169` | CORS：`allow-headers` **增加 `authorization`**（浏览器现在要发它，预检必须放行）；`expose-headers` 增加 `x-oa-mcp-auth, www-authenticate` |
| H4 | `:175-331` | 认证原语：`timingSafeEqual`、`bearerToken`（`/^Bearer[ \t]+/i`，RFC 7235 scheme 大小写不敏感）、`toB64url/fromB64url`、`hmacSha256`（WebCrypto，缺 `crypto.subtle` 时返回 `undefined` ⇒ 走 degrade 而非崩溃）、`mintMcpToken`、`verifyMcpToken`、`resolveMcpAuth` |
| H5 | `:438` | `validateTarget()` 的 `urls` 分支不变（仅因上方插入而位移） |
| H6 | `:447`、`:454` | `buildUpstreamHeaders(request, entry, includeConfigured = true)`：degrade 时**跳过** `entry.headers` |
| H7 | `:490` | D1 `attrs` 增加 `auth` |
| H8 | `:529-580` | `POST /api/mcp/_token`：未配置令牌 ⇒ 200 `{auth:"open"}`（fail-open，无令牌可发）；已配置 ⇒ 必须呈递长期令牌，返回 `{auth:"token",token,expires_in,exp,scope}`；`GET` ⇒ 405；无 WebCrypto ⇒ 503 |
| H9 | `:625-653` | 门控（在 `entry` 查表之后、`validateTarget()`/`fetch` **之前**）：`denied` ⇒ 401 + 零上游；`degraded`/`open`/`ok` ⇒ 继续 |
| H10 | `:707` | 上游 `fetch`：按 `authState !== "degraded"` 决定是否附加配置凭据 |
| H11 | `:727` | 响应头 `x-oa-mcp-auth: <open\|ok\|degraded>`（仅凭据型条目） |
| H12 | `:739` | 成功日志带 `auth` |

不变量（逐条写明，测试一一对应）：
- 浏览器传来的 `authorization`/`cookie` **永不**进 `FORWARD_REQUEST_HEADERS`（该白名单未改），上游只可能收到配置里的 `entry.headers`，且 degrade 时一个都不发。
- 令牌值不进响应体、不进日志（日志只记录 `auth` 状态字符串）、不进 D1。
- 401 发生在限流之前 ⇒ 被拒请求不消耗会话桶；`denied` 断言 `calls.length === 0`（零上游字节、零 DNS）。
- 非凭据型条目（无 `headers`）**完全不受门控影响**（三种模式都 200、无 `x-oa-mcp-auth` 头），避免过度收紧。

---

## 3. 行为矩阵（测试 B1–B10 覆盖）

| `entry.headers` | `MCP_GATEWAY_TOKEN` | `MCP_AUTH_MODE` | 浏览器令牌 | 结果 | 上游收到的 `authorization` | 响应头 | 用例 |
|---|---|---|---|---|---|---|---|
| 有 | 未配置 | open（默认） | 任意/无 | **200 放行** | 配置值（今天的行为） | `x-oa-mcp-auth: open` | B1 |
| 有 | 未配置 | closed | 无 | **401** | —（0 次调用） | `www-authenticate` | B2 |
| 有 | 已配置 | open | 静态正确 | **200** | 配置值 | `ok` | B3 |
| 有 | 已配置 | open | 无 | **200（degrade）** | **无** | `degraded` | B4 |
| 有 | 已配置 | open | 错误/过期 | **200（degrade）** | **无** | `degraded` | B5 |
| 有 | 已配置 | closed | 错误 | **401** | —（0 次） | `www-authenticate` | B5 |
| 无 | 任意 | 任意 | 任意 | **200 原样** | 无（本就没有） | 无 `x-oa-mcp-auth` | B6 |
| 有 | 已配置 | open | 短时签名令牌（`srv=[本 id]`） | **200** | 配置值 | `ok` | B7 |
| 有 | 已配置 | open | 短时令牌（过期/绑别的 server/别密钥签） | **200（degrade）** | **无** | `degraded` | B7 |
| — | 未配置 | open | `POST /api/mcp/_token` | 200 `{auth:"open",token:null}` | — | — | B8 |
| — | 已配置 | 任意 | 错/无令牌调 `_token` | 401 | — | `www-authenticate` | B8 |
| — | 已配置 | 任意 | 长期令牌调 `_token` | 200 短时令牌（`expires_in` 服从 `MCP_AUTH_TOKEN_TTL_S`，夹取） | — | — | B8 |
| — | 任意 | 任意 | `OPTIONS` | 204，`allow-headers` 含 `authorization` | 0 | — | B10 |

令牌格式（实现级，供评审核对）：`oa1.<b64url(JSON{exp,scope,srv?})>.<b64url(HMAC-SHA256(secret, "oa1.<b64url>"))>`；校验顺序 = 前缀/段数 → 签名（常数时间）→ `exp > now` → `scope` 含 `mcp:call` → `srv` 命中。签名密钥就是 `MCP_GATEWAY_TOKEN`，**不新增密钥**。

---

## 4. fail-open 的风险面与缓解（本轮必须写清的部分）

| # | 风险 | 现状/量化 | 缓解（本分支已做 / 建议） |
|---|---|---|---|
| R1 | **下发到浏览器的令牌不是秘密**（页面 JS、开发者工具、扩展都能读；模型 B 的固有代价） | 本实现把它限定为「短时 + 限权」：默认 300s、上限 3600s、`scope=["mcp:call"]`、可绑单个/多个 `srv` | ① 只发短时签名令牌（`POST /api/mcp/_token`），**不要把长期 `MCP_GATEWAY_TOKEN` 放进 bundle**；② 长期令牌由运维在运行时录入（同 vault 里 provider key 的范式），不进源码/构建产物；③ 令牌不落日志、不落 D1、不进报告（用例断言） |
| R2 | **fail-open 的 degrade 会被当成「鉴权已生效」**（最危险的口径风险） | degrade 时**剥掉**上游凭据，所以匿名方无法借网关身份；但它仍可把网关当**匿名代理**打到该 MCP 端点（今天本来就是这样） | ① 响应带 `x-oa-mcp-auth: degraded`，前端可据此提示「需网关凭据」；② 需要硬保证时设 `MCP_AUTH_MODE=closed`（401，零上游），无需改代码；③ 部署门禁建议：启用带 `headers` 条目时同时置 `closed` 或确认令牌已下发 |
| R3 | **未配置令牌 = 完全开放**（`open`） | 与今天线上行为逐字相同（这正是 owner 选 fail-open 的目的：不阻断主流程） | 日志/D1 每条凭据型调用都带 `auth=open`，可在 `wrangler tail` 或 `logs` 表按 `attrs.auth` 统计暴露面；上线顺序建议：先 `MCP_GATEWAY_TOKEN` + `closed`，再写入带 `headers` 的清单 |
| R4 | **HMAC 依赖 WebCrypto**；运行时缺 `crypto.subtle`（极老运行时/非标准 embedding） | 缺能力 ⇒ 签名失败 ⇒ degrade（不 500、不阻断） | 明确降级方向是「保守」（不附加凭据）；`_token` 返回 503 `MCP_AUTH_UNAVAILABLE`，运维可见 |
| R5 | 令牌经 `Authorization` 头发送，可能被中间代理/日志记录 | 无 TLS 终止层证据（仓库侧不可见） | 仅同源 https 使用；`cache-control: no-store` 已有；不要把令牌放 query（本轮未提供该形式） |
| R6 | 时间窗：`exp` 依赖 Worker 时钟 | Cloudflare 时钟受控；测试里用注入 `now` 覆盖 | 已用 `deps.now ?? Date.now` 作为校验时刻（同一请求内一致） |

> 与 1528 的**有意差异**：1528 的 A4 断言「令牌未配置 ⇒ 401（fail-closed）」。本轮按拍板把默认改为 fail-open：未配置 ⇒ `open`（放行）；**只有**显式 `MCP_AUTH_MODE=closed` 才回到 401。这条差异不是回退实现，是 owner 语义变更，测试 B1/B2 把它钉死。

---

## 5. 与 1528 / 1541 的 hunk 关系（实测命令与结果）

### 5.1 基线漂移核对

`git diff --stat 1d81a8c 0198d281 -- worker/src/mcp.ts tests/oa_wave2_p8_backtest.test.ts tests/fixtures/i4-integration/harness.ts wrangler.toml` → **无输出**（四文件逐字未变）；该区间只改了 `src/index.js`（+3/−1）、`src/app/main.tsx`（+33/−2）、`src/ui/Terminal.tsx`（+9/−1）。因此 1528 在 `mcp.ts`/P8 测试里的 hunk 行号对新头**仍然有效**，本 lane 直接以 1528 的 hunk 位置图为底改写，未发生位移。

### 5.2 与 1528（`77eced1c`）

1528 的 4 处 hunk（基行）：`+68`（env）、`+157`（CORS）、`+285`（3 个函数）、`+432`（401 块，基 `:395` 插入）。本 lane 复用其位置：env / CORS / 函数区 / 门控块一一对应，但**语义全部按模型 B + fail-open 重写**（401 块仅在 `closed` 模式可达；默认走 degrade）。1528 的 fail-closed 测试（A1–A7）未被沿用，替换为 B1–B10。

### 5.3 与 1541（`26e27e58`，Patch A/B）——实测重叠

```
1541 hunks（基 `1d81a8c`）：  :20 / :22 / :25（文件头注释）、:346-347（删 2）、:352-356（5→1）、:374（1→2）、:376（1）
本 lane hunks（基 `0198d281` = 该文件与 `1d81a8c` 同）：:67-68 / :91 / :149-150 / :155 / :262 / :271 / :313 / :351 / :395 / :449 / :468 / :479
交集：∅      最近两点：1541 末改动基 :376 ↔ 本 lane 门控基 :395（间隔 19 行）
```

- **文本 hunk 无重叠**，与 1541 报告 §3 的说法**一致**（其「1528 最小 hunk 起点 `:395`、本 lane 最后改动 `:376`」实测成立）。因此**无需停下来报冲突**，也未强行合并：本分支**不包含** 1541 的 Patch A/B（`_servers` 诊断端点、403 体回显仍按 `0198d281` 原样），两者正交、可任意顺序合入。
- **一处语义耦合（本 lane 已解决，须写进合并说明）**：1541 的 Patch B 会删掉 `const url = new URL(request.url)`（基 `:346-347`，因为 `_servers` 分支是其唯一使用者）。本 lane 的 `_token` 路由最初复用了这个 `url`；已在 `8559e77` 改为 `new URL(request.url).pathname` 内联 ⇒ 1541 先合/后合都不会让 `_token` 编译失败或行为改变。
- 语义叠加后的最终行为（若两分支都合）：403 体收窄至 `{code,error}`、无匿名诊断端点、凭据型条目走模型 B 门控 + fail-open degrade。三者无冲突。

---

## 6. 门禁实测（同一台机、同一 `node_modules`，`node v22`）

| 命令 | 基线（`0198d281` 干净 worktree） | 本分支（`8559e77`） | 判定 |
|---|---|---|---|
| `bash tests/run_oa_wave2_p8_backtest.sh` | 13 tests / 13 pass | **13 / 13 / 0 fail** | ✅ 契约不变（fail-open 的收益） |
| `bash tests/run_oa_mcp_auth_b_20261201.sh` | —（新增） | **10 / 10 / 0 fail** | ✅ 模型 B + fail-open 矩阵 |
| `bash tests/run_oa_wave3_full_suite.sh`（全量 TS） | **287 / 287 / 0 fail / EXIT=0** | **297 / 297 / 0 fail / EXIT=0** | ✅ +10 = 新增用例，零回归 |
| `npm run typecheck:app` | exit 0 | **exit 0** | ✅ |
| `bash tests/fixtures/i4-integration/run.sh`（真实 `@modelcontextprotocol/sdk` server） | 24/24（1528 时点记录；本轮未重跑基线） | **24 checks / 24 PASS / 0 fail**（evidence summary `{"passed":24,"failed":0}`） | ✅ 相邻联调不回归 |

> 全量基线是在 `git worktree add --detach /tmp/authb-base 0198d281` + 软链 `node_modules` 后实跑的，不是引述历史数字。
> 仓库没有 `npm run test:unit`（`package.json` 只有 `typecheck:app` / `build:wave3`），单测入口是 `tests/run_oa_wave*.sh`，故以「全量套件 + P8 套件 + 新增套件 + typecheck」作等价门禁，并附 i4 真实联调。
> i4 需要 root 改 `/etc/hosts` 加 `i4-mcp-fixture.test → 127.0.0.1`（harness 自行完成），`eval/i4-integration-evidence.json` 被覆写后已 `git checkout` 还原，未进提交（`git status --porcelain` 干净）。

---

## 7. 边界与自证

| 约束 | 自证 |
|---|---|
| 不合 main | 仅 `git push origin oa-mcp-auth-b-failopen-20261201`；`refs/heads/main` push 前后实测均 `0198d281…`（§7.1） |
| 从新头切分支 | `git worktree` 基线 = `0198d281`；`git merge-base --is-ancestor 0198d281 HEAD` 成立 |
| 不改 `OA_SECRET_SOURCE` 默认值 | `git diff 0198d281 HEAD` 中零命中该符号（默认仍 `env`） |
| 不删入口 | `/api/mcp/<id>`、`?server=`、POST/GET/DELETE、`_servers`（保持原样，归 1541）、`routeMcpProxy` 全部保留；新增 `POST /api/mcp/_token` |
| 不改生产默认 | 无 `wrangler.toml` / `[vars]` / binding 改动；`MCP_AUTH_MODE` 默认 `open` 是**新增** env 的默认值，不改变既有 env 取值 |
| 令牌不入库/报告/测试 | 测试与报告只用占位符 `placeholder-long-term-token-not-a-real-secret`；无真实值 |
| 不 force-push | 新分支首次推送 + 两个后续普通提交，无 `--force` |

### 7.1 push 后实测

```
$ git ls-remote origin refs/heads/main refs/heads/oa-mcp-auth-b-failopen-20261201
0198d281daff735029d434b2d50cf78073ef3fb3	refs/heads/main
dfd7a33226d472f360947f7f8ab8b92ecb17157f	refs/heads/oa-mcp-auth-b-failopen-20261201
```

（`dfd7a33` 为代码提交；其后 `8559e77` 与本报告提交使分支头前进，`refs/heads/main` 不变。）

---

## 8. CANNOT-TELL（诚实清单）

1. **线上是否已配置 `MCP_SERVERS` / `MCP_GATEWAY_TOKEN`**：仓库无 binding 声明，Dashboard 可改；本 lane 未做任何线上请求（不部署、不读 secret），无法确认。未配置时的线上行为 = `open`（今天的行为）。
2. **浏览器侧真实令牌获取链路**：本 lane 只落地「客户端会发 + Worker 会校验」两半；把「运维录入长期令牌 → 调 `_token` → 注入 `McpClient.authToken`」接到设置 UI 属 UI lane，本轮未接线（`src/app/mcp-registry.ts` 仍以无令牌方式构造 client，行为 = 匿名/降级）。因此**真实浏览器 UX 未联调**。
3. **短时令牌是否真能降低泄露影响**：只能降低「单次泄露的可用时长与作用域」；同一页面内被 XSS/扩展读取的令牌在 TTL 内仍可用。真正的用户级认证（Cloudflare Access / 登录会话）需另立 lane。
4. **`timingSafeEqual` 的绝对时间安全**：JS 无严格常数时间保证；方法与 `src/log-api.js` 同构，属「不比现状更弱」。
5. **`degraded` 对既有 UI 的影响**：`McpHttpError`/`serverConfig` 只读 `code`，不读 `x-oa-mcp-auth`；degrade 时不产生错误码，UI 今天不会提示「已降级」，只能靠响应头（尚未被 UI 消费）。这是**已知缺口**，建议随 UI lane 补。
6. **i4 基线 24/24 是 1528 时点的记录**：本轮只在改后跑了 24/24，未在 `0198d281` 干净树上重跑 i4（P8/全量已双重兜底）。
7. **`_token` 路由与 1541 Patch B 的交互**只在源码层推演（1541 未合入本分支），未做真实三方合并演练；如需，建议由合并方在 `--no-commit` 合并后跑一次 §6 全套。

OA-MCP-AUTH-B-FAILOPEN-DONE
