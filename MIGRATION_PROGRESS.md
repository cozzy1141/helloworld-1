# MIGRATION_PROGRESS — newapi → Cloudflare Workers

> 续跑说明：每次只做一小步；完成即更新本文件。网关 504 中断后从这里续跑。
> 最近更新：2026-11-23

## 阶段 1：对比分析 + 缺口补齐

### 步骤 1 — 现状确认（已完成）

- 工作目录：`/work/newapi`（执行端）；控制端 `/home/collin/newapi`
- 注意：该目录当前**不是 git 仓库**（`git status` 报 `not a git repository`），无法取 `git log`。改动仅保留在工作区。
- `DESIGN.md`：迭代 1–39 已完成（最新迭代 39：多密钥池按密钥自动禁用，v1.39.0）。
- `reports/upstream-gap-todo.md`：上游基准 `QuantumNous/new-api @ 185e1e5`（2026-11-22）。
- 最近一次本地回测：`reports/backtest-local.md`，2026-11-23T13:21:34Z，**970/970**。
- 已勾选 P0（9 项）：
  - `/v1/chat/completions` 渠道类型误选
  - `/v1/messages` 选路限制
  - 渠道 `type` 参与协议/鉴权分派
  - `/v1/responses/compact`
  - `/v1/alpha/search`
  - `/v1/tools/search`、`/v1/tools/fetch`
  - `GET /v1/models/{model}`
  - `/v1/images/edits`
  - `/v1/engines/{model}/embeddings`

### 步骤 2 — 依赖与本轮回测（已完成）

- `node v24.22.1`，`wrangler 4.162.0`（`node_modules/.bin/wrangler` 可用）。
- 本地 dev server `http://127.0.0.1:8787` 已在运行（`/api/status` 返回 200），无需重装依赖。
- 本轮回测：2026-11-23 跑 `tests/backtest.py --mode local`，**970/970 通过**，报告已刷新
  `reports/backtest-local.md|json`。基线保持全绿。

### 步骤 3 — 协议转换矩阵（已完成）

**已做：**

- 新增 `src/protocol_convert.js`（约 1100 行）：以 OpenAI chat-completions 为唯一规范中间格式，
  - 请求：OpenAI/Anthropic/Gemini/Responses → chat → 目标协议（system、多 content block、图片 base64/URL、tools、tool_use/tool_result、`max_tokens` 兜底 4096、stop 映射）；
  - 响应：Anthropic/Gemini/Responses → chat → 目标协议（文本、tool_calls、finish_reason/stop_reason、usage 归属）；
  - 错误：按客户端协议渲染 OpenAI/Anthropic/Gemini 错误信封；
  - 流式：`convertStream()` 读取上游 SSE → 规范 chunk → 客户端协议 SSE（5 组：Anthropic↔OpenAI、Gemini↔OpenAI、chat→Responses），finalize 在正常结束/上游读错误/客户端取消时恰好执行一次；
  - `installProtocolConverters()` 幂等注册 6 个方向到 `channel_adapter` 的 `registerConverter`/`conversionFor`。
- `src/channel_types.js` 新增 `channelSelectPlan()`：原生渠道优先，跨协议渠道仅作 fallback 且必须显式列出模型（`requireExplicitModel`），避免 catch-all 渠道吞掉其它协议流量（保护 `/v1beta` type-24 隔离回测）。
- `src/db.js::selectChannel` 支持 `requireExplicitModel`；`src/channel_failover.js` 支持 native/fallback 计划逐级选取。
- 接线（全部经 `relayChannelBinding()` → `channel_adapter` + `protocol_convert`）：
  - `/v1/chat/completions`：OpenAI→Anthropic/Gemini（含 SSE 转 OpenAI chunk）；
  - `/v1/messages`：Anthropic→OpenAI/Gemini（含 SSE 转 Anthropic event）；
  - `/v1beta/*`：Gemini→OpenAI/Anthropic（原生 type-24 优先，含 SSE 转 Gemini）；
  - `/v1/responses`：Responses→Anthropic/Gemini（经 chat 中间层；`/compact` 保持原生）。
- 新增 `tests/test_protocol_convert.mjs`（23 项，覆盖请求/响应/usage/错误/5 组 SSE/工具调用聚合/EOF 尾帧/计费 finalize），已加入 `npm run test:unit`。
- 健壮性补齐：跨协议上游 HTTP 200 + error 信封按客户端协议转成错误对象；OpenAI 增量 tool_call 参数合并为单个 Gemini functionCall；`identity` 以适配器 wire 为准（缺转换器时绝不把异协议渠道当同协议直通）；SSE 末尾无换行的 `data:` 行也能解析。
- `npm run test:unit`：**全部通过（0 NOT OK）**，含 channel_adapter 15/15、protocol_convert 23/23。
- `npm test`（本地回测）：**970/970 通过**（reports/backtest-local.md|json 于 2026-11-23T18:24Z 刷新，exit 0）。
- 最终验证：本地 wrangler dev（127.0.0.1:8787）已重启并加载新代码；未执行 `wrangler deploy`，未改 `wrangler.toml` 账号/域名，未接触任何密钥。

### 步骤 4 — 防御性修正三件套（进行中，2026-11-23）

> 续跑入口：本步骤全部改动只在工作区；中断后从这里继续。

**完成：**
- Responses `previous_response_id` 透传：`toChatRequest(RESPONSES)` 保留字段；chat 桥在
  Anthropic/Gemini 同线渠道上透传，跨线渠道显式 400（`code=conversion_error`，不扣费）。
  native 线原本整包透传。对齐上游 `relayconvert`（同线保留、跨线不支持 stateful 字段）。
- 软错误信封：`upstreamErrorEnvelope()` 识别 OpenAI/Anthropic/Gemini/兼容网关 2xx+error；
  chat/messages/responses 非流式 + 流式（错误帧 → 终止、`onUsage(usage,false)` 释放预扣、
  响应类 `response.failed`）；chat 软错误置 `noRetry` 直达 + `x-newapi-upstream-status`。
  转换流错误帧后丢弃后续帧（对齐上游 `failResponsesStream` 中止语义）。
- Gemini 流式工具参数累积：同名 `functionCall` 续帧深合并、`partialArgs` JSONPath 片段重建、
  EOF 未完成片段补发（对齐上游 `gemini_chat/to_oai_chat_resp.go`）。
- 顺手修复：Gemini 流式 JSON 回落路径把原生 Gemini 体重复转换（`{}` + `"finish_reason":null`）。
- 单测：`tests/test_protocol_convert.mjs` 新增 12 项（23 → 35）。
- e2e（`tests/backtest.py`，local-only mock）：pxr 渠道（同线 Responses 回显、
  跨线 400 不扣费、chat 软错误 200 + 头 + 无消费日志）、Gemini 片段 SSE 渠道（合并为一次
  tool_calls）。

**待做：**
- `tests/test_protocol_convert.mjs` 仍有 3 项 Gemini 累积用例失败（`convertStream` 内
  `ctx.geminiCallState` 在两帧之间被重置，已隔离复现，正在定位）。
- 全量回测（新增基线应为 973 项）待单元全绿后执行。

- 可选：为跨协议补一条 mock 上游端到端回测（OpenAI 请求 → type-14 渠道 / Gemini 请求 → type-1 渠道）。当前回测基线里早段存在 `models=''` 的 type-1 渠道，会按 native-first 命中，需专门隔离环境才能覆盖 fallback。

**阻塞 / 记录：**

- 无外部阻塞；未部署、未改 `wrangler.toml` 账号/域名、未接触密钥。
- 设计取舍：跨协议仅在“无原生渠道”时启用（native-first）。上游 new-api 直接按优先级混合选路；本仓库回测明确要求 `/v1beta` 只认 type-24，因此保留原生优先语义。
- 兼容性说明：Anthropic usage 无 reasoning 桶，跨协议流式计费时该字段会归零；OpenAI 上游 usage 的 cached 会按 Anthropic 语义拆分（input 不含缓存）。