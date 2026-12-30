# 迭代 C：Azure / AWS Bedrock / Vertex AI / Ollama / Cohere 五类原生渠道

- 日期：2026-11-23
- 对应清单：`reports/upstream-gap-todo.md` →「协议转换与渠道适配」中 Azure / AWS Bedrock / Vertex AI / Ollama / Cohere 五条
- 范围：只做「请求构造、鉴权、响应解析、流转换、错误映射」的独立模块与独立测试；**没有接入路由/选路**，
  没有修改任何已存在的文件（`src/index.js`、`src/protocol_convert.js`、`src/channel_types.js`、`package.json`、
  `DESIGN.md` 等均未动），没有 git 提交。清单里的勾选项也没有改，等接入完成后再勾。

## 1. 新增文件

| 文件 | 说明 |
|---|---|
| `src/channels/common.js` | 统一适配器契约、`ChannelError`/`ChannelUpstreamError`、OpenAI 形状构造器、错误映射、流泵（可插拔分帧器）、Anthropic 事件读取器 |
| `src/channels/azure.js` | Azure OpenAI（type 3） |
| `src/channels/bedrock.js` | AWS Bedrock（type 33）：SigV4、Claude/Titan、event-stream 编解码 |
| `src/channels/vertex.js` | Vertex AI（type 41）：服务账号 OAuth、publisher model |
| `src/channels/ollama.js` | Ollama（type 4）：原生 `/api/chat`、`/api/embed` |
| `src/channels/cohere.js` | Cohere（type 34）：原生 v2 chat / embed / rerank |
| `src/channels/registry.js` | 按渠道类型取适配器、`prepareNativeRequest()` 一步构造请求 |
| `tests/test_channel_{common,azure,bedrock,vertex,ollama,cohere}.mjs` | 各模块独立测试 |
| `tests/test_channels_c.mjs` | 一键跑完上面六个文件 |
| `tests/helpers_channels_c.mjs` | 测试辅助（可控分片的流、SSE 解析等） |

模块只依赖 WebCrypto / fetch / Streams，可直接进 Worker bundle；对已有代码只有**只读 import**：
`channel_adapter.js`（WIRE 常量）、`protocol_convert.js`（`fromChatRequest`/`toChatReply` 两个纯函数，Bedrock/Vertex 用）、
`gemini.js`（usage 合并，Vertex 用）。

## 2. 五个渠道各做了什么

### Azure OpenAI（type 3）
- URL：`{base}/openai/deployments/{deployment}/{task}?api-version={v}`，deployment = 映射后的上游模型名（路径编码）。
- 鉴权：`api-key` 头；`auth_mode=bearer` 时走 Entra ID 的 `Authorization: Bearer`。
- api-version：`options.api_version` → 上游风格的裸字符串 `other` → 默认 `2025-04-01-preview`（同上游默认值）。
- 支持的 kind：chat、completions、embeddings、images/generations、images/edits、audio/{transcriptions,translations,speech}、responses。
- 另外支持：`api_version=v1` 走 `/openai/v1/*`（模型放 body）；Responses 路由与上游一致（`/openai/v1/responses?api-version=preview`，
  `cognitiveservices.azure.com` 用带日期版本）；`remove_dots` 兼容旧渠道；multipart body 原样透传。
- 响应本身就是 OpenAI 形状，原样返回；流是 OpenAI SSE，逐帧原样转发并嗅探 usage。
- 错误：`content_filter`/`ResponsibleAIPolicyViolation` → 400 `content_filter`；`DeploymentNotFound` → `not_found_error`；
  纯数字 code 丢弃；兼容 APIM 的 `{statusCode,message}`。

### AWS Bedrock（type 33）
- 密钥格式沿用上游：`AccessKeyId|SecretAccessKey|Region`（SigV4）或 `BedrockApiKey|Region`（Bearer）；
  `options.region`、`options.session_token`（STS 临时凭证）可覆盖/补充。
- **SigV4**：用 WebCrypto 自己实现（Worker 里不能用 AWS SDK）。路径按非 S3 服务规则二次编码
  （模型 ID 里的 `:` 发送为 `%3A`、签名为 `%253A`），`host` 参与签名但不回传（fetch 自己带）。
- 模型：内置 13 个 Claude 名称 → Bedrock ID 的映射；已是 `anthropic.*`/`amazon.*`/带地域前缀/ARN 的 ID 原样使用；
  `cross_region` 自动加 `us.`/`eu.`/`apac.`/`us-gov.` 或显式前缀（如 `global`）。
- **Claude**：Anthropic Messages body + `anthropic_version: bedrock-2023-05-31`，去掉 `model`/`stream`。
- **Titan 文本**：`{inputText, textGenerationConfig}`，多轮按 `User:/Bot:` 渲染；带 tools 或图片时本地 400（不静默丢弃）。
- **Titan 向量**：`{inputText}` → `{embedding}`；Titan 一次只收一条输入，数组多于 1 条时本地 400。
- **流**：自己实现 `application/vnd.amazon.eventstream` 二进制帧解码（前导/整帧 CRC32 校验、任意分片重组），
  流中 exception、坏帧、半帧截断都会变成一条错误帧而不是静默截断。
- 错误：按 `x-amzn-errortype` 头 / `__type` 取异常名并映射类型，HTTP 状态保持 AWS 原值
  （无效 AK 的 403 文案已被 `retry_policy.DISABLE_KEYWORDS` 命中，会正常触发自动禁用）。

### Vertex AI（type 41）
- 密钥：服务账号 JSON → RS256 JWT（WebCrypto）→ Google token 端点换 access token；非 JSON 字符串视为 API key（express 模式，仅 Google 模型）。
- token 缓存：isolate 内存缓存 + 可选 KV 形状缓存（跨 isolate 共享），提前 5 分钟刷新，并发请求只换一次。
  缓存 key 是凭证的 SHA-256 摘要，不含密钥材料。
- 安全：服务账号里的 `token_uri` 只接受 `https://*.googleapis.com`，否则回退到 Google 默认端点；
  API key 走 `x-goog-api-key` 头而不是 `?key=`（上游放在 URL 里，会进日志）。
- publisher model：`gemini-*` → `publishers/google`（`generateContent` / `streamGenerateContent?alt=sse`）；
  `claude-*` → `publishers/anthropic`（`rawPredict` / `streamRawPredict`，`anthropic_version: vertex-2023-10-16`，
  模型名转成 `claude-…@YYYYMMDD`）；也接受完整的 `publishers/{p}/models/{m}`。
- region：`options.region` 可以是字符串或 `{default, <model>: region}` 映射（兼容上游 `other` 的两种写法），默认 `global`。
- 换 token 失败属于渠道故障：抛 `ChannelUpstreamError`，`invalid_grant` 等 4xx 映射成 401（可触发故障转移/自动禁用），5xx/网络错误保持可重试状态。

### Ollama（type 4）
- `POST {base}/api/chat`（NDJSON 流）、`POST {base}/api/embed`；key 可选，有则 Bearer。
- 采样参数下沉到 `options`（`max_tokens→num_predict`、`stop`、`top_k`、`seed` 等）；**`stream` 永远显式发送**（Ollama 省略时默认是流式）。
- 图片转成裸 base64 的 `images`；远程图片 URL 本地 400（Ollama 不会去抓，Worker 代抓会变成开放代理）。
- tool call 参数 JSON 字符串 ↔ 对象互转，tool 结果按 `tool_name` 关联；`response_format` → `format`；`thinking` → `reasoning_content`。
- usage 取 `prompt_eval_count` / `eval_count`；错误体 `{error:"..."}` 映射为 OpenAI 信封。

### Cohere（type 34）
- 走 Cohere **v2**：`/v2/chat`（SSE）、`/v2/embed`、`/v2/rerank`；`base_url` 为空时用 `https://api.cohere.com`。
- 与上游的差异（有意为之）：上游 Go 版用的是旧 v1 chat（`message`+`chat_history`，无工具调用，且多轮 user 消息会被覆盖）。
  v2 是 Cohere 当前默认接口，能完整保留多轮历史并支持 tools，所以这里直接做 v2。
- 参数映射：`top_p→p`（钳到 0.01–0.99，否则 Cohere 直接 400）、`top_k→k`、`stop→stop_sequences`、
  `tool_choice required/指定函数→REQUIRED`、`none→NONE`；带 tool_calls 的 assistant 文本放 `tool_plan`。
- 计费 usage 优先 `billed_units`（与上游一致），缺失时用 `tokens`；rerank 按 search unit 计费，不产出 usage，沿用调用方的本地估算。

## 3. 测试结果

| 命令 | 结果 |
|---|---|
| `node tests/test_channels_c.mjs` | **6/6 文件通过，156 项全过**（common 17、azure 24、ollama 26、cohere 20、bedrock 39、vertex 30） |
| `npm run test:unit`（现有单测） | exit 0，777 项 ok，0 NOT OK |
| `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | __BACKTEST_RESULT__ |

测试里值得一提的几点：
- SigV4 用 AWS 官方文档向量（签名密钥派生、IAM ListUsers 示例）和 aws-sig-v4-test-suite 的 `get-vanilla` 校验；
  Bedrock 请求签名另用 `node:crypto` 独立重算（不走被测模块的 WebCrypto 路径）。
- Vertex 的 JWT 用测试里临时生成的 RSA 密钥对验签；token 端点用注入的 fetch 替身，不发真实网络请求。
- 流测试把上游按 1/7/33 字节等任意边界切片，并覆盖：不产生客户端帧的分片、流中错误、上游读失败、客户端取消——
  每种情况下 `onUsage`（计费结算）都恰好调用一次。
- **没有对真实的 Azure/AWS/Google/Ollama/Cohere 端点发过请求**（没有凭证，也不应在本迭代里用）。
  线格式是按各家公开协议和上游 new-api 的实现写的，接入后建议各用一个真实渠道冒烟一次。

## 4. 留给接入 `index.js` 的接口

每个适配器对象（`AZURE_ADAPTER` 等）签名完全一致，边界统一为 **OpenAI 形状**：

```js
import { nativeAdapterForChannelType, prepareNativeRequest } from './channels/registry.js';
import { ChannelError, ChannelUpstreamError } from './channels/common.js';

// attempt(channel) 内，ctx = channelContext(channel, model, env, key)，upstreamKey 为选中的 key
let prepared;
try {
  prepared = await prepareNativeRequest(channel, {
    baseUrl: ctx.upstream, apiKey: upstreamKey, model: ctx.upstreamModel,
    body, stream: wantStream, kind: 'chat',
    cache: env.KV,            // 仅 Vertex 用：跨 isolate 共享 access token，可不传
    // clientWire: 'anthropic' // 见下文「原生直通」
  });
} catch (e) {
  if (e instanceof ChannelError)          // 本地故障：不换渠道、不冷却
    return { status: e.status, reply: e.toBody(), errorText: e.message, noRetry: true };
  if (e instanceof ChannelUpstreamError)  // 渠道凭证被拒：按上游失败处理
    return { status: e.status, reply: e.mapped.body, errorText: e.mapped.errorText };
  throw e;
}
const { adapter, request } = prepared;
const r = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body });

if (!r.ok) {
  const raw = await r.text(); let payload = raw; try { payload = JSON.parse(raw); } catch {}
  const err = adapter.mapError(r.status, payload, { headers: r.headers, meta: request.meta });
  return { status: err.status, reply: err.body, errorText: err.errorText };
}
if (wantStream && r.body) {
  // Response，body 为 OpenAI chat.completion.chunk SSE；onUsage 恰好调用一次
  return adapter.transformStream(r, {
    meta: request.meta, model, includeUsage, headers: sseHeaders(headers),
    fallbackUsage: { prompt_tokens: estimate }, onUsage: (usage) => bill(usage),
  });
}
const payload = await r.json();
const soft = adapter.softError(payload, { meta: request.meta });   // HTTP 200 里的错误信封
if (soft) return { status: soft.status, reply: soft.body, errorText: soft.errorText };
const reply = adapter.parseResponse(payload, { model, meta: request.meta });  // chat.completion / embedding list
```

要点：
- **`request.meta` 必须原样传回** `parseResponse` / `transformStream` / `mapError`（它记录了本次用的上游方言，例如 Bedrock 的 Claude 还是 Titan）。
- `kind`：`chat`（默认）、`embeddings`、`rerank`，Azure 另有 `completions`、`images/generations`、`audio/*`、`responses`；
  `nativeChannelSupports(type, kind)` 可在选路时过滤。
- **渠道附加配置**：`channels` 表目前没有 `other`/`setting` 列（P1 缺口）。`prepareNativeRequest` 会读
  `channel.other` / `channel.setting` / `channel.settings`（JSON 对象或上游风格的裸字符串），列加上后无需改适配器；
  在那之前可通过 `ctx.options` 传入。各渠道的 option 名：
  - Azure：`api_version`、`azure_responses_version`、`remove_dots`、`auth_mode`
  - Bedrock：`region`、`session_token`、`cross_region`、`model_family`、`anthropic_beta`
  - Vertex：`region`（字符串或映射）、`project_id`、`vertex_key_type`、`anthropic_beta`
- **选路**：这 5 个类型（3/4/33/34/41）目前都在 `OPENAI_INCOMPATIBLE_CHANNEL_TYPES` 里，所以现在没有任何流量会选到它们，
  接入是纯增量。接入时需要在 `channelSelectPlan` 里把它们加为可选类型（建议和现有跨协议 fallback 一样要求 `requireExplicitModel`）。
- **其它客户端协议**：
  - 通用做法：`toChatRequest(clientWire, body)` → 适配器 → `fromChatReply(clientWire, reply)`（流再过一次 `convertStream`）。
  - 原生直通（推荐给 Claude Code 这类客户端）：`clientWire: 'anthropic'` + Bedrock/Vertex 的 Claude 模型，
    或 `clientWire: 'gemini'` + Vertex 的 Google 模型时，body 原样透传（`cache_control`、`thinking` 等不丢），
    响应/流/usage 都保持该方言（此时 `onUsage` 收到的是 Anthropic / Gemini 形状的 usage）。
- Azure 的 `streamPassthrough === true`：上游已是 OpenAI SSE，也可以直接复用现有的
  `sse.passthroughUpstreamStream`（带心跳/空闲超时）。其余四个渠道的 `transformStream` 目前没有心跳/空闲超时。

## 5. 未覆盖 / 已知限制

- Bedrock：只做了清单要求的 Claude / Titan；Nova、Llama、Mistral 等会本地 400（`model_not_supported`）。
  未在映射表里的 `claude-*` 名称按 `anthropic.<name>-v1:0` 推断，不对时用渠道 `model_mapping` 覆盖。
  `clientWire: 'anthropic'` 直通时 body 除 `model`/`stream` 外原样发送，Bedrock 不认识的字段会由 Bedrock 返回 400。
- Vertex：只做了 chat（Gemini / Claude）；向量（`:predict`）、Imagen/Veo、开放模型（Llama MaaS）未做。
- Cohere：只做 v2；需要旧 v1 行为的自建代理不兼容。
- Ollama：只做 `/api/chat` 与 `/api/embed`，`/api/generate`（文本补全）和模型管理接口未做。
- 渠道测试/余额探测（`channel_health.js`）没有接这五类渠道。

## 6. 顺带发现（不在本迭代范围，未修改）

`src/protocol_convert.js` 的 `pumpConvertedSse`（跨协议流转换，迭代 A/B）在 `pull()` 里每次只读一个上游分片就返回；
如果这个分片没有产生任何客户端帧，按 Streams 规范 `pull()` 不会再被调用，**整个流会卡死，`finalize`（计费结算/释放预扣）也不会执行**。
真实上游通常一个事件一个分片，所以很容易触发。复现（只读，不改任何文件）：把一段 Anthropic SSE 每个事件作为独立分片喂给
`convertStream({from:'anthropic', to:'openai'})`，在 `content_block_start` 之后就不再有输出；整段作为一个分片时正常
（现有单测是后一种喂法，所以没暴露）。本迭代新写的流泵（`common.pumpFramed`）用「循环读到至少产出一帧或流结束」规避了这个问题，
并有对应测试；建议迭代 A/B 的会话在 `pumpConvertedSse` 里做同样的修正。
