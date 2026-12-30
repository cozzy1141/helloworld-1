# newapi · SSRF 残留修复 P1（DNS 解析后校验 + 302 逐跳复验）

- 执行 lane：Colab 租约（remote 优先），独占克隆 `/work/newapi-ssrffix-0850`，映射 `/home/collin/newapi`
- 分支：`migration/ssrf-residual-fix-20261202`（**仅分支，未合入任何主头**）
- 基线：`6cfe43d25b3d061f72b8d92306410ec9835f7f8b`（`origin/migration/colab-20261126`）
- 开工自证：`502438f`（UTC 2026-12-02T00:58:43Z，树 16 项）
- 本 lane 提交：`9831765`（DNS 门）→ `4803011`（逐跳重定向）→ `670aa7e`（双侧测试）；报告提交见远端分支头
- 审计依据：`migration/ssrf-residual-audit-20261202` @ `619aeb3d`，`reports/newapi-ssrf-residual-audit-20261202.md`
- 上游对照：`185e1e5`（LookupIP + 钉 IP + CheckRedirect 逐跳复验）

> 结论先行：审计的三项残留中，①②已按 Workers 可行通道修复并给出双侧对照；
> ③（`env.UPSTREAM_BASE_URL`）按设计保持放行。**没有**宣称与上游“钉 IP”等价：
> Workers 无法把已校验 IP 固定到 socket，DNS rebinding 的 TOCTOU 残余仍存在，
> 见 §6。DB 与 workerd 行为两步为 `CANNOT-TELL`，见 §7。

---

## 1. 审计残留与本次处置

| # | 1851 审计结论 | 本次处置 | 状态 |
|---|---|---|---|
| ① | `validateUrl()` 同步执行，域名形态不做 DNS 预解析；`ssrf.127.0.0.1.nip.io` 等可解析到私网 | 出站前新增 DoH A/AAAA 解析，逐 IP 走既有私网/回环/元数据/名单规则；失败/空答案 fail-closed 400 | 已修（分支） |
| ② | 302 逐跳复验缺失，首跳校验后运行时自动跟随 | `redirect: 'manual'` 自行逐跳，每跳 Location 重走**完整**校验（含 DNS），上限 10 跳，非 http(s) 拒绝 | 已修（分支） |
| ③ | `env.UPSTREAM_BASE_URL` 设计放行 | 保持放行（首跳不做 DNS 门）；逐跳口径见 §4 | 按设计保留 |

审计中已存在但无调用点的 `validateUrlResolved()` 本次被真正接入出站路径（此前是死代码）。

## 2. 实现（提交 `9831765`、`4803011`）

### 2.1 DNS 解析后校验

`src/security/ssrf.js`
- `resolveHostCached(host, opts)`：在既有 `resolveHostDoH()`（A + AAAA，JSON API）外包一层
  **短 TTL、仅缓存正结果**的缓存；失败/空答案不缓存，下一次仍会真实解析并 fail-closed。
- `DEFAULT_DNS_CACHE_TTL_SEC = 30`，`DEFAULT_DOH_ENDPOINT = https://cloudflare-dns.com/dns-query`；
  `clearDnsCache()` / `dnsCacheSize()` 供测试与运维观测。
- 缓存 key 为 `endpoint|host`，`now` 可注入，过期行为可测。

`src/security/index.js`
- `dnsPostResolveEnabled(env)`：显式 `SSRF_DNS_POST_RESOLVE` 优先；未设置时
  **workerd 默认开启**（同时用 `navigator.userAgent = Cloudflare-Workers` 正检测 +
  `typeof process === 'undefined'` 兜底，避免将来启用 `nodejs_compat` 后 `process` 存在
  而静默关掉 DNS 门），Node 单测默认关闭以免测试联网。
- `channelDnsResolver(env, opts)`：`opts.resolver`（测试注入）> `SSRF_DOH_ENDPOINT` > 平台默认；
  `SSRF_DNS_CACHE_TTL` 可调 TTL。
- `validateChannelBaseUrlResolved(baseUrl, env, opts)`：先跑**原有同步** `validateUrl()`，
  再对域名做 A/AAAA 解析并逐 IP 校验；解析异常 → `DNS resolution failed`，
  空答案 → `domain does not resolve`，任一私网/保留/元数据地址 → 拒绝。
  同步 `validateChannelBaseUrl()` 的签名、语义、错误串未改动。

接入点：
- `src/relay/pipeline.js`：同步门之后 `await validateChannelBaseUrlResolved(...)`，失败
  `failure('channel base_url rejected: …', 400)`（`src/index.js` 的 4 个 `relayBaseUrl()` 消费点同样补了
  async 门，覆盖 anthropic / tool / responses / gemini）。
- `src/channel_failover.js`：新增 `channelContextResolved()`，保留同步门 + DNS 后校验；
  `direct`/`env.UPSTREAM_BASE_URL` 合成通道继续豁免。
- `src/relay_retry.js`：两处上下文构建改为 await resolved 版，保证每次 failover 选择后、
  真正 fetch 前完成校验。

### 2.2 302 逐跳复验

新增 `src/relay/http.js::relayFetch(url, init, { env, fetchImpl, config, maxRedirects })`：
- 强制 `redirect: 'manual'`，自己读 `Location`，`new URL(location, current)` 解析；
- 每一跳把目标 URL 重新送进 `validateChannelBaseUrlResolved()`（协议、端口、userinfo、
  IP 字面量、DNS 后校验全部重跑）；
- 跳数上限 `MAX_RELAY_REDIRECTS = 10`，第 11 次重定向本地 400；
- `Location` 非 http/https、不可解析、目标被拒 → 本地 400，**不发起该跳**；
- 3xx body 先 `cancel()` 再走下一跳；
- 303（及 301/302 的非 GET/HEAD）改写为 GET 并丢 body；307/308 保留方法与 body；
- 跨 origin 时删除 `authorization`、`cookie`、`proxy-authorization`、`x-api-key`、
  `x-goog-api-key`、`mj-api-secret`、`host`（与 fetch 重定向语义一致，避免渠道密钥外泄）；
- 拒绝响应带 `x-newapi-ssrf-reject` 头；chat / anthropic / responses 读到后按**本地 400**
  渲染（`baseUrlRejected` / 显式早退），不预留额度、不 failover、不计费。

接入的出站点（全部改为 `relayFetch`）：
`src/relay/{completions,audio,embeddings,images,moderations,rerank}.js`、
`src/index.js`（chat 流式/非流式、anthropic、tool、responses、gemini）、
`src/relay/mjpoll.js`、`src/relay/mjproxy.js`、`src/realtime_ws.js`（WS 握手）。

未改 `src/index.js:6136`（token 过期校验），未放宽任何既有 `base_url` 校验。

## 3. 为什么不照抄上游“钉 IP”

上游 Go 版做法是 `LookupIP` 后把 IP 写入 dialer，连接时不再解析，因而消除
resolve→connect 之间的 rebinding 窗口。Workers 的 `fetch()` 只接受 URL，
**没有可注入的 dialer / 目标 IP 参数**，无法在运行时层面钉住已校验地址。
本次采用平台可行的最接近方案：

1. DoH 预解析并校验**每一个** A/AAAA；
2. 30s 正结果缓存，降低 DoH 放大与延迟；
3. 解析失败一律 fail-closed（400），绝不“解析不了就放行”；
4. 逐跳重定向每次都重新解析+校验，避免首跳安全、跳转后失守。

这**不等价**于钉 IP，TOCTOU 仍在（§6）。

## 4. `env.UPSTREAM_BASE_URL` 口径

- 首跳：算子配置的 `env.UPSTREAM_BASE_URL` 继续放行，不做 DNS 门，也不要求渠道行
  （与 1851 报告的设计豁免一致；`direct` 合成通道同样豁免）。
- 逐跳：由该 base 发起的 **302 Location 仍会被逐跳校验**。理由：302 是上游/攻击者
  可控输入，不是算子配置；若放行“env 首跳 → 任意内网跳转”，等于把豁免扩大成开放代理。
  若算子确实需要 env 上游跳转到内网 CDN，需要显式把该目标写成渠道 `base_url`
  （或调整 `SSRF_ALLOW_PRIVATE_IP`，该开关本身是既有运维逃生门）。
- 该口径已写入 `channelContextResolved()` 注释与 `relayFetch()` 头注释，并有测试
  “operator env upstream (private) still relays with no DNS lookup” 固定首跳豁免。

## 5. 测试与证据

### 5.1 新增双侧对照套件

`tests/test_ssrf_residual_fix.mjs`（16 例）：真实 Worker `fetch` + `node:sqlite` fake D1 +
进程内 fetch/DoH 桩；攻击目标只用 `127.0.0.1` 与 `.test` 域名，**无外部网络**，
**未改 `/etc/hosts`**；默认 env，检测到 `SSRF_ALLOW_PRIVATE_IP` 直接拒绝运行。

同一文件在基线 `6cfe43d` 的 worktree 运行（基线无缓存导出，归档变体
`tests/test_ssrf_residual_baseline.mjs` 仅移除缓存断言段）：

| 用例 | 基线 6cfe43d | 本分支 670aa7e |
|---|---|---|
| 域名解析到 127.0.0.1 | **FAIL**（200，私网被真实命中） | PASS（400，upstream 0 次） |
| 域名解析到 169.254.169.254 | **FAIL**（200） | PASS（400，0 次） |
| AAAA-only `::1` / 公私混合 A | **FAIL**（200） | PASS（400，0 次） |
| DoH 失败 / 空答案 | **FAIL**（200，放行） | PASS（400，0 次） |
| 302 → `http://127.0.0.1:8080/steal` | **FAIL**（200，私网被命中） | PASS（400，仅首跳 1 次） |
| 302 → 解析到私网的域名 | **FAIL**（200，私网被命中） | PASS（400，私网 0 次） |
| 302 → `file:///etc/passwd` | FAIL（502，进入跟随） | PASS（400，不跟随） |
| 302 → 公网 | FAIL（跨 origin 仍带 authorization） | PASS（200，GET，密钥已剥离） |
| 307 → 公网 | PASS | PASS（保留 POST/body） |
| 11 跳重定向链 | FAIL（502） | PASS（400，too many redirects） |
| 公网解析正向不误杀 | PASS | PASS（200，1 次 fetch） |
| env 私网 upstream 豁免 | PASS | PASS（200，0 次 DNS） |
| 缓存 TTL / 失败不缓存 | 不适用（无缓存） | PASS（2 例） |

基线合计 **3 passed / 11 failed**；本分支 **16 passed / 0 failed**。
基线失败同时证明“修复前私网解析域名与 302 跳私网均放行、私网真实被 dial”，
与审计结论一致。

### 5.2 回归

| 套件 | 结果 |
|---|---|
| `tests/test_gap020_security.mjs` | **27 passed, 0 failed** |
| `tests/test_ssrf_baseurl_fix.mjs` | 9 passed, 0 failed |
| `tests/test_security.mjs` | 297 passed, 0 failed |
| `tests/test_retry.mjs` | 35 passed, 0 failed |
| `tests/test_gap054_relay_pipeline.mjs` | 13/13 |
| `tests/test_gemini.mjs` | 36 passed, 0 failed |
| `tests/test_tool_proxy.mjs` | 6 passed, 0 failed |
| `tests/test_responses_compaction.mjs` | 7 passed, 0 failed |
| `tests/test_gap003_e2e.mjs` | 24 passed, 0 failed |
| `tests/test_gap004_mj.mjs` / `test_gap004_mj_poll.mjs` | 26/26、20/20 |
| `tests/test_gap035_model_whitelist.mjs` | 47/47 |
| `tests/test_realtime_ws_gap009.mjs` | 23 passed, 0 failed |

`npm run test:unit` 整链：基线与本分支**并行、同环境**各跑一次，
两侧日志 2959 行、0 条失败、在完全相同的段落后退出（`test_subscription_payment.mjs`
需要 `127.0.0.1:8787` 的 workerd dev server，本租约无 wrangler，退出码同为 2）。
`diff` 除路径、耗时、随机 task id 外无差异 —— **零新增失败**。
该段之后的剩余链段逐个补跑，全部通过：

`gap013_reaudit 7`、`gap032_route_matrix 9`、`gap032 17`、`gap033_topup_matrix 6`、
`security 297`、`webauthn 39`、`passkey_core 13`、`passkey_domains 20`、
`passkey_flow 21`、`passkey_login_verification 19`、`passkey_settings_audit 15`、
`gap022_wiring 4`、`gap030_user_fields`、`gap056_data_ops 12`、`gap038_option`、
`safe_quota 44`、`gap056_preagg 8`、`gap033_oauth_subset 7`、
`responses_claude_first_user 12`、`schema_flatten`、`usage_alias`、
`endpoint_types`、`parallel_tool_calls` 均 rc=0；
两个 `*_e2e` 在无 BASE 时按设计 SKIP（`ECONNREFUSED 127.0.0.1:8971`）。

新增套件已加入 `package.json`：`test:ssrf-residual`，并追加到 `test:unit` 末尾。

## 6. 残余风险（不得宣称已消除）

1. **DNS TOCTOU / rebinding**：校验在 DoH 响应上完成，`fetch()` 连接时运行时可能再次解析。
   攻击者控制的权威 DNS 可先答公网、连接时答私网。Workers 无 dialer 钉 IP，无法在本层消除。
   缓解：短 TTL 缓存、逐跳复验、失败 fail-closed；但这只是缩小窗口，不是关闭。
2. **DoH 可用性**：域名渠道的所有出站依赖 DoH；DoH 故障会导致 400（有意 fail-closed）。
   运维逃生门：`SSRF_DNS_POST_RESOLVE=false`（关闭 DNS 后校验）或
   `SSRF_DOH_ENDPOINT=<自建 DoH>`。关闭即回到审计①的暴露面，应在变更单中留痕。
3. **DoH 端点本身**来自 operator env/平台默认，不经 SSRF 门（它是解析器，不是目标）。
4. **重定向跨 origin 丢密钥**可能导致部分依赖“跳转后仍带 key”的非标上游失败 ——
   这是安全上正确的取舍，已在测试中固定。
5. **302 检测依赖 `Location` 可读**：若某运行时把 manual 3xx 变成 opaque 响应
   （无 `Location`），实现选择**不跟随**并让调用方看到非 2xx（fail-closed），
   不会静默放行；但具体 workerd 行为本租约无法实测（§7）。
6. **未覆盖面**：Workers 内部 `fetch` 之外的出站（如未来新增的 `connect()`/第三方 SDK）
   不会自动继承 `relayFetch`；新增出站点必须显式使用它（已在文件头注释标注）。
7. 解析结果为公网但目标端口为非常规端口仍按既有端口规则处理（80/443/8000-8999 等），
   未新增端口策略，避免行为漂移。

## 7. 验证矩阵 / CANNOT-TELL

| 项 | 状态 | 说明 |
|---|---|---|
| 源码级 DNS 后校验 | PASS | 双侧对照 + 回归 |
| 302 逐跳（含 DNS） | PASS | 双侧对照 + 跳数/协议/跨域密钥 |
| `gap020` 27/27 | PASS | 见 §5.2 |
| `test:unit` 零新增失败 | PASS（到环境切断点） | 与基线逐行一致；余下段补跑通过 |
| API Testing MCP | **不可用 → 等价 harness 已登记** | 本会话无 API Testing MCP；等价物为 `node tests/test_ssrf_residual_fix.mjs`（真实 Worker `fetch` + fake D1 + fetch/DoH 桩），命令与结果见 §5.1 |
| DB 步（真实 D1 / 远端 schema） | **CANNOT-TELL** | 租约无 Cloudflare 凭据，无法连远端 D1；本地以 `node:sqlite` fake D1 按 `schema.sql` 验证读写路径 |
| workerd `redirect:'manual'` 的 `Location` 可见性 | **CANNOT-TELL** | 无 wrangler/workerd 可执行（`npx --no-install wrangler` 缺包且不联网安装）；Node/undici 下已实测可见。若 workerd 返回 opaque，代码不跟随、fail-closed（§6.5） |
| 真实上游 302 行为 | CANNOT-TELL | 测试使用本地桩，不触外部服务（纪律要求） |

## 8. 变更文件

```
src/security/ssrf.js            缓存 + 默认 DoH 常量
src/security/index.js           dnsPostResolveEnabled / channelDnsResolver / validateChannelBaseUrlResolved
src/relay/http.js               新增 relayFetch（manual 逐跳）
src/relay/pipeline.js           async DNS 门
src/channel_failover.js         channelContextResolved
src/relay_retry.js              await resolved 上下文
src/index.js                    async 门 + relayFetch 接入 + 本地 400 渲染
src/realtime_ws.js              WS 握手走 relayFetch
src/relay/{completions,audio,embeddings,images,moderations,rerank,mjpoll,mjproxy}.js
tests/test_ssrf_residual_fix.mjs
package.json                    test:ssrf-residual + test:unit 追加
reports/newapi-ssrf-residual-fix-20261202.md
```

NEWAPI-SSRF-RESIDUAL-FIX-DONE
