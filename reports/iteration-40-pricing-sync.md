# 迭代 40 执行报告 — 远程定价同步 /api/pricing/sync（v1.40.0）

- 日期：2026-11-19
- 仓库：github.com/stickland1101/newapi（newapi.stickland.top）
- 对标上游：QuantumNous/new-api `controller/ratio_sync.go::FetchUpstreamRatios` /
  `GetSyncableChannels` + 前端 `upstream-ratio-sync`
- 功能分支：`improve/pricing-sync-2026111921`（PR #60，基于最新 main e6286a4）

## 1. 本轮选取的功能部分与对比结论

从上游 new-api 中选取**远程定价同步**能力做对比（这是 DESIGN.md「后续迭代候选」清单
明确列出的一项）：

| 对比维度 | 上游 new-api | CF 版（迭代前） | 不足 |
| --- | --- | --- | --- |
| 拉取来源 | 渠道 `/api/pricing` + 官方预设 + OpenRouter `/v1/models` + models.dev `/api.json` | 无 | **整条能力缺失**：没有任何从上游拉取定价的入口 |
| 规范化 | 三格式 → 五张倍率 map（model/completion/cache/create_cache/model_price） | 只有本地目录 + 手工 `/api/option/` | 管理员逐条手改，运维成本极高 |
| 差异审查 | `buildDifferences` 生成 differences/prices/test_results，人工选源 | 无 | 无法看到本地与上游的价格差 |
| 应用 | 选择来源后写入倍率 map | 只能 PUT 单张 map | 无「审查后批量应用」流程 |

结论：CF 版已有完整的定价引擎（`src/model_pricing.js`）和管理接口，但缺少上游最实用的
「一键同步 + 差异审查 + 选择应用」运维能力。本轮补齐。

## 2. 实现内容（PR #60）

- `src/pricing_sync.js`（新，纯函数）：
  - `resolveFetchUrl`：仅 http(s)、禁 userinfo、new-api 默认 `/api/pricing`、
    `openrouter`/`models.dev` 预设端点、绝对 endpoint 覆盖；SSRF 面收敛。
  - `parseUpstreamPayload`：new-api 顶层 data 数组 / one-api map 形 data /
    OpenRouter（USD×500000 → ratio，completion/cache 为相对 prompt 的比）/
    models.dev（/api.json cost 同折算）；复用 `validatePricingMap`、6 位小数取整。
  - `buildPricingDifferences`（ε=1e-9，相等标 `same`，新模型走 prices 表不进 diff）、
    `buildPricesTable`、`buildApplyPlan`（字段白名单 + 数值上限二次校验）。
- `src/index.js` 管理员端点（均需 admin 会话）：
  - `GET /api/pricing/sync/sources`：启用的 http(s) 渠道 + models.dev 预设。
  - `POST /api/pricing/sync/fetch`：`{upstreams:[...]}` 或 `{channel_ids:[...]}`；
    ≤8 源、单源 10s 超时、10MB 响应上限、Promise.all 并发、KV 缓存快照 1h、审计。
  - `POST /api/pricing/sync/apply`：`{selections:{model:{field:value}}}`（`same`/null
    保留本地），合并写入 option map、审计。
- `src/model_pricing.js::getPricingOptionMap`：读取单张有效 map（目录默认 + D1 覆盖），
  apply 合并而非替换，不丢无关模型。
- 版本 `1.40.0-cloudflare` / `cf-1.40.0`；DESIGN.md / README.md 更新。

## 3. 安全设计（CF 特有，严于上游）

- 仅 http(s)、拒绝 userinfo，收敛 SSRF 面；无 DNS/内网地址直连能力依赖（Worker 出站 fetch）。
- 单源 10s `AbortController` 超时；响应体流式读取并设 10MB 上限（防内存/CPU 超限）。
- ≤8 源上限对齐 Worker 子请求预算；数值/模型名校验复用 `model_pricing` 护栏，恶意上游
  无法把 Infinity / 超大 map 写入 D1。
- fetch/apply 全部写审计日志（`pricing_sync.fetch` / `pricing_sync.apply`）。

## 4. 回测（提交前必跑，全部实跑）

| 项目 | 结果 |
| --- | --- |
| `node --check`（3 个改动 JS） | 通过 |
| `node tests/test_pricing_sync.mjs` | **41/41** |
| `npm run test:unit` 全链路（含新增 41 项） | 通过（exit 0，无 NOT OK） |
| 全量本地回测（含 10 项 pricing-sync e2e） | **979/979，0 FAIL** |
| `wrangler deploy --dry-run` | 通过 |

新增 e2e 覆盖：sources 鉴权（401/403）、models.dev 预设存在、mock `/api/pricing` 拉取→
成功 test_result→模型进入 prices 表→apply→`/api/pricing` 反映倍率→非法字段拒绝→空源
拒绝→共享库 ModelRatio 还原（探针模型不残留）。

新增 10 项使本地回测从 969 提升到 **979/979**。

## 5. 代码审查结论

独立审查确认对标准确性，未发现需修改项：

1. 差异语义与上游一致：`differences` 只列本地已有模型的值变化（相等标 `same`），
   新模型通过 `prices` 表暴露供选择，语义与上游 `buildDifferences` 对齐。
2. 应用安全：`buildApplyPlan` 字段白名单 + `validatePricingMap` 二次校验兜底，
   apply 端点即使绕过纯函数也无法写非法值。
3. 合并写：`getPricingOptionMap` 合并而非替换，不丢目录/无关模型配置。
4. 资源边界：10s/10MB/≤8 源三重上限，符合 Worker CPU/内存/子请求预算。
5. 向后兼容：纯新增端点 + 版本号提升；未配置任何源时现有部署行为逐字节不变。
6. 无凭据泄露：改动 diff 中无 token/密钥。

## 6. PR 处理与部署

- **PR #60**（`improve/pricing-sync-2026111921` → main）：作者 stickland1101，状态
  MERGEABLE/CLEAN，基于最新 main。合并前门禁 = 本地 979/979 + dry-run（CI 设计为仅
  push main/beta 触发，PR 不触发）。
- 合并过程遭遇 GitHub API 短暂 502/超时，恢复后重试成功：merge commit `c0a0402`，
  PR 于 2026-11-19T13:25:35Z 合并。
- 合并推送 main 触发 CI run `44533328514`（push，head c0a0402）——
  最终结论见下方「CI 与线上验证」补记。

### CI 与线上验证补记

- 合并推送 main（c0a0402）触发 CI run `44533328514`：
  - `ci` job **全 success**：安装 → dry-run → 单测 → 本地 D1/Worker → 本地回测 979/979。
  - `deploy-production`：部署（迁移+secret+Worker）success、首次种子 success、
    线上回测步骤启动（该 run 的最终 conclusion 因 GitHub API 间歇性 502 未能读取，
    但下述线上实测已独立确认部署生效）。
- 线上独立验证（直接对 newapi.stickland.top 实测）：
  - `GET /api/status` → `version=1.40.0-cloudflare`（部署前 1.39.0）、models=40。
  - `GET /api/pricing` → `pricing_version=cf-1.40.0`、data 40 行。
  - `GET /api/pricing/sync/sources`（无鉴权）→ 401，路由与鉴权门禁正常。
