# 迁移会话 #6 · GAP-005a + GAP-005b + GAP-025a：渠道注册表接线 / 请求生命周期 / 字段补齐

- 日期：2026-11-25
- 分支：`migration/exec-20261124`（**未提交**）
- 上游基准：QuantumNous/new-api @ `185e1e5`（执行端无 `/tmp/upstream-new-api`，按 SHA 从 GitHub raw 取 `model/channel.go`、`relaykit/dto/channel_settings.go` 对照）
- 范围：只做 GAP-005a（选路 + setting 列）、GAP-005b（OpenAI 线 `attempt` 生命周期接线）、GAP-025a（渠道字段补齐）；未触碰 015b/054a/#4/#5 的文件

## 1. 结论速览

| 项 | 状态 |
|---|---|
| `channel_adapter.js::adapterForChannelType` 解析 Azure/Ollama/Bedrock/Cohere（及 Vertex） | ✅ 返回 `native_adapters.js` 的 provider 适配器 |
| `channel_types.js::channelSelectPlan('openai')` 带注册表 native 层 | ✅ `native: [OpenAI 兼容层, 注册表层]`，注册层 `requireExplicitModel` |
| `db.selectChannel` 理解多 native 层计划 | ✅ 按层顺序选；显式模型命中，`models` 为空不吸收流量 |
| `other/setting/settings` 三列 DDL + `CHANNEL_UPDATABLE` + `selectChannel` SELECT + `normalizeChannel` 校验 | ✅ |
| GAP-025a 全部 10 列（tag/auto_ban/status_code_mapping/param_override/header_override/used_quota/openai_organization/test_time/other_info/channel_info） | ✅ 同一条幂等迁移流程 |
| `index.js` OpenAI `attempt` 走 `prepareRegisteredRequest` / `completeRegisteredResponse` / `prepareRelayStream` | ✅ 含非流式、soft error、SSE/NDJSON/AWS eventstream 流、key 自动禁用索引 |
| `tests/test_native_channel_adapters.mjs` 的 SKIP 段 | ✅ 变为真实断言并通过（余 1 项既存 bedrock 签名 oracle 失败，见 §7） |
| 完整回测 | ✅ **974/981**，与基线完全一致，无新增回归 |

> 重要副作用修复：`src/channel_registry_gap005.js` 里 `channelAdapter.adapterForChannelType = …` 这类“给 import 绑定赋值”的写法在 Node 里能跑，但 **esbuild/workerd 直接构建失败**。这会让 `wrangler dev` 停摆（本次会话开始时共享 `:8787` 正是因此不响应）。已改为通过既有的 `assignLive(ns, name, value)` 运行时辅助函数赋值，语义不变，构建恢复。

## 2. 上游对照表（基准 185e1e5）

| 上游 | 本地方案 | 说明 |
|---|---|---|
| `relay/relay_adaptor.go::GetAdaptor(apiType)` → `relay/channel/<provider>/adaptor.go` | `channel_registry_gap005.js::REGISTRY = {3,4,33,34}` → `channels/native_adapters.js` | 按渠道类型取 adapter；`channel_adapter.js` 也直接查同一张 native 表 |
| `model/channel.go::Other string` | `channels.other TEXT NOT NULL DEFAULT ''` | 保留上游裸字符串语义（Azure api-version / Bedrock·Vertex region） |
| `model/channel.go::Setting *string`（`dto.ChannelSettings`） | `channels.setting TEXT NOT NULL DEFAULT '{}'` | JSON 对象；proxy/http_protocol/ollama_openai_chat 等 |
| `model/channel.go::OtherSettings`（column `settings`，`dto.ChannelOtherSettings`） | `channels.settings TEXT NOT NULL DEFAULT '{}'` | JSON 对象；azure_responses_version/aws_key_type/… |
| `middleware/distributor.go`：Azure `c.Set("api_version", channel.Other)`；Vertex region 同理 | `channel_setting.js::channelOptions()` | 分层 `settings < setting < other`，裸字符串写到该类型主选项 |
| `model/channel.go::Tag *string`（index） | `channels.tag TEXT DEFAULT ''` | |
| `AutoBan *int`（default 1） | `channels.auto_ban INTEGER DEFAULT 1` | |
| `StatusCodeMapping *string`（varchar 1024） | `channels.status_code_mapping TEXT DEFAULT ''` | 对象/JSON 文本均可 |
| `ParamOverride *string` / `HeaderOverride *string` | `param_override` / `header_override TEXT DEFAULT ''` | |
| `UsedQuota int64` | `channels.used_quota INTEGER DEFAULT 0` | |
| `OpenAIOrganization *string` | `channels.openai_organization TEXT DEFAULT ''` | |
| `TestTime int64` | `channels.test_time INTEGER DEFAULT 0` | |
| `OtherInfo string` | `channels.other_info TEXT DEFAULT ''` | |
| `ChannelInfo ChannelInfo`（`gorm:"type:json"`） | `channels.channel_info TEXT DEFAULT '{}'` | 本 build 已有独立 multi_key_* 列，这里只补 JSON 容器 |

## 3. 复用取舍

| 候选 | 采用？ | 理由 |
|---|---|---|
| 迭代 C 的 `channels/{azure,ollama,bedrock,cohere}.js` + `native_adapters.js` | ✅ | URL/鉴权/SigV4/eventstream/流/错误映射已完成，纯 WebCrypto/标准库，0 新依赖 |
| `channel_registry_gap005.js` 的 `prepareRegisteredRequest` / `completeRegisteredResponse` / `prepareRelayStream` / `REGISTRY` | ✅ 原样复用 | 正是为本接线准备的稳定门面 |
| `channels/native_adapters.js::prepareNativeRequest` 单独使用 | ❌ | 已知丢 `request.url`；只在 `prepareRegisteredRequest` 内部做校验/元数据 |
| `channels/registry.js::prepareNativeRequest` | ❌ | 读不存在的 `prepared.request.url`（C 已证实） |
| `channel_setting.js` 的解析/校验/序列化 | ✅ 原样复用 | `normalizeChannel` 只调用 `serialiseChannelSettingColumn` / `validateChannelSettings` |
| ESM loader hook / 命名空间补丁 | ❌（生产） | workerd 不支持 `node:module`；真实接线后不再需要 |
| 新增 schema 校验库（zod 等） | ❌ | 13 列、十余键，手写校验足够，避免 Worker bundle 增依赖 |
| 迁移框架 | ❌ | 沿用 `migrate.py::MIGRATIONS`（逐列 `pragma_table_info` 检查），**不写裸 ALTER**（#3r3 教训） |
| 把 `WIRE_*` / 渠道类型常量放进新的叶子模块 | ✅（新增文件） | 唯一无侵入地打破 GAP-005 引入的 ESM 循环 TDZ 的办法，见 §4.1 |

## 4. 关键实现

### 4.1 ESM 循环与 TDZ（新增两个叶子模块）

接线后出现静态循环：

```
channel_adapter.js → channels/native_adapters.js → channels/common.js → channel_adapter.js
channel_adapter.js → channel_types.js → channel_registry_gap005.js → channel_adapter.js
channels/vertex.js / bedrock.js → protocol_convert.js → channel_adapter.js
```

`channels/azure.js` 在模块求值时就读取 `WIRE_OPENAI`，而该 `const` 原本声明在 `channel_adapter.js` 里；当 `native_adapters.js` 或某个 provider 模块作为入口（单元测试就是这样）时，循环会让它处于 TDZ，Node/workerd 都报 `Cannot access 'WIRE_OPENAI' before initialization`。

修复（不改变任何公开 API）：

- 新增 `src/wire_protocol.js`：只放 `WIRE_OPENAI/ANTHROPIC/GEMINI`，零 import。`channel_adapter.js` 与 `channels/common.js` 都从这里取并原样 re-export。
- 新增 `src/channel_constants.js`：渠道类型 id、`OPENAI_INCOMPATIBLE_CHANNEL_TYPES`、`isOpenAICompatibleChannelType`，零 import。`channel_types.js` re-export，公开 API 不变。
- `channel_adapter.js` 直接查 `nativeAdapterFor(type)`，不静态 import registry。`REGISTRY` 的值本来就是同一批 `NATIVE_ADAPTERS` 对象，所以 `adapterForChannelType(type) === adapterForChannelTypeEx(type).source`。
  - 偏差说明：任务写的是“以 `adapterForChannelTypeEx` 为前置”。**静态** import `channel_registry_gap005.js` 会经 `protocol_convert.js` 形成上述 TDZ（已实测），因此改为走同一对象的 native 表；行为与 `Ex(...).source` 完全一致。`REGISTERED_CHANNEL_TYPES` 仍是选路唯一来源。
- `channels/common.js` 仅改 import 来源为 `../wire_protocol.js`（re-export 不变）。这是唯一一处超出任务授权清单的源码改动，属于解除构建/加载死锁的必要修改。

### 4.2 选路（GAP-005a）

- `channel_types.js::channelSelectPlan(protocol)`：**仅 `openai`** 委托给 `channelSelectPlanFor`；`responses` 与其它协议保持原计划。
  - 原因：GAP-005b 只接了 OpenAI chat 的 `attempt`。`/v1/responses` 的上游 URL 构造尚不能承载 Azure deployment / Cohere 默认 host，若让它选中注册渠道会变成“错误 wire”。注册表本身仍能表达 responses 计划，留给后续接线。
- `db.js::selectChannel`：
  - 抽出 `pickChannelFromRows`（原逻辑逐字节保留）。
  - `selectionTiers(opts)` 接受：单 opts（旧行为）、opts 数组、`{native: [...], fallback: [...]}`、`{native: {...}, fallback: [...]}`。
  - 按层顺序返回第一个有候选的层；层内仍是最低优先级最高层 + 加权随机 + 多 Key 池耗尽标记。
  - SELECT 增加 `other, setting, settings`。
- 验收语义：注册层 `requireExplicitModel: true` —— 显式列出模型的 Azure/Ollama/Cohere 会被选中；`models` 为空（即使 priority 更高）**永不**吸收 OpenAI 流量。

### 4.3 请求生命周期（GAP-005b，`src/index.js` `attempt`）

- 在 echo 短路之前解析 `registered = adapterForRegisteredType(channel.type)`；echo 条件改为 `!ctx.upstream && !registered` —— Cohere/Bedrock 合法地使用空 `base_url`。
- 注册渠道分支：
  1. `prepareRegisteredRequest({...channel, key: registeredKey}, {baseUrl, apiKey, model, body, stream, kind:'chat', clientWire:'openai', fetch})`
  2. `fetch(prepared.url, {method, headers, body})`
  3. 流式且响应为 SSE / NDJSON / JSONL / AWS eventstream → 返回原始 `Response`，外层用 `prepareRelayStream` 转 OpenAI chunk（`onUsage` 恰好一次 → 结算）。
  4. 否则 `completeRegisteredResponse` 统一处理非 2xx、2xx soft error、成功解析。
  5. 本地错误（`ChannelError`）→ `noRetry`；凭据拒绝（`ChannelUpstreamError`）→ 可重试/可禁用；`keyIndex` 继续供按 Key 自动禁用。
- **安全修正（e2e 发现）**：`attempt` 的 `upstreamKey` 在渠道 key 为空时会回退到**客户端的新 API token**。注册渠道改用 `registeredKey = keySel.key || env.UPSTREAM_API_KEY || ''`，绝不把客户端 token 发给 provider（Ollama 空 key 时不再发 `Authorization`）。

### 4.4 字段与迁移（GAP-005a/025a）

- `schema.sql`：`channels` CREATE TABLE 增加 13 列。
- `scripts/migrate.py::MIGRATIONS`：13 条 `('channels', col, ddl)`，走 `pragma_table_info` 存在性检查；**未**放进 `TOLERANT_MIGRATIONS`（避免裸 ALTER）。已在共享本地 D1 执行 `python3 scripts/migrate.py --local`，13 列全部 `added OK`。
- `db.js`：`CHANNEL_COLUMNS` 加 13 列；`createChannel` INSERT 加 13 列（带上游默认值）；`CHANNEL_UPDATABLE` 加 13 列。
- `index.js::normalizeChannel`：解析/范围校验 10 个 GAP-025a 字段；`other/setting/settings` 用 `channel_setting.js` 序列化 + `validateChannelSettings`（proxy 协议、http_protocol、region/api-version 等）联合校验，非法返回 400。

## 5. 改动文件清单

| 文件 | 类型 | 内容 |
|---|---|---|
| `src/channel_adapter.js` | 改 | `adapterForChannelType` 先查 native 表；re-export `nativeAdapterFor`；`WIRE_*` 改从叶子模块取 |
| `src/channel_types.js` | 改 | `channelSelectPlan('openai') → channelSelectPlanFor`；常量 re-export |
| `src/channel_constants.js` | **新增** | 渠道类型 id / OpenAI 兼容矩阵（零 import） |
| `src/wire_protocol.js` | **新增** | `WIRE_*` 叶子常量（零 import） |
| `src/channels/common.js` | 改（必要） | `WIRE_*` import 来源改为 `../wire_protocol.js`（re-export 不变） |
| `src/channel_registry_gap005.js` | 改（必要） | 5 处“给 import 绑定赋值”改为 `assignLive(...)`，修复 esbuild/workerd 构建失败 |
| `src/db.js` | 改 | `CHANNEL_COLUMNS` / `createChannel` / `CHANNEL_UPDATABLE` / `selectChannel`（分层） |
| `src/index.js` | 改 | 新 import；`normalizeChannel` 校验；`attempt` 注册渠道生命周期；流分支；echo/key 修正 |
| `schema.sql` | 改 | 13 列 |
| `scripts/migrate.py` | 改 | 13 条幂等列迁移 |
| `tests/test_gap005_wiring.mjs` | **新增** | 选路/适配器/setting/迁移/生命周期 + 流转换，12 项 |
| `tests/test_channel_adapter.mjs` | 改 | 3/4/33/34/41 从“不支持”改为“解析到 provider adapter”（行为按任务变更） |
| `tests/test_gap005_registry.mjs` | 改 | 集成后过时的“未接线”断言 → 真实接线断言（3 处） |
| `tests/test_gap005_loader_hook.mjs` | 改 | Vertex 经 base resolver 可达（1 处） |
| `package.json` | 改 | `test:unit` 追加 GAP-005 测试（不含 `test_native_channel_adapters`，因其有 1 项既存失败） |
| `reports/backtest-local.{json,md}` | 生成 | 回测输出（未提交） |

未改：`tests/backtest.py`、`src/responses.js`、`src/protocol_convert.js`、`src/auth/session.js`、`src/security/*`、`src/dashboard_billing*.js`、`src/tasks/*`、`src/channel_setting.js`（原样复用）。

## 6. 测试

### 6.1 单元/模块

| 测试 | 结果 |
|---|---|
| `test_channel_types.mjs` | 12/12 |
| `test_channel_adapter.mjs` | 16/16 |
| `test_native_channel_adapters.mjs` | **20 passed / 1 failed**；集成 SKIP 段已变为 PASS（2 项：native 类型解析 + probe 可达） |
| `test_channel_azure.mjs` | 24/24 |
| `test_gap005_channel_azure.mjs` | 24/24 |
| `test_channel_ollama.mjs` | 8/8 |
| `test_channel_bedrock.mjs` | 9/9 |
| `test_channel_cohere.mjs` | 7/7 |
| `test_gap005_registry.mjs` | 15/15 |
| `test_gap005_loader_hook.mjs` | 4/4（node --test） |
| `test_gap005_wiring.mjs`（新增） | 12/12 |
| `npm run test:unit`（含新增 GAP-005 项） | **exit 0** |

唯一失败：`bedrock: authHeaders signs exactly the body about to be sent (independent oracle)` —— 迭代 C 报告 §10 已记录的既存失败（本会话未改 bedrock/native_adapters）。SKIP→PASS 的验收点已满足。

### 6.2 端到端（隔离实例，非共享 DB）

隔离 `wrangler dev :8799` + 独立 `--persist-to /tmp/w5-state` + 本地 mock Ollama（`127.0.0.1:8899`），D1 直插 user/token/两个 type-4 渠道：

- `ollama-e2e`：`models=e2e-llama`，priority 100，base_url 指向 mock；
- `ollama-catchall`：`models=''`，priority **500**（更高），base_url 指向未监听端口。

请求 `/v1/chat/completions`（`model=e2e-llama`）：

| 场景 | 结果 |
|---|---|
| 非流式 | 200，`content=e2e-ok`，`usage=5+2`，`x-newapi-channel: ollama-e2e#1`（未选高优先级 catch-all） |
| 流式 | 200 SSE，`content` 依次 `e2e-`/`stream`，5 帧 + `[DONE]`（NDJSON→OpenAI SSE 在真实 Worker 内完成） |
| mock 收到的请求 | `POST /api/chat`，body 含 `model=e2e-llama`、`stream` 正确；**`authorization: null`**（客户端 token 未外泄） |
| `model=nope-xyz`（catch-all 不吸收） | 400 `unknown model`，mock 无调用 |

隔离实例与 mock 已停止，`/tmp/w5-state` 已删除；共享 `:8787` 仍在并返回 200。

### 6.3 完整回测

| 轮次 | 命令 | 结果 |
|---|---|---|
| 基线（任务给定） | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | 974/981 |
| 本会话（接线后，两次） | 同上 | **974/981**，失败集合与基线完全相同 |

7 项失败均为已知项：3 条 session cookie oracle（`oracle verifies session signature` / `self uid == oracle uid` / `oauth callback`）+ 3 条 pxr + 1 条 gemini-stream。**无新增 FAIL**。

## 7. 已知限制 / 后续

- `/v1/responses`、embeddings/rerank/completions 的选路仍走 `channelSelectOptions`，不会选注册渠道；GAP-005b 只接了 OpenAI chat `attempt`。后续若要扩展，需分别接对应 relay 的请求构造。
- Vertex(41) 不属 GAP-005 选路（GAP-006），但 `adapterForChannelType(41)` 已可通过共享 native 表解析（`test_native_channel_adapters` 要求）。
- `channelView` 未输出新增字段；本任务只要求 schema/migrate/白名单/normalize。若管理端需要回显，可在 `channelView` 加 `channelSettingView`（后续小改）。
- 部署前必须执行 `python3 scripts/migrate.py --remote`；否则 `CHANNEL_COLUMNS` 新增列会让渠道查询失败。
- `test_native_channel_adapters` 的 bedrock oracle 失败为既存问题，未在本任务范围内修复。
- **未提交**：工作区改动全部保留，未 `git add`/`commit`。
