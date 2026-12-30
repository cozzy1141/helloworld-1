# SSRF base_url 校验缺失修复（1755 审计 C3/C4 落地）

- UTC: 2026-12-01T20:57Z 起（开工自证 a46cee1）
- 依据: 1755 审计 `migration/ssrf-basurl-audit-20261202 @ 1441e124`
  (marker `NEWAPI-SSRF-BASEURL-AUDIT-DONE`)
- 基线主头: `e43bcab1a10ff58e1e81d59b5e26d57dd2edf5ee`（`migration/colab-20261126`，
  本刀动工前后 ls-remote 复核未被本刀推动）
- 工作分支: `migration/ssrf-baseurl-fix-20261202`（从 e43bcab 切，分支-only，不合主头）
- 落点: 全部在 remote（GitHub `stickland1101/newapi`）为该分支；执行环境为
  `tree:0` 暖克隆 + `--no-checkout` 工作树 + sparse(`src tests reports scripts public`)，
  未做全量 clone / blob:none / fetch --all。

## 1. 结论

C3 修复面落地 2 文件 19 行（`src/channel_failover.js` +13/-1、`src/index.js` +20）。
chat 路径上**渠道自带** `base_url` 现在在 `channelContext()` 内用本仓既有
`validateChannelBaseUrl()` 校验；校验失败时 `attempt` 返回 `baseUrlRejected` 本地故障
（`noRetry`），`handleV1` 在 `localError` 分支之前渲染
`channel base_url rejected: …` 400：**不发 fetch、不故障转移、不扣费**。
`env.UPSTREAM_BASE_URL`（含由它合成的 `direct` 渠道）保持放行。未新增开关，
未新增 `relayBaseUrl()` 调用。

C4 六条断言：5 条恶意形态 + 正向不误杀 + 拒绝不降级，全绿，且运行在**默认 env**
（测试文件在 `SSRF_ALLOW_PRIVATE_IP=1` 时直接 `exit 2`，防止回测式假绿）。

## 2. 基线漂移复核（e43bcab 现值）

1755 的 6 个关键行号在 e43bcab 上复核，仅差 1 行级漂移，已按现值定位：

| 1755 结论行号 | e43bcab 现值 | 说明 |
|---|---|---|
| index.js:6375 | **6375** | `if (path === '/v1/chat/completions' && request.method === 'POST')` |
| index.js:6535 | **6536** | `adapter.endpoint(ctx.upstream, …)`（6536/6537） |
| index.js:6551 | **6551** | stream `fetch(url, …)` |
| index.js:6574 | **6574** | 非 stream `fetch(url, …)` |
| index.js:6630 | **6631** | `if (out.localError \|\| (rr.noChannel && !modelPriced))` |
| relay_retry.js:73 | **73** | `failover.channelContext(channel, model, env, fallbackKey)` |
| channel_failover.js:59,67 | **59, 67** | `export function channelContext(` / `const upstream = …` |

修复后：`channel_failover.js:74-78`（校验）、`index.js:6516-6521`（attempt 拒绝）、
`index.js:6641-6646`（400 渲染）。

验证=本仓既有口径：同一 D1 夹具下 `/v1/messages` 对 `http://127.0.0.1:8899`
返回 400 `channel base_url rejected: port 8899 is not allowed`、fetch 计数 0
（与 `src/relay/pipeline.js:139-140` 一致），未新造规则。

## 3. 先红（未修复代码，默认 env）

`node tests/test_ssrf_baseurl_fix.mjs` @ e43bcab（未改代码）→ `3 passed, 6 failed`：

```
== C4: malicious channel.base_url is rejected before any fetch ==
  NOT OK - 127.0.0.1:8899 is rejected (400, zero fetch) :: loopback: status 200
  NOT OK - 169.254.169.254 (cloud metadata) is rejected :: metadata: status 200
  NOT OK - file:// is rejected :: file: status 200
  NOT OK - [::1] and localhost are rejected :: http://[::1]:8899/v1: status 200
== C4: legitimate upstreams are not false-positived ==
  ok  - public base_url still relays (200)
  ok  - operator env.UPSTREAM_BASE_URL (private) stays allowed
  ok  - self-hosted gateway on a public domain still relays (200)
== C4: a rejected base_url never fails over / degrades ==
  NOT OK - bad channel first + good channel second: exactly one attempt, no fetch :: failover: status 200
  NOT OK - channelContext rejects a channel base_url but allows env fallback
```

恶意外发复现（同一 e43bcab 工作树，进程内 spy 记录真实出站 URL）：

```
PRE-FIX status: 200
PRE-FIX outbound: ["http://localhost:8899/v1/v1/chat/completions"]
```

## 4. 后绿（修复后，默认 env）

```
== C4: malicious channel.base_url is rejected before any fetch ==
  ok  - 127.0.0.1:8899 is rejected (400, zero fetch)
  ok  - 169.254.169.254 (cloud metadata) is rejected
  ok  - file:// is rejected
  ok  - [::1] and localhost are rejected
== C4: legitimate upstreams are not false-positived ==
  ok  - public base_url still relays (200)
  ok  - operator env.UPSTREAM_BASE_URL (private) stays allowed
  ok  - self-hosted gateway on a public domain still relays (200)
== C4: a rejected base_url never fails over / degrades ==
  ok  - bad channel first + good channel second: exactly one attempt, no fetch
== channelContext carries the rejection (unit) ==
  ok  - channelContext rejects a channel base_url but allows env fallback

9 passed, 0 failed
```

`test_gap020_security.mjs` 计数不变（`27 passed, 0 failed`，其中
`relayBaseUrl` 调用计数断言要求 4）：

```
$ grep -c "const relayBase = relayBaseUrl(channel, env);" src/index.js
4
```

## 5. 正向不误杀 / 拒绝不降级（进程内 harness + fetch spy，不打真外网）

`tests/test_ssrf_baseurl_fix.mjs` 用真实 Worker 入口 + 真实 `schema.sql`
(node:sqlite) + 全局 `fetch` spy（只回放固定 200），逐例断言：

1. 合法公网：`https://api.openai.com/v1` → 200，spy 命中
   `https://api.openai.com/v1/v1/chat/completions`（1 次）。
2. `env.UPSTREAM_BASE_URL=http://127.0.0.1:8899/v1`（无 D1 渠道，合成 `direct`）→ 200，
   出站仍是该私有地址：**运维级 fallback 不被误杀**。
3. 自建网关合法形态：`https://gw.eu.mycorp-gateway.example.com/v1` → 200。
4. 拒绝不降级：坏渠道(priority 10) + 好渠道(priority 5)、`RETRY_TIMES=2`、
   `AUTO_DISABLE_CHANNEL=true` → 400、spy 计数 0、响应头 `x-newapi-attempts: 1`
   （只尝试 1 次），且两条渠道 `status` 仍为 `1`（既不冷却也不自动禁用）。

## 6. 零新增失败（全套逐行 diff）

同一 harness（`package.json#scripts.test:unit` 拆条逐套执行，每套 120s 上限，
`SSRF_ALLOW_PRIVATE_IP` 显式剔除），在 e43bcab 未改代码树与修复树各跑一遍：

| 树 | 套数 | 非零退出 | FAIL 名单 |
|---|---|---|---|
| 基线 e43bcab（/work/newapi/ssrf-base-20261202） | 141 | 1 | `test_subscription_payment.mjs` (rc=2) |
| 修复分支（/work/newapi/ssrf-fix-20261202） | 142（含新套） | 1 | `test_subscription_payment.mjs` (rc=2) |

逐行 diff = **0 新增失败**；唯一非零套两边一致，原因是该套最后一段需要外部 live Worker
（`http://127.0.0.1:8787` 的线上段，离线段本身 35/35 全过），与本刀无关。
无 120s 超时（rc=124 计数 0）。新增套 `test_ssrf_baseurl_fix.mjs` rc=0。
未把新套写进 `package.json#test:unit`，以守住「改动面」边界（可用
`node tests/test_ssrf_baseurl_fix.mjs` 单独执行）。

## 7. 回测

按 1755 警告口径：回测 env 与生产/本地 mock 依赖 `SSRF_ALLOW_PRIVATE_IP=1`（假绿），
**回测绿不算本修复证据**，证据只认 §4/§5 的默认 env suite。这里仍给出与基线的逐行对照：

本地回测实际跑通（`wrangler dev --local` + `schema.sql` + `scripts/seed.py --reset` +
`tests/backtest.py --mode local`），**但回测 env 与基线都不是 1004 全绿**，原因是沙箱缺少
部署级配置（`SSRF_ALLOWED_PORTS` 未放行回测自用的 8787、未配 `GITHUB_CLIENT_SECRET`、
未配邮件 provider），与 1755 反复警告的「回测 env 假绿/假红」同源：

| 树 | 结果 | FAIL 数 | FAIL 名单 |
|---|---|---|---|
| 基线 e43bcab（未改代码） | 880/1004 passed, 3 skipped | 121 | 见 `/tmp/backtest-base3.log` |
| 修复分支 | 880/1004 passed, 3 skipped | 121 | 见 `/tmp/backtest-fix3.log` |

两棵树 FAIL 条目按名称逐行 `comm` 比对：**only-in-fix = 0，only-in-base = 0**（121 条完全相同）。
其中首条 `autokey: fixture pool created :: base_url rejected: port 8787 is not allowed`
来自**未改动的** `normalizeChannel` 既有校验（管理端建渠道，e43bcab 即如此），
其余为 oauth/email 本地缺密钥的级联，均非本刀引入。

结论：**回测 FAIL 名单 diff = 0 新增**；沙箱内无法产出 1004 全绿的回测（CANNOT-RUN 全绿），
按 1755 口径回测绿也不算本修复证据，证据只认 §4/§5 的默认 env suite。

## 8. 上游对照（不重查大仓）

按 1755 C5：上游 `185e1e5` 在同一面同样没有渠道 `base_url` 校验，但其路由自洽；
本仓缺陷定性为 **GAP-020 自我验收未完成**（messages/responses 侧已校验，chat 侧漏）。
因此本修复是本仓自洽化，不是抄上游。

## 9. 边界与风险

- `channel.id === 'direct'` 跳过校验：该渠道由 `env.UPSTREAM_BASE_URL` 合成，属运维输入。
- 渠道确实指向内网（自建 vLLM 等）时走既有 `SSRF_ALLOW_PRIVATE_IP=1` 放行，未新增开关。
- 拒绝原因沿用 `src/security/ssrf.js` 的原文（如 `port 8899 is not allowed`），
  与管理端 `base_url rejected: …` 文案同源。
- 只覆盖 chat 路径（唯一不经 `runRelayPipeline` 的 relay 面）；
  其余面（messages/responses/completions/…）原本就走 `relayBaseUrl`/pipeline 校验。

## 10. 交付

- 分支: `migration/ssrf-baseurl-fix-20261202`（从 e43bcab 切，分支-only）
- 提交: `a46cee1` 开工自证 → `ebeb8e7` 修复+测试 → `683c041` 本报告（+ 本条终报提交）
- remote 分支头: 终验值见交付终报（`git ls-remote origin refs/heads/migration/ssrf-baseurl-fix-20261202`
  实测；本条文字修正提交后分支头会再前进一格，内容不变）
- 主头漂移登记: 动工基线 `e43bcab`；交付时 `migration/colab-20261126` 已由**他刀**推进到
  `00fdaeae320952ff893977e3e45aec1a0f3615d6`，本刀从未向主头 push（本分支仍基于 e43bcab，
  合入按 C6 串行排队）。
- 报告: `reports/ssrf-baseurl-fix-20261202.md`（本文件）
- 收尾: `git worktree remove` + `rm -rf` 删除两个临时工作树目录，并还原回测写脏的
  `reports/backtest-local.{json,md}`（主仓与本工作树各一次），工作树留净。

NEWAPI-SSRF-BASEURL-FIX-DONE
