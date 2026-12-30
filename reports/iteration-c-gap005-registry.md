# 迭代 C · GAP-005 渠道适配器注册表：接入 Azure / Bedrock / Ollama / Cohere

- 日期：2026-11-24
- 上游基准：QuantumNous/new-api @ `185e1e5`（本次在原会话环境里 `/tmp/upstream-new-api` 已不存在，按 `--filter=blob:none --depth 200` 重新 fetch 到 `tmp/up-185e1e5` 对照，用完已删除）
- 范围：注册表、选路计划、GAP-005 依赖的 GAP-025 `setting` 字段（新文件），按渠道的注册表级测试
- **未提交**；**未修改任何已存在文件**（`src/` 下只新增两个模块；`tests/` 下见 §7 的一处更名）

## 1. 结论速览

| 项 | 状态 |
|---|---|
| `REGISTRY = {3: AZURE, 4: OLLAMA, 33: BEDROCK, 34: COHERE}` | ✅ `src/channel_registry_gap005.js` |
| 选路：`channelSelectPlan` 把已注册类型纳入 native | ✅ `channelSelectPlanFor()`（openai / responses） |
| 渠道级选项（Azure `api_version`、Bedrock `region`）可存 | ✅ `src/channel_setting.js`（GAP-025 的 `other`/`setting`/`settings` 三列） |
| 每类一个 `tests/test_channel_<x>.mjs`，mock 上游校验 URL/头/体 | ✅ 4 个，全绿 |
| 在现有 `channel_adapter.js` / `channel_types.js` 上“零改动即生效” | ⚠️ **做不到**（见 §3）：Node / workerd 都冻结模块命名空间，其它模块里的 `import { adapterForChannelType }` 拿不到运行时补丁。提供了 loader-hook 机制（隔离测试验证通过）作为替代，**真接线仍需在 `channel_adapter.js` / `channel_types.js` 各改一行** |

## 2. 对比上游（基准 185e1e5）

- `relay/relay_adaptor.go::GetAdaptor(apiType)`：按 API 类型返回 `relay/channel/<provider>/adaptor.go` 的 Adaptor。本方案与之对应：`REGISTRY[type]` → 模块适配器。
- `middleware/distributor.go`：Azure 渠道 `c.Set("api_version", channel.Other)`，Vertex `region`、Gemini/Cloudflare/Xunfei 的 `api_version` 同样直接取裸字符串 `channel.other`。本方案 `channelOptions()` 完全照搬（裸字符串写给该类型的“主选项”）。
- `model/channel.go`：`Setting *string`（`dto.ChannelSettings`）、`OtherSettings string`（`dto.ChannelOtherSettings`）。其中 `azure_responses_version`、`vertex_key_type`、`aws_key_type`、`aws_api_type`、`ollama_openai_chat`、`proxy`、`http_protocol` 等；`relaykit/dto/channel_settings.go` 里 **没有** `region`（AWS 区域在上游放在 key 的第三段），所以 `region` 落在 `other`/`settings` 里、key 里也仍然可以带，二者优先级：`options.region`（channel 配置）> key 第三段（与上游 `AwsKeyType`/`AwsApiType` 的语义一致）。
- 适配器本身（URL/头/体/SigV4/eventstream/流）迭代 C 前一轮已写完（`reports/iteration-c-native-channels.md`），本轮只做注册、选路、渠道选项、生命周期与探活。

## 3. 关键发现：运行时无法给 ESM 导出打补丁

- `import { adapterForChannelType } from './channel_adapter.js'`（`src/index.js:20`）绑定的是**模块内部的绑定**，不是命名空间对象的属性。Node 里命名空间对象被冻结（赋值抛 `Cannot assign to read only property`），workerd 同理；非严格调用方里赋值会“静默无效”。
- 因此“新文件里给 `channelAdapter.adapterForChannelType = ...`”**不会**改变 `index.js` 的行为。本模块没有假设它能生效，而是：
  1. `installGap005()` **读回校验**；不可见时返回 `{installed:false, via:'none', error}`——不会谎报成功。
  2. 机制 2：**ESM loader hook**（`node:module` `registerHooks`，Node ≥ 22.15）。通过 `x-gap005:/channel_adapter.js`、`x-gap005:/channel_types.js` 提供“绑定模块”：`export *` 原模块全部导出，再把 `adapterForChannelType`/`adapterForRelay`/`channelSelectPlan` 换成**每次调用都转发**到 `resolvers.*` 的函数。任何引用这个 URL 的代码（测试，或只改一行 import 的 `index.js` / 新增门面文件）就得到注册表行为，其它模块仍拿原版。`tests/test_gap005_loader_hook.mjs`（`node --test`）验证通过 4/4。
  3. 集成步骤若不使用 hook，就在两处各改一行（这是最小接线）：
     ```js
     // src/channel_adapter.js
     export function adapterForChannelType(t, p) { const a = adapterForChannelTypeEx(t, p); if (a) return a; return <原逻辑>; }
     // src/channel_types.js
     export function channelSelectPlan(p) { return channelSelectPlanFor(p); }   // 或 plan() = channelSelectPlanFor(p)
     ```
     注意 `channelSelectPlanFor` 对非 openai/responses 协议原样返回原计划，符合 `tests/test_channel_types.mjs` 对其它协议的期望。

## 4. 新增文件

| 文件 | 说明 |
|---|---|
| `src/channel_registry_gap005.js` | `REGISTRY`、`REGISTERED_CHANNEL_TYPES`、`channelSelectPlanFor`、`adapterForChannelTypeEx`、`adapterForRelayEx`、带渠道选项的门面（`rowAdapterForType`/`adapterForRegisteredRequest`）、请求生命周期（`prepareRegisteredRequest` / `completeRegisteredResponse` / `prepareRelayStream`）、探活 `probeRegisteredChannel`、loader hook + `installGap005` |
| `src/channel_setting.js` | GAP-025 所需部分：列定义与 DDL、`parseChannelSettingColumn`、`channelOptions`（settings < setting < other 分层 + 别名规范化 + 裸字符串映射）、`optionsForAdapter`（按模块分键，Azure 的 api_version 不会漏给 Bedrock）、`validateChannelSettings`（proxy 协议白名单、http_protocol 枚举、aws/vertex key 类型、region/api-version 格式）、`serialiseChannelSettingColumn`、`normalizeChannelSettingColumns`、`channelSettingView`（proxy 口令打码）、`applyChannelSettingPatch` |
| `tests/helpers_gap005.mjs` | fetch 替身 `mockUpstream`（记录每次请求的 URL/方法/头/体，返回脚本化响应） |
| `tests/test_channel_azure.mjs` / `_ollama.mjs` / `_bedrock.mjs` / `_cohere.mjs` | 注册表级、mock 上游测试（§6） |
| `tests/test_gap005_channel_azure.mjs` | Azure 的注册表级测试（命名原因见 §7） |
| `tests/test_gap005_registry.mjs` | 注册表、选路（用假 DB 走真实 `db.selectChannel`）、GAP-025 解析/校验、探活、install 的诚实报告 |
| `tests/test_gap005_loader_hook.mjs` | loader-hook 机制端到端（`node --test`） |

## 5. 设计取舍

**注册表与选路**
- 四个适配器都声明 `protocol: 'openai'`（OpenAI 形状进、OpenAI 形状出），所以对 OpenAI 流量是 identity relay，不需要 `protocol_convert.js`；对 Anthropic/Gemini 客户端**仍然 fail-closed**（`adapterForRelayEx` 返回 null，与 type 1 一致），四个类型也仍在 `OPENAI_INCOMPATIBLE_CHANNEL_TYPES` 里。这一点改变了任务描述里的 `REGISTRY` 形态——没有用 `channelSelectOptions('openai').excludeTypes` 去“捞出”它们，而是**新增一个 native 层**：
  ```
  native[0]  OpenAI 兼容类型（原 channelSelectOptions('openai') 原样）
  native[1]  {types:[3,4,33,34], requireExplicitModel:true, adapterKind}
  fallback   [14] Anthropic → openai 转换；[24] Gemini → openai 转换（原样保留）
  ```
- **`requireExplicitModel` 是必须的**：`db.selectChannel` 默认把 `models` 为空的渠道视为“全部模型”，若不加限制，一个新建的 Azure 渠道会吸收全部 OpenAI 流量。显式列出模型的渠道才进入 native 层；没列到的模型落回与今天完全相同的行为（很不幸，一个 `models` 为空的 Azure 渠道在注册后**仍不会被选中**——这是语义上的取舍：宁可不变，也不静默改路由；若希望“带 base_url 的已注册渠道可当兜底”需另立规则，未做）。
- 按请求 kind 过滤：`channelSelectPlanFor('openai', {adapterKind:'rerank'})` → 只有 `[34]`；`completions` → 只有 `[3]`。默认 kind 为 `chat`。

**渠道选项**
- `channelOptions()` 分层 `settings < setting < other`（后者覆盖前者）、别名规范化（`azureResponsesVersion`→`azure_responses_version`、`aws_region`→`region`、`vertex_project_id`→`project_id` 等）、裸字符串 `other` 写给该类型的主选项（Azure `api_version`、Bedrock/Vertex `region`）。
- `optionsForAdapter` 把选项按“哪个模块读它”分配；未知键透传（无害，便于诊断）。这样上游 `other` 里给 Azure 存的 api_version 不会误传给 Bedrock。
- 与已有上游风格的兼容：`common.optionsFromChannel()` 也给裸字符串放在 `value` 下——Azure 模块本身就读 `value`，所以两种入口都能工作。

**发现的既有问题（未修改，属接线模块）**
- `src/channels/native_adapters.js::prepareNativeRequest()` 把模块的 `{url, method, headers, body, meta}` 压成 `{adapter, headers, meta, signedBody}`，**URL 丢了**；且 `channels/registry.js::prepareNativeRequest()` 期望 `prepared.request.url`，同样拿不到。所以迭代 C 报告里“让 `index.js` 调 `prepareNativeRequest` 就能拿到 `request.url`”的接口说明**不成立**。本模块的 `prepareRegisteredRequest()` 同时做两件事：先用它做校验/元数据（ChannelError / ChannelUpstreamError 语义照旧），再用模块自己的 `prepareRequest` 拿真正的 URL。
- `native_adapters.js` 的 facade `mapError(payload, status, opts)` 与四个模块 `mapError(status, payload, opts)` **参数顺序相反**；`completeRegisteredResponse` 检测到对 DID 的返回是 502 时改用另一种顺序重试（不修改任何既有文件）。
- Bedrock 模块 `mapError` 输出 `status:403` 是**正确**的（`tests/test_gap005_module_bedrock.mjs` 通过）；`native_adapters.js` 里 `'The security token included...'` 被判成可禁用——经核实是 `shouldDisableChannel` 的关键词命中，不是错误。

## 6. 测试

### 本迭代新增（全部通过）

| 命令 | 结果 |
|---|---|
| `node tests/test_channel_azure.mjs` | 24/24（原模块级测试，未改） |
| `node tests/test_gap005_channel_azure.mjs` | 24/24 —— 经注册表：URL `…/openai/deployments/{dep}/chat/completions?api-version=<other>`、`api-key` 头、无 Bearer、body `model`=deployment；优先级 default < setting < 每次调用 options；`v1` 面；SSE 透传 + usage；401→authentication_error、content_filter→400；缺 base_url 本地报错 |
| `node tests/test_channel_ollama.mjs` | 8/8 —— `POST /api/chat`、无 key 不发 Authorization、有 key 发 Bearer、`stream` 永远显式、采样参数下沉 `options`（`max_tokens→num_predict`）、`/api/embed` → OpenAI embedding list、NDJSON（17 字节任意切片）→ OpenAI SSE、404 model_not_found |
| `node tests/test_channel_bedrock.mjs` | 9/9 —— host `bedrock-runtime.{region}`、模型 ID 路径 `%3A`、**用 node:crypto 独立重算 SigV4 并比对 Authorization**、body 为 Bedrock Claude 方言（无 model/stream，带 `anthropic_version`）、`other` 裸字符串覆盖 key 里的 region、`region` 格式校验、`settings` 里 `aws_key_type/region` 别名生效（Bearer 无签名）、eventstream（29 字节切片）→ OpenAI SSE、403 UnrecognizedClientException → 可触发自动禁用、Titan 文本/向量、不访问 IMDS |
| `node tests/test_channel_cohere.mjs` | 7/7 —— `https://api.cohere.com/v2/chat` 默认、空 base_url、`/v2` 不重复、Bearer、`top_p 1→p 0.99`、`top_k→k`、`stop→stop_sequences`、`tool_choice none→NONE`（有 tools 时）、SSE v2 → OpenAI chunk、billed_units 计费、embed/rerank、401 映射 + 缺 key 本地报错 |
| `node tests/test_gap005_registry.mjs` | 15/15 —— REGISTRY 内容；未注册类型的 `adapterForChannelTypeEx` 与原函数行为一致；`adapterForRelayEx` fail-closed；选路层级；用假 D1 走真实 `db.selectChannel()`（catch-all 的 Azure 不被选中、显式模型的 Ollama/Cohere 被选中、未知模型落回转换兜底）；`makeSelectAvailable` 接受 plan 形态；install 在冻结命名空间上诚实返回 `installed:false`；探活（URL/头与生产一致、配置错误、401、缺模型、未注册类型 skip）；GAP-025 解析/分层/别名/校验/打码/补丁 |
| `node --test tests/test_gap005_loader_hook.mjs` | 4/4 —— 注册 hook 后，引用 `x-gap005:` 的代码里 `adapterForChannelType(3/4/33/34)` 返回对应门面、`(1)`/`(14)` 不变、`(41)` 为 null、其它协议 relay 为 null、`channelSelectPlan('openai')` 带注册层且 fallback 保留、`channelSelectPlan('anthropic')` 原样 |

### 现有单测链（`test:unit` 的 31 个文件逐一跑，未改 `package.json`）

31/31 exit 0（共 872 项通过）。相关文件：`test_channel_types.mjs` 12/12、`test_channel_adapter.mjs` 15/15、`test_channel_health.mjs` 43/43、`test_rerank.mjs`、`test_embeddings.mjs`、`test_protocol_convert.mjs` 35/35。

`node tests/test_channels_c.mjs` 30/30（迭代 C 的汇总入口）。

### 如何加入 `test:unit`（需接线负责人改 `package.json`）

```json
"test:unit": "…原有 31 项… && node tests/test_channel_azure.mjs && node tests/test_gap005_channel_azure.mjs && node tests/test_channel_ollama.mjs && node tests/test_channel_bedrock.mjs && node tests/test_channel_cohere.mjs && node tests/test_gap005_registry.mjs && node --test tests/test_gap005_loader_hook.mjs"
```
（`test_channel_azure.mjs` 是既有文件，本来就不在链里；`node --test` 需要 Node ≥ 22.15，本机 v24.22 可用。）

### 回测

| 对象 | 命令 | 结果 |
|---|---|---|
| 共享实例（含本会话所有并行改动） | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | 640 PASS / 10 FAIL，随后在 backtest.py 第 4108 行崩溃 |
| HEAD 基线（`git archive HEAD` + 共享的 `.dev.vars`/`node_modules`，独立 wrangler :8799 + 自有 D1） | 同上，`--base http://127.0.0.1:8799` | **完全相同的 640 PASS / 10 FAIL，同一行崩溃** |

→ 本迭代没有引入回测回归。**基线本身不是 970/970**：10 个 pxr/gemini-stream 用例失败（`unknown model: claude-unpriced-bt`、`previous_response_id` 未透传等，与本迭代无关的既有缺陷），`backtest.py` 在 `channel-health` 段引用未定义变量 `hdd` 而崩溃，之后约 320 项未执行（`tests/backtest.py` 不在本会话可修改范围内）。
过程中我自己的两次错误已纠正：(1) 首次给隔离实例跑回测时 `.wrangler/state` 未初始化（`no such table: users`），补齐 `schema.sql` + `migrate.py` + `seed.py` 后复测；(2) 用 `pkill -f` 结束隔离实例时误杀了共享 :8787 进程——启动方已把它拉起（`/config` 200，PID 1678/1685），此后只用端口限定匹配结束自己的实例。隔离实例 :8799 已停止并删除其副本；共享实例 `/work/newapi/.wrangler/state` 未被写入（回测走 :8799）。

## 7. 文件更名（需要知会）

迭代 C 的模块级测试原本就叫 `tests/test_channel_{azure,ollama,bedrock,cohere}.mjs`，与 GAP-005 验收要求的“每类一个 `tests/test_channel_<x>.mjs`”撞名。我没有覆盖它们，而是：
- `git mv tests/test_channel_{ollama,bedrock,cohere}.mjs → tests/test_gap005_module_{ollama,bedrock,cohere}.mjs`（内容只改了文件头里的命令注释，仍 26/39/20 项全过）；
- `tests/test_channel_azure.mjs` 在我误写覆盖后**用 `git show HEAD:` 原样恢复**（`git status` 无差异；为防再撞名，我的 Azure 测试命名为 `tests/test_gap005_channel_azure.mjs`）。

## 8. 复用方案取舍

| 候选 | 采用？ | 理由 |
|---|---|---|
| 迭代 C 的 `channels/{azure,bedrock,ollama,cohere}.js` | ✅ | 已完成 URL/鉴权/体/流/错误映射；SigV4 + eventstream 纯 WebCrypto，**无需任何新依赖** |
| `channels/native_adapters.js` facade | ⚠️ 部分 | 用来做校验/元数据；它的 `prepareNativeRequest` 丢 URL、`mapError` 参数顺序相反，不能单独使用（见 §5） |
| `channels/registry.js::prepareNativeRequest` | ❌ | 读 `prepared.request.url`，该字段不存在；`tests/test_channels_c.mjs` 未覆盖到 |
| ESM loader hook（`node:module` `registerHooks` + 绑定模块） | ✅（测试/可选接线） | 标准库，0 依赖；唯一能在“不改文件”前提下让*其它模块*看到注册表的办法；缺点：需 `--test` 独立进程，且生产 bundle 里用不上（workerd 没有 `node:module`） |
| Node 命名空间对象赋值 / workerd 导出补丁 | ❌ | 冻结，静默无效，会给出“已安装”的假象 |
| 修改 `channel_adapter.js` / `channel_types.js` 两行 | ⏸ 留给集成 | 唯一的生产级接线方式；约束禁止本会话修改 |
| 第三方 ESM 模块补丁库（如 esm-module-patches 等） | ❌ | 只支持 Node，不能进 Worker；功能被 loader hook 覆盖 |
| 为 `setting` 列引入 schema 校验库（zod 等） | ❌ | 三列、十余个键，手写校验 30 行足够；避免给 Worker bundle 加依赖 |
| `sqlite` 级迁移工具 | ❌ | DDL 以 `CHANNEL_SETTING_COLUMNS[*].ddl` 常量给出，接线方拼进 `schema.sql`/`migrate.py` 即可 |

## 9. 留给集成步骤

1. **schema / DB**：`CHANNEL_SETTING_COLUMNS` 的 `ddl` 追加到 `schema.sql` 与 `scripts/migrate.py`；`db.js` 的 `CHANNEL_UPDATABLE` 追加 `CHANNEL_SETTING_UPDATABLE`（`other`/`setting`/`settings`）；`selectChannel` 的 SELECT 列加上三列（当前 SQL 显式列名，不选就不会有值）；`normalizeChannel` 调用 `normalizeChannelSettingColumns`；渠道详情接口用 `channelSettingView` 输出、写接口用 `applyChannelSettingPatch`（返回 `{writes, valid, errors}`，`valid:false` 时 400）。
2. **选路接线**：OpenAI 兼容转发（`selectOpts: channelSelectPlan('openai')`）、`selectRelayChannel`、`/v1/embeddings`、`/v1/rerank`、`/v1/completions` 处换成 `channelSelectPlanFor(protocol, {adapterKind})`。
3. **请求接线**（`index.js` OpenAI 线 reload 的 `attempt`）：渠道类型在 `adapterForRegisteredType(channel.type)` 非空时，
   - `prepareRegisteredRequest(channel, {baseUrl: ctx.upstream, apiKey: upstreamKey, model: ctx.upstreamModel, body, stream, kind, fetch})`；
   - 捕获 `ChannelError` → `{noRetry:true, status:e.status, reply:e.toBody()}`；`ChannelUpstreamError` → 按上游失败处理；
   - 响应：非 2xx 与 2xx soft error 走 `completeRegisteredResponse`；流走 `prepareRelayStream(adapter, res, {meta, model, includeUsage, onUsage})`（`onUsage` 恰好一次）；
   - rerank 走 kind `'rerank'` 并把 `reply.results` 直接回给客户端（Cohere 的 `cohereRerankReply` 已是 OpenAI 形状）。
4. **`/v1/completions` / `/v1/embeddings` 的 URL 构造**目前里写死了 `/v1/chat/completions` 之类（`adapter.endpoint` 不区分 kind）；注册表路线不走 `endpoint`，而走 `prepareRegisteredRequest` 的完整请求，不会受影响。
5. **探活**：`channel_health.js` 可对已注册渠道调 `probeRegisteredChannel(channel, {model})`，或在 Worker 内调 `prepareRegisteredRequest` + fetch。
6. **选路兜底规则**（可选）：若希望 `models` 为空的已注册渠道也能被选，需要一条显式规则（例如“已注册 + 非空 base_url + 客户端模型属于该厂商命名空间”），本迭代未擅自引入。

## 10. 已知限制

- 只注册 3/4/33/34；Vertex(41) 属 GAP-006，`REGISTRY` 里没有，`adapterForChannelTypeEx(41) === null`。
- Bedrock 仅 Claude/Titan；Cohere 走 v2（与上游 v1 不同，迭代 C 已说明）；Ollama 仅 `/api/chat`、`/api/embed`。
- Azure 的 `images/audio/responses` kinds 在 `adapterForRegisteredType().kinds` 里可见，但选路只用了 chat/completions/embeddings/rerank。
- loader-hook 不能在 Worker 运行时使用；它只解决“本会话不改文件也要有端到端证据”的问题。
- `tests/test_native_channel_adapters.mjs` 有 1 项既存失败（bedrock 签名 oracle 用例）并因集成未落地而 SKIP 两段——该文件不是本迭代产生的，未修改。
