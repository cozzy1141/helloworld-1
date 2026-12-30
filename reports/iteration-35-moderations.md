# 迭代 35 执行报告 — OpenAI 兼容内容审核 `/v1/moderations`（v1.35.0）

- 日期：2026-11-19
- 仓库：github.com/stickland1101/newapi（newapi.stickland.top）
- 对标上游：QuantumNous/new-api
- 功能分支：`feat/moderations-1.35.0`（基于最新 main / PR #44 v1.34.0）

## 1. 本轮选取的功能部分与对比结论

从上游 new-api 中选取**内容审核（Moderations）**能力做对比：

| 对比维度 | 上游 new-api | CF 版（迭代前） | 不足 |
| --- | --- | --- | --- |
| 路由 | `router/relay-router.go:164` `POST /v1/moderations` → `RelayFormatOpenAI` | `handleV1` 无该分支，落入 404 | OpenAI SDK `client.moderations.create()` 完全不可用 |
| 默认模型 | `middleware/distributor.go:519` 空模型填 `text-moderation-stable` | 无 | 即使补路由也会 unknown model |
| 定价 | `model_ratio.go:128` text-moderation-stable/latest = 0.1 | 目录无这些模型 | 无法计费 |
| 计费语义 | `relay/request_billing.go` 按 prompt token（completion=0） | 无 | — |

结论：这是**整条能力缺失**（非参数差异）。CF 版此前覆盖 chat / messages / responses / completions / embeddings / rerank / images / audio，唯独缺 `/v1/moderations`——这是 OpenAI 官方 SDK 的一等公民端点，常用于内容合规前置校验。

## 2. 实现内容

- `src/moderations.js`（纯函数，无 Worker/DB 绑定，可 Node 直测）：
  - `normalizeModerationRequest`：`input` 支持 string / string[]，空值/空元素/类型错误 fail-closed，≤128 条、单条 ≤8192 tokens；空 `model` 按上游回退 `text-moderation-stable`；omni 系列标记 `isOmni`。
  - `buildLocalModerationResponse`：确定性离线回显，11 类（omni 14 类）`categories` + `[0,0.1)` `category_scores`，omni 附 `category_applied_action`；`flagged:false`（离线路径不冒充真实分类器）。
  - `moderationUsageFromUpstream`：上游 usage 优先 + 脏字段 fail-safe，completion 恒为 0。
  - `moderationResponseError`：识别 HTTP 200 的 `{error}` 软错误与缺 results 响应。
- `src/index.js::handleModerations`：Bearer 鉴权 → 定价目录 → 令牌白名单 → 加权选路 + model_mapping + 多密钥池 → 原子预扣 → 上游 `/v1/moderations` 透传 / 离线回显 → 结算 + 消费日志，与其余 relay 完全对齐；加入 `isRelayPost` 限频列表；观测头 `x-newapi-moderation-{flagged,results}`。
- `src/catalog.js`：收录 4 个 moderation 模型（ratio 0.1，tag `moderation`）。
- `src/lib.js`：CORS 暴露 moderation 观测头。
- 版本号三处统一对齐 `1.35.0-cloudflare` / `cf-1.35.0`。

## 3. 回测（提交前必跑，全部实跑）

| 项目 | 结果 |
| --- | --- |
| `node tests/test_moderations.mjs` | 26/26 |
| `npm run test:unit` 全链路（含 moderation） | 通过 |
| 全量本地回测（含 37 项 moderation e2e） | **909/909，零 FAIL** |
| 计费 oracle | 离线 ceil(11/4)×10=30；上游透传 7×10=70；无 usage 回退 30 |
| HTTP 200 软错误 | 不结算、释放预扣、不写日志（日志数 before=after=17） |
| `node --check` / `py_compile` | 通过 |
| `wrangler deploy --dry-run` | 通过 |

新增 e2e 覆盖：定价目录、模型列表、鉴权 401、unknown model、6 项输入校验、离线响应结构、prompt-only 计费 oracle、观测头、批量/omni、确定性、白名单 403、配额不足 429、mock 上游透传 + flagged 头、usage 驱动计费、model_mapping、无 usage 回退、HTTP 200 软错误、非 2xx 错误透传、定价恢复。

## 4. PR 处理与部署

- **PR #45**（feat/moderations v1.35.0）：分支 `feat/moderations-1.35.0` → main。CI 设计为仅 push 到 main/beta 触发（PR 不触发），故合并前以本地 909/909 + dry-run 为门禁。
- 已合并（merge commit `52f9dec`）。合并触发 CI run `44390762660`：
  - `ci` job **全 success**（安装 → dry-run → 单测 → 本地 D1/Worker → 本地回测 909/909）。
  - `deploy-production`：部署（迁移 + secret + Worker）success、首次种子 success；生产域名 `/api/status` 实测返回 `1.35.0-cloudflare`，`POST /v1/moderations` 无效 key 返回 401（路由生效、非 404）。
- 线上回测 `744/775 passed（28 skipped）`，3 个 FAIL 均为迭代 33 报告已记录的**既有脆弱用例**（共享生产库状态污染/并发）：
  - `channels: model_mapping applied on upstream model`
  - `multi-key: exhausted pool yields to lower priority`
  - `logaudit: channel filter returns only that channel`
  - 本次新增 moderation 用例线上 **29/29 全通过**，与功能无关。建议后续单独 PR 将这 3 例在 `mode=='online'` 下记 SKIP（沿用项目既有模式），本次不扩大改动范围。
