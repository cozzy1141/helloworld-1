# newapi · SSRF R6 修复（probeChannel / queryChannelBalance 解析后校验）

- 执行 lane：Colab 租约（remote 优先，pi-remote），独占克隆
  `/work/newapi/lane-r6fix-20261202T015907Z`
- 分支：`migration/ssrf-r6-fix-20261202`（**仅分支，未合入主头**）
- 基底：`migration/ssrf-residual-fix-20261202` @ `8b2b259f94a6094992b519c28bed1fbaf3af0c8c`
- 基底选择实测：开工时 `git ls-remote origin main` = `5ede693ac72af1ea59cf9bb0943f86ec382e1b87`
  （任务书中的 `6cfe43d2` 已过时）；`git merge-base --is-ancestor 8b2b259f main` =
  **MAIN_NOT_CONTAIN_1862**，故按任务书以 1862 分支为基底，未改用主头。
- 本 lane 提交：`f1b8eb1`（两入口校验 + relayFetch 接入）→ `f1e9cf7`
  （R6 套件 + 红基线探针）；报告提交见远端分支头。
- 上游对照：`185e1e5`（LookupIP + 钉 IP + CheckRedirect 逐跳复验）

> 结论先行：`probeChannel`（`src/index.js:2402`）与 `queryChannelBalance`
> （`src/index.js:2495`）在拨号前已接入与 1862 相同的解析后校验，重定向走
> `relayFetch` 逐跳复验。私网域名/私网 IP/坏端口/file/302 跳私网均 400 且零出站；
> 公网域名、自托管 8443、operator 放行不误杀。**不宣称与上游“钉 IP”等价**，
> DNS TOCTOU 残余仍存在，见 §6。

---

## 1. R1 复现先行（红基线，基底树 `8b2b259f`）

证据脚本：`tests/r6_red_baseline_probe.mjs`（仅作证据，未接入 `test:unit`）。
机制：本地 fetch 桩拦截全部出站；DoH 桩对 `rebind.r6.test` 答 `127.0.0.1/::1`；
渠道 `base_url = http://rebind.r6.test:8080/v1`，密钥为占位串。
**只记录出站计数与“是否外发密钥头”布尔，不记录头值。**

| 入口 | DoH 调用数 | 出站计数 | 密钥头外发 | 私网目标被拨号 | HTTP |
|---|---:|---:|---|---|---:|
| `probeChannel`（GET `/api/channel/test/:id`） | 0 | 1 | true | true | 200 |
| `queryChannelBalance`（GET `/api/channel/update_balance/:id`） | 0 | 2 | true | true | 200 |

结论：基底树两处均**完全不调用 DoH**，域名解析到私网时仍出站并携带渠道密钥头；
与 1862 已修的数据面属同一 bug 类，且 1862 零 hunk 触及（R6 为既存缺口）。

## 2. R2 修复

### 2.1 拨号前解析后校验

两入口函数在选 key / 拼请求 / fetch 之前统一调用
`relayBaseUrlResolved(channel, env)`（`src/index.js:2223`）：

- 复用 1862 的 `validateChannelBaseUrlResolved()`：
  先跑既有同步 URL / IP 字面量 / 端口 / 域名规则，再对域名做 DoH A+AAAA 解析，
  逐地址走既有私网/保留/元数据/名单规则；
- 解析失败 → `DNS resolution failed`，空答案 → `domain does not resolve`，
  任一私网答案 → 拒绝（**fail-closed**）；
- DoH 走 `resolveHostCached()`：短 TTL、仅缓存正结果，失败/空答案不缓存；
  `SSRF_DNS_CACHE_TTL` 可调，默认 30s；
- 校验失败时函数返回 `ssrf_rejected: true, http_status: 400`，**不选 key、不 fetch**。

单渠道路由在持久化结果后显式 `fail(..., 400)`：
`GET /api/channel/test/:id`、`GET /api/channel/update_balance/:id`。
批量路由保持既有 200 汇总语义，每条结果携带 `ssrf_rejected/http_status:400`
（与现有批量“部分失败”契约一致）。

### 2.2 重定向逐跳复验

两处裸 `fetch(..., { redirect:'manual' })` 改为
`relayFetch(url, init, { env })`（1862 的 `src/relay/http.js`）：

- 每次 3xx 的 `Location` 都重走**完整**校验（含 DoH），不信任首跳结论；
- 跳数上限 `MAX_RELAY_REDIRECTS = 10`；
- 跨 origin 删除 `authorization/cookie/proxy-authorization/x-api-key/
  x-goog-api-key/mj-api-secret/host`，渠道密钥不随跳转外泄；
- 被拒目标返回带 `x-newapi-ssrf-reject` 的合成 400；
  `probeChannel` / `queryChannelBalance` 读该头后按 `ssrf_rejected` 处理，
  403/401 等真实上游响应语义不变。

未改 `src/index.js:6136` 值域（GAP-035 A/B 待签字），
`env.UPSTREAM_BASE_URL` 设计放行口径未动（这两个入口本就要求渠道 `base_url`，
部署级 fallback 路径不受影响）。

## 3. R3 回归

| 套件 | 结果 |
|---|---|
| `node tests/test_gap020_security.mjs` | **27 passed, 0 failed** |
| `node tests/test_ssrf_residual_fix.mjs` | **16 passed, 0 failed** |
| `node tests/test_ssrf_r6_fix.mjs`（新增） | **19 passed, 0 failed** |
| `tests/test_ssrf_baseurl_fix.mjs` | 9 passed, 0 failed |
| `tests/test_security.mjs` | 297 passed, 0 failed |
| `tests/test_channel_health.mjs` | 43 passed, 0 failed |
| `tests/test_channel_ops_gap026.mjs` | 27 passed, 0 failed |

新增 R6 套件矩阵（两入口 × 6 形态 + 正向 + 接线，共 19 条）：

- 私网域名（DoH→`127.0.0.1/::1`）→ 400、零出站、DoH 确有 A+AAAA 查询；
- 私网 IP 字面量 → 400、零出站；
- 坏端口 `:9999` → 400、零出站；
- `file:///etc/passwd` → 400、零出站；
- DoH 503 → 400（`DNS resolution failed`）、零出站；
- 302 `Location: http://127.0.0.1:8080/steal` → 400（`redirect target rejected`），
  只拨公网首跳，私网跳零出站；
- 正向：公网域名、`https://self.r6.test:8443`、`SSRF_ALLOW_PRIVATE_IP=true`
  三组在两入口均 200 且密钥头正常发往合法渠道。

已接入 `package.json` 的 `test:unit` **末段**；
`test:ssrf-residual` 保持原样（仍为 residual 16 条）。

### 整链双侧对照

因 `test:unit` 中 `test_subscription_payment.mjs` 需要 `127.0.0.1:8787` 的
workerd dev server（本租约无 wrangler），单次 `npm run test:unit` 会在此段中断，
故把 `test:unit` 的每条命令拆开、同环境各跑一遍，避免早退掩盖后续段：

| 侧 | 命令数 | rc=0 | rc!=0 |
|---|---:|---:|---:|
| 基底（`8b2b259f`） | 142 | 141 | 1：`test_subscription_payment.mjs` rc=2（无 live server） |
| 本分支 | 143 | 142 | 1：同一命令、同一 rc=2 |

FAIL 集（命令 + 退出码）`diff` = **0（零新增失败）**；新增的第 143 条为 R6 套件，
19/19 通过。`test_subscription_payment.mjs` 为环境性既存失败，两侧一致。

## 4. R4 反假绿（单行消融）

在已提交状态上做单行消融：把 `probeChannel` 中的

```js
const gate = await relayBaseUrlResolved(channel, env);
```

临时替换为 `const gate = { ok: true };`（仅去掉这一处校验调用），重跑 R6 套件：

- 结果：**13 passed, 6 failed**（退出码 1）；
- 变红项：probe 私网域名、probe 私网 IP、probe 坏端口、probe file、probe DoH 故障，
  以及接线静态断言；
- 302 跳私网仍绿（说明 `relayFetch` 逐跳门独立生效），正向用例仍绿（未误杀）；
- 还原后：**19 passed, 0 failed**，工作树无残留（`git status` 干净）。

消融证明新套件不是“恒绿”：去掉任一入口的解析后门，对应入口用例立刻变红。

## 5. 验证限制 / CANNOT-TELL

| 项 | 状态 | 说明 |
|---|---|---|
| 两入口私网/坏端口/file/302 拒绝 | PASS | 本地 stub + 真实 Worker `fetch` + fake D1 |
| gap020 27/27 | PASS | 双侧一致 |
| residual 16/16、R6 19/19 | PASS | 已接入 `test:unit` 末段 |
| 整链零新增失败 | PASS | FAIL 集 diff=0（§3） |
| 真实 workerd `redirect:'manual'` 的 `Location` 可见性 | CANNOT-TELL | 本租约无 wrangler；若 opaque 则 `relayFetch` 不跟随并 fail-closed（与 1862 同口径） |
| 真实 DoH / 真实 D1 | CANNOT-TELL | 无 Cloudflare 凭据；DoH 与上游均为进程内桩，D1 为 `node:sqlite` fake |
| 与上游“钉 IP”等价 | **未宣称** | Workers 无法把已校验 IP 固定到 socket |

## 6. R5 残余登记（不得宣称已关闭）

1. **DNS TOCTOU / rebinding 仍为平台残余**：校验针对 DoH 响应，`fetch()` 连接时
   运行时可能再次解析；攻击者控制的权威 DNS 可先答公网、连接时答私网。
   Workers 无 dialer 钉 IP，本层无法消除。短 TTL 缓存与逐跳复验只缩小窗口。
   **禁止**在后续报告中写成“与上游等价”或“rebinding 已关闭”。
2. **DoH 依赖**：域名渠道的两入口出站现在都依赖 DoH；DoH 故障 → 400（有意 fail-closed）。
   逃生门与 1862 完全一致：
   `SSRF_DNS_POST_RESOLVE=false`（关闭 DNS 后校验，回到 R6 暴露面，须变更单留痕）、
   `SSRF_DOH_ENDPOINT=<自建 DoH>`、`SSRF_DNS_CACHE_TTL=<秒>`。
   未设置 `SSRF_DNS_POST_RESOLVE` 时 workerd 默认开启（正检测
   `navigator.userAgent`，`nodejs_compat` 定义 `process` 也不会静默关闭）。
3. **DoH 端点自身**不经 SSRF 门（它是解析器而非目标），由 operator env/平台默认决定。
4. **跨 origin 丢密钥**可能让依赖“跳转后仍带 key”的非标上游失败；这是安全上正确的取舍，
   R6 套件已固定“跨 origin 密钥头删除”行为由 `relayFetch` 保证。
5. **302 终止条件依赖 `Location` 可读**；不可读时不跟随、调用方看到非 2xx（fail-closed）。
6. **批量路由**保持 HTTP 200 汇总，逐条结果标记 `ssrf_rejected/http_status:400`；
   若运营台需要整批 400，需另行定义契约，本刀未改动批量语义。
7. **新增出站点**不会自动继承本门；后续新增 admin 拨号必须显式使用
   `relayBaseUrlResolved` + `relayFetch`。

## 7. 变更文件

```
src/index.js                       probeChannel / queryChannelBalance 解析后门 + relayFetch + 单条 400
package.json                       test:unit 末段追加 R6 套件
tests/test_ssrf_r6_fix.mjs         新增 R6 双侧矩阵（19 条）
tests/r6_red_baseline_probe.mjs    R1 红基线证据脚本（不接入 test:unit）
reports/newapi-ssrf-r6-fix-20261202.md
```

NEWAPI-SSRF-R6-FIX-DONE
