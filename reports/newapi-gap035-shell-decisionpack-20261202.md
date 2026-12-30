> **[落档注记 · Q389 · 2026-12-03]** 本文按 blob 原文取自带 `migration/gap035-shell-decisionpack-20261202`（提交 `3705fdde81c7e158776239d48a16e0dd46d6c587`）`reports/newapi-gap035-shell-decisionpack-20261202.md`，逐字保留原文、未改动任何结论；末行 marker `NEWAPI-GAP035-SHELL-DECISIONPACK-DONE`。本次仅追加本注记行，正文一字未删。

# GAP-035 错误体外壳决策留痕包（doc-only · 不替用户裁定）

| 项 | 值 |
|---|---|
| 任务 | GAP-035 A10「错误体仍 open」→ N4 决策留痕（doc-only，首次成包） |
| 基座 | `migration/colab-20261126 @ d9055f3`（实测时 `ls-remote` 复核一致） |
| 本分支 | `migration/gap035-shell-decisionpack-20261202`（从 d9055f3 切出，仅新增 `reports/**`） |
| 上游基准 | `QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`（短号 185e1e5，`git fetch --depth 1` 取到，`git log -1` 复核） |
| 执行环境 | node v22.23.4；in-process Worker + fake D1(sql.js) + stub `globalThis.fetch`；无真实上游、无真实 D1 |
| 变更面 | 只写 `reports/**`；未改 `src/**`、`tests/**`、`package.json`；未改任何错误体实现或断言 |
| 结论 | 不裁定；给单推荐 A（维持本地外壳 + 留痕冻结），反方论点见 §4.3，用户三选框见 §4.4 |
| marker | `NEWAPI-GAP035-SHELL-DECISIONPACK-DONE`（报告末行） |

本刀**不做**：不重开 GAP-035 e2e(1400)、不把 1451 的按现状断言改成应然断言、不宣称 D1/DB 一致性、不触碰 R4、不新增 collection、不改实现。

---

## 0. 速览（TL;DR）

1. **现网不是"一个外壳"，是五套异构壳**（实测，§1）：
   - `A. /v1/chat/completions` 本地壳：`{error:{message,type[,code],request_id}}`，状态码真实（401/400/403/429/502…）；
   - `B. 上游非 2xx 透传（chat/responses）`：body **逐字**回放，但 HTTP 状态被**压成 200**（`src/index.js:6762`，注释自称 legacy）；软错误（2xx+error 体）同样 200，另给 `x-newapi-upstream-status`；
   - `C. 单协议 relay 壳`（embeddings/moderations/rerank/images/audio…）：`{error:{message,type[,code]}}`，**既无 `request_id` 也无 message 后缀**；上游非 2xx **保留真实状态码 + 逐字 body + retry-after**（`src/relay/pipeline.js:65-93`）；
   - `D. Anthropic`：`{type:"error",error:{type,message[,request_id]}}`（`src/anthropic.js:45`）；
   - `E. Gemini`：`{error:{code:<数字>,message,status:<GOOGLE 状态名>[,request_id]}}`（`src/gemini.js:101`）。
2. **与上游 185e1e5 的差异不是"形状不同"这么简单，是三个语义级偏离**（§2.3）：错误 `type` 值域（上游 `new_api_error` 一格 vs 本地 OpenAI 式细分 taxonomy）、`code` 键是否恒在、以及**配额不足 429（本地）vs 403（上游）**、**上游错误 200（本地 chat）vs 真实状态码（上游）**。
3. **兼容面已被 1451 系的按现状断言锁死**（`tests/backtest.py` 12 组、8 个单测、1 个 e2e，§3.1）；改壳（B）是**对外 breaking change**，且会同时动到"body 内 request_id 可作支持句柄"这条已被 1451 写成断言的产品行为（§3.4）。
4. **推荐 A（维持本地外壳）**：零代码改动，把三条偏离登记为"有意偏离 + 理由 + 触发复核条件"，N4 以"用户签字确认 A"关闭。反方：A 把上游差异固化成契约，未来同步上游错误体（如上游把错误码体系再改）会更贵。用户可能因"对外一致性"选 B，故本包只给代价不给结论。

---

## 1. 现网外壳实测（d9055f3 树，只跑不改）

### 1.1 方法（可复现）

- 取数：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126`（无树浅取），`sparse-checkout set reports tests src`，`git checkout` 后 `git log -1` 得 `d9055f3`。
- 探针：`.probe/gap035-probe.mjs`、`gap035-probe2.mjs`、`gap035-probe3.mjs`（**未入库**，克隆目录已删除；逻辑：`createFakeD1()` + `schema.sql` + 造 user/token/channel，`worker.fetch()` 直调，`globalThis.fetch` 换成上游桩）。
- 依赖：`npm install sql.js --prefix external/tools --no-save`（tests 既有约定，`tests/auth_fake_db.mjs:17-21`；未写入 package.json）。
- 既有 gap035 测试同树复跑：`node tests/test_gap035_model_whitelist.mjs` → **47/47 passed**（该套件是静态 wiring + 匹配语义，**不覆盖 HTTP 错误体**，故本刀另做探针）。
- 命令模板：`node .probe/gap035-probe.mjs | tee .probe/out.jsonl`。

### 1.2 逐场景实捕（状态码 + body 逐字）

> 下表的 `<rid>` 为实测值（形如 `2026120119320298924849692a6569b05880c43`，39 位），为可读性在表中折叠为 `<rid>`；原始逐字行见 §1.2.1 的 JSONL 摘要。
> token 种子：`unlimited_quota=1`，除注明外 `model_limits_enabled=0`（=不限模型）。

| # | 场景 | 端点 | 状态 | body（逐字，`<rid>` 折叠） | 关键字段 |
|---|---|---|---|---|---|
| 1 | 鉴权失败·缺 key | POST /v1/chat/completions | **401** | `{"error":{"message":"missing API key (request id: <rid>)","type":"invalid_request_error","request_id":"<rid>"}}` | type=invalid_request_error（**非** authentication_error） |
| 2 | 鉴权失败·key 无效 | POST /v1/chat/completions | **401** | `{"error":{"message":"invalid API key (request id: <rid>)","type":"authentication_error","request_id":"<rid>"}}` | 与 #1 同码不同 type（1451 已锁，`backtest_gap035_whitelist_e2e.py:173-175` 兼容两者） |
| 3 | 鉴权失败·缺 key（Anthropic 线） | POST /v1/messages | **401** | `{"type":"error","error":{"type":"authentication_error","message":"missing API key (request id: <rid>)","request_id":"<rid>"}}` | 外层多一个 `type:"error"`；#1 的 invalid_request_error 在此线变 authentication_error |
| 4 | 鉴权失败·缺 key（Gemini 线） | POST /v1beta/models/gemini-2.0-flash:generateContent | **401** | `{"error":{"code":401,"message":"missing API key (request id: <rid>)","status":"UNAUTHENTICATED","request_id":"<rid>"}}` | `code` 是**数字**、`status` 是 Google 状态名 |
| 5 | 参数错误·未知模型 | POST /v1/chat/completions | **400** | `{"error":{"message":"unknown model: gpt-does-not-exist (request id: <rid>)","type":"invalid_request_error","request_id":"<rid>"}}` | 无 `param`/`code` |
| 6 | 参数错误·空体 | POST /v1/chat/completions | **400** | `{"error":{"message":"unknown model:  (request id: <rid>)","type":"invalid_request_error","request_id":"<rid>"}}` | 空 model → 双空格（`unknown model:  `），未做"model 必填"分流 |
| 7 | 参数错误·模型白名单拒（chat，`model_limits_enabled=1`） | POST /v1/chat/completions | **403** | `{"error":{"message":"model not allowed for this token (request id: <rid>)","type":"permission_error","request_id":"<rid>"}}` | 无 `code` |
| 8 | 参数错误·模型白名单拒（embeddings，同上） | POST /v1/embeddings | **403** | `{"error":{"message":"model not allowed for this token","type":"permission_error"}}` | **无 request_id、无后缀**（单协议壳） |
| 9 | 参数错误·模型白名单拒（Anthropic） | POST /v1/messages | **403** | `{"type":"error","error":{"type":"permission_error","message":"model not allowed for this token (request id: <rid>)","request_id":"<rid>"}}` | 同 #3 外壳 |
| 10 | 参数错误·未知路径 | POST /v1/no-such-endpoint | **404** | `{"error":{"message":"not found (request id: <rid>)","request_id":"<rid>"}}` | **`type` 键缺失**（调用点传 `undefined`，`src/index.js:6764`） |
| 11 | 参数错误·未实现端点 | POST /v1/images/variations | **501** | `{"error":{"message":"此 Cloudflare 版本暂不支持 /v1/images/variations，请使用 /v1/images/generations (request id: <rid>)","type":"invalid_request_error","code":"NOT_IMPLEMENTED","request_id":"<rid>"}}` | 中文文案 + `code` |
| 12 | 配额耗尽（chat） | POST /v1/chat/completions | **429** | `{"error":{"message":"insufficient quota (request id: <rid>)","type":"insufficient_quota","request_id":"<rid>"}}` | `type` 复用为"错误码位"；无 `code` |
| 13 | 配额耗尽（embeddings） | POST /v1/embeddings | **429** | `{"error":{"message":"insufficient quota","type":"insufficient_quota"}}` | 单协议壳 |
| 14 | 配额耗尽（Gemini） | POST /v1beta/...:generateContent | **429** | `{"error":{"code":429,"message":"insufficient quota (request id: <rid>)","status":"RESOURCE_EXHAUSTED","request_id":"<rid>"}}` | Google 状态名映射 |
| 15 | 限流·第 2 次请求（token 级模型请求限流 1 次/1 分钟） | POST /v1/chat/completions | **429** | `{"error":{"message":"请求速率限制：每 1 分钟最多 1 次请求 (request id: <rid>)","type":"rate_limit_error","code":"RATE_LIMIT_EXCEEDED","request_id":"<rid>"}}` | 另带 `retry-after: 60`、`x-newapi-ratelimit-reason: total` |
| 16 | 上游错误透传·400 JSON | POST /v1/chat/completions | **200** | `{"error":{"message":"upstream says bad","type":"invalid_request_error","param":"messages","code":"bad_request"}}` | **状态被压成 200**；body 逐字（含 `param`/`code`）；**无 request_id**，不再包装 |
| 17 | 上游错误透传·429 + retry-after | POST /v1/chat/completions | **200** | `{"error":{"message":"slow down","type":"rate_limit_error"}}` | 状态 200；`retry-after: 7` **丢失**（未回传）；body 逐字 |
| 18 | 上游错误透传·单协议 429 | POST /v1/embeddings | **429** | `{"error":{"message":"quota for embedding exceeded","type":"insufficient_quota"}}` | 单协议壳**保留真实状态码 + `retry-after: 3`** |
| 19 | 上游网络异常（fetch reject） | POST /v1/chat/completions | **502** | `{"error":{"message":"upstream error: network down (request id: <rid>)","request_id":"<rid>"}}` | `type` 键缺失（`undefined`）；两次 `upstream error:` 前缀的前半处 |
| 20 | 上游 502 纯文本 | POST /v1/chat/completions | **502** | `{"error":{"message":"upstream error: upstream error: invalid json (request id: <rid>)","request_id":"<rid>"}}` | 文案重复 `upstream error:`；上游原文未透出 |
| 21 | 上游 2xx + error 体（"软错误"） | POST /v1/chat/completions | **200** | `{"error":{"message":"pushed-down id rejected","type":"invalid_request_error","code":"previous_response_not_found"}}` | 额外头 `x-newapi-upstream-status: 200`；body 逐字、无 request_id |
| 22 | 上游 529（Anthropic 线，渠道为 openai 兼容 → 跨协议转换） | POST /v1/messages | **200** | `{"type":"error","error":{"type":"api_error","message":"overloaded"}}` | 转成 Anthropic 壳但**状态 200**、无 request_id |
| 23 | GET 未知模型（对照项，**上游同形**） | GET /v1/models/nope-model | **200** | `{"error":{"message":"The model 'nope-model' does not exist","type":"invalid_request_error","param":"model","code":"model_not_found"}}` | 见 §2.4：上游 `controller/model.go:377-387` 就是 200 |

#### 1.2.1 原始 JSONL（节选，逐字，含真实 rid）

原样保留三行最关键者，其余见 §1.2 表（同一次运行，未二次编辑）：

```
{"tag":"auth-missing-key","path":"/v1/chat/completions","status":401,"headers":{"content-type":"application/json; charset=utf-8","x-oneapi-request-id":"2026120119320298924849692a6569b05880c43"},"body":"{\"error\":{\"message\":\"missing API key (request id: 2026120119320298924849692a6569b05880c43)\",\"type\":\"invalid_request_error\",\"request_id\":\"2026120119320298924849692a6569b05880c43\"}}"}
{"tag":"upstream-400-passthrough","path":"/v1/chat/completions","status":200,"headers":{"content-type":"application/json; charset=utf-8","x-oneapi-request-id":"2026120119320510135490592a6569b21ae6200"},"body":"{\"error\":{\"message\":\"upstream says bad\",\"type\":\"invalid_request_error\",\"param\":\"messages\",\"code\":\"bad_request\"}}"}
{"tag":"ratelimit-second-429","path":"/v1/chat/completions","status":429,"headers":{"content-type":"application/json; charset=utf-8","retry-after":"60","x-newapi-ratelimit-reason":"total","x-oneapi-request-id":"2026120119320476459791592a6569bc2223548"},"body":"{\"error\":{\"message\":\"请求速率限制：每 1 分钟最多 1 次请求 (request id: 2026120119320476459791592a6569bc2223548)\",\"type\":\"rate_limit_error\",\"code\":\"RATE_LIMIT_EXCEEDED\",\"request_id\":\"2026120119320476459791592a6569bc2223548\"}}"}
```

### 1.3 现壳清单：家族 → 形状

| 家族 | 生产点（file:line） | 必现键 | 选填键 | 状态码策略 | `request_id` |
|---|---|---|---|---|---|
| A OpenAI-chat 本地壳 | `src/index.js:2379-2386`（`relayErrorEnvelope`），入口 `src/index.js:6104` | `error.message`、`error.type` | `error.code`、`error.request_id`；`type` 本身可为 `undefined` → **键消失** | 真实 | 有（+ message 后缀） |
| B chat/responses 上游透传 | `src/index.js:6727-6762`（注释明写 "legacy returns it with 200"） | 上游 body 原样 | 上游原样 | **非 2xx 一律 200**；软错误 200 + `x-newapi-upstream-status` | 无 |
| C 单协议 relay 壳 | `src/relay/pipeline.js:65-72`（`relayJsonError`）；透传 `83-93` | `error.message`、`error.type` | `error.code` | 真实（透传时取上游） | **无** |
| D Anthropic | `src/anthropic.js:45-57` | 外层 `type:"error"`、`error.type`、`error.message` | `error.request_id` | 真实 | 有（+ 后缀） |
| E Gemini | `src/gemini.js:101-110` | `error.code`(number)、`error.message`、`error.status` | `error.request_id` | 真实 | 有（+ 后缀） |
| F 后台/管理 API | `src/lib.js:21-27`（`fail`/`err`） | `success:false`、`message` | `data` | 真实 | 头有、body 无 |

三个"与直觉相反"的实测事实（后续 §4 的代价依据）：

- **F1**：chat 线在上游 4xx 时给客户端 **200**，且**丢弃上游 `retry-after`**（#16/#17）；而同一仓库的单协议线（#18）保留 429 + `retry-after`。同一网关内两条线对"上游限流"的表现相反。
- **F2**：单协议壳（C）**没有** `request_id`（#8/#13）；而本仓库 `src/relay/pipeline.js:83-93` 的透传分支**有**能力追加（`withRequestId` 默认 true），只有本地错误分支没有。
- **F3**：`type` 键缺失是可达状态（#10/#19，`undefined` 被 `JSON.stringify` 丢掉），即现壳**不保证** `error.type` 存在。

---

## 2. 上游 185e1e5 对照（文件:行号）

取数：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch main` 后 `git fetch --depth 1 origin 185e1e51a0110b09098f466cebbdf4633cea2855`（短号不可 fetch，必须全 sha），`git checkout FETCH_HEAD`，`git log -1` → `185e1e5 chore(deps): …`。上游主头当期为 `04dfcbb`，本文全部引用均为 185e1e5 树。

### 2.1 上游错误体的两套生产点

**(U1) 中间件本地拒绝**：`middleware/utils.go:14-36` `abortWithOpenAiMessage`

```go
c.JSON(statusCode, gin.H{"error": gin.H{
  "message": common.MessageWithRequestId(message, c.GetString(common.RequestIdKey)),
  "type":    "new_api_error",   // 恒定
  "code":    codeStr,           // 恒在，无 code 时为空串 ""
}})
```

即：**`type` 永远是 `new_api_error`**，`code` 永远存在（可为 `""`），**没有** body 内 `request_id` 键（只有 message 后缀）。

**(U2) 中继回复**：`controller/relay.go:104-130`
- 所有失败先 `newAPIError.SetMessage(common.MessageWithRequestId(...))`（:107）；
- `RelayFormatClaude` → `c.JSON(StatusCode, {"type":"error","error":ToClaudeError()})`（:121-124）；
- `default`（含 OpenAI/Gemini/Responses）→ `c.JSON(StatusCode, {"error":ToOpenAIError()})`（:126-129）；
- **状态码 = `newAPIError.StatusCode`**，对上游失败而言来自 `service/error.go:118-133`（`resp.StatusCode` 原样）。

**(U3) 上游非 2xx 的解析**：`service/error.go:79-138` `RelayErrorHandler`
- 读 body → `dto.GeneralErrorResponse`（`relaykit/dto/error.go:23-47`，`TryToOpenAIError` 只认 `error` 为 object 且 `message != ""`）；
- 命中 → `types.WithOpenAIError(*oaiError, resp.StatusCode)`：**只保留 `message/type/param/code/metadata` 五个字段，未知字段被丢弃**；
- 未命中 → `ToMessage()`（`relaykit/dto/error.go:52-88`，依次试 `error` 字符串/`message`/`msg`/`err`/`error_msg`/`detail`/`header.message`/`response.error.message`）包成 `NewOpenAIError(..., ErrorCodeBadResponseStatusCode, resp.StatusCode)`。

**(U4) 错误体结构**：`relaykit/types/error.go:13-19` `OpenAIError{message,type,param,code,metadata?,}`（前四键**无 omitempty → 恒在**；`param` 缺省为 `""`，`code` 缺省为 `null`）；`:187-218` `ToOpenAIError`；`:221-248` `ToClaudeError`（Claude 只有 `type`+`message`）。

### 2.2 逐场景上游形状

| 场景 | 上游生产点 | 状态 | 上游 body 形状 |
|---|---|---|---|
| 鉴权·缺 key | `model/token.go:224-227`（`ErrTokenNotProvided`）→ `middleware/auth.go:616`（只区分 DB 错误 vs 其它，两者都落到 `MsgTokenInvalid`） | 401 | `{"error":{"message":"Invalid token (request id: …)","type":"new_api_error","code":""}}`（`i18n/locales/en.yaml:7`） |
| 鉴权·key 无效 | `middleware/auth.go:616` 同路径 | 401 | 同上（**与缺 key 完全同形**） |
| 鉴权·用户封禁 | `middleware/auth.go:627` | 403 | `type:"new_api_error"`，`code:""`，`"User has been banned (request id: …)"`（en.yaml:6） |
| 参数·模型名为空 | `middleware/distributor.go:78` | 400 | `new_api_error` / `code:""` / "Model name not specified, model name cannot be empty"（en.yaml:22） |
| 参数·token 模型白名单拒 | `middleware/distributor.go:71` | 403 | `new_api_error` / `code:""` / "This token has no access to model X"（en.yaml:21） |
| 参数·未知模型（无渠道） | `service/channel_select.go:378-391` | **503** | `type:"new_api_error"`，`code:"model_not_found"`，`"No available channel for model X under group Y (distributor)"`（en.yaml:26） |
| 参数·模型未定价 | `relay/request_billing.go:47` | **400** | `code:"model_price_error"`，en.yaml:32 文案 |
| 上游错误透传 | `service/error.go:118-133` + `relaykit/types/error.go:187-218` | **上游状态码原样**（如 400/429/529） | `{"error":{"message":<上游 message 掩码+rid 后缀>,"type":<上游 type>,"param":<上游 param 或 "">,"code":<上游 code 或 null>}}`；**不逐字**，未知字段丢弃 |
| 上游非 JSON / 无 message | `service/error.go:127-133` | 上游状态码 | `{"error":{"message":"bad response status code N, body: …","type":"new_api_error","param":"","code":"bad_response_status_code"}}` |
| 限流（token/模型级） | `middleware/model-rate-limit.go:96,120,145,153` | 429 | `new_api_error` / `code:""` / en.yaml:15-16 文案；**无 `Retry-After`** |
| 配额不足（钱包） | `service/billing_session.go:404-411` | **403** | `type:"new_api_error"`，`code:"insufficient_user_quota"`，`"Insufficient user quota, remaining quota: X"`（en.yaml:29） |
| 预扣不足 | `service/billing_session.go:222-223` | **403** | `code:"pre_consume_token_quota_failed"`，en.yaml:30 |
| GET /v1/models/{不存在} | `controller/model.go:363-387` | **200** | `{"error":{"message":"The model 'x' does not exist","type":"invalid_request_error","param":"model","code":"model_not_found"}}` |
| Gemini 线 | `controller/relay.go:118-129` 的 `default` 分支（无 Gemini 专用错误 DTO；全仓 `RESOURCE_EXHAUSTED` 0 命中） | 同 OpenAI 路径 | **OpenAI 形** `{"error":{…}}`，**无** Google `status`/数字 `code` |

### 2.3 字段级差异表（现壳 vs 上游）

图例：`多` = 现壳多出；`少` = 现壳缺；`改` = 同名不同义；`= ` 一致。

| 对比项 | 现壳（A/B/C/D/E） | 上游（U1/U2） | 差异 | 影响面 |
|---|---|---|---|---|
| `error.type` 值域 | `invalid_request_error` / `authentication_error` / `permission_error` / `insufficient_quota` / `rate_limit_error` / `api_error` / `service_unavailable` / 缺失 | **恒为 `new_api_error`**（中间件）/ 上游原 type（中继透传） | **改**（语义体系不同） | 客户端按 `type` 分支的代码全部受影响；1451 已按本地值域断言 |
| `error.code` | 选填，无则不出现 | 中间件**恒在**（`""`）；中继**恒在**（`null`） | **少**（键缺失） | 严格 schema 客户端/日志管道解析可能报缺失 |
| `error.param` | 本地壳**永不出现**（除模型目录 200 那条） | 中继**恒在**（`""` 或真实值） | **少** | 同上 |
| `error.request_id`（body） | A/D/E **有**；C/B **无** | **无**（只在 message 后缀） | **多** | 本地新增；1451 已把它写成断言（§3.4），是支持句柄 |
| message 后缀 ` (request id: …)` | A/D/E 有；C/B 无 | 恒有（`MessageWithRequestId`） | **=**（A/D/E）/ **少**（C/B） | 文案等值断言（§3.5） |
| 鉴权失败 type | 缺 key=`invalid_request_error`、坏 key=`authentication_error` | 两者同为 `new_api_error`/`code:""` | **改** | 1451 显式锁了本地这对区分 |
| 配额不足状态 | **429** | **403** | **状态码差异** | 客户端重试策略不同（429 常触发退避重试，403 不重试） |
| 配额不足 type/code | `type:"insufficient_quota"`，无 code | `type:"new_api_error"`，`code:"insufficient_user_quota"` | **改** | 上游码位在 `code`，本地在 `type` |
| 限流状态/头 | 429 + `retry-after` + `x-newapi-ratelimit-reason` | 429，**无** `retry-after` | **多**（本地头） | 本地更友好，但与上游不齐 |
| 限流 message | 中文 `请求速率限制：每 1 分钟最多 1 次请求` | i18n 英文/多语 `You have reached the total request limit…` | **改** | 文案不一致 |
| 上游错误状态 | chat **200**；单协议真实 | 上游状态原样 | **状态码差异（关键）** | 客户端/监控把 4xx 当成功 |
| 上游错误 body | chat **逐字**（保留未知字段如 `metadata`、上游 `param`） | **仅 5 字段**（未知字段丢弃，URL/密钥掩码） | **多/少 双向** | 本地透传更多字段，但不做掩码（潜在泄密面） |
| 上游 `retry-after` | chat **丢弃**；单协议保留 | 未显式回传（仅状态码） | **少**（chat） | 客户端无法按上游建议退避 |
| 未知模型（无渠道） | 400 `unknown model: X` | 503 `model_not_found` | **状态码 + 码位差异** | 监控/重试语义不同 |
| 未知模型（GET /v1/models/x） | 200 + 4 字段 | 200 + 4 字段 | **= ** | 无需动 |
| `error.type` 键可缺失 | 是（`undefined` 调用点） | 否（恒在） | **少** | 严格解析器风险 |
| Gemini 错误形 | `{error:{code:number, message, status:"RESOURCE_EXHAUSTED"}}` | `{error:{message,type,param,code}}`（无 Google 形） | **改 + 多** | Gemini SDK 兼容性：本地反而更贴近 Google 规范 |
| Anthropic 错误形 | `{type:"error",error:{type,message,request_id}}` | `{type:"error",error:{type,message}}` | **多** `request_id` | 与上游同骨架 |
| 嵌套层级 | 全部 `error` 一层（D 多包一层 `type`） | 同 | **=** | — |

### 2.4 一个必须写进留痕的反例

上游**自己也用 200 携带 error 体**：`controller/model.go:377-387`（GET /v1/models/{id} 不存在）。所以"200 + error 体"本身不是错误设计，**错的是"上游 4xx 被改写成 200"**（现壳 B 家族，`src/index.js:6762`）。这条区分决定 B 选项的最小改动面：只需动 B 家族的状态码，不必动 #23 那条已与上游一致的路径。

---

## 3. 兼容面盘点（只列证据，不评估应然）

### 3.1 锁定现壳的断言清单（file:line）

**`tests/backtest.py`（1451 系，按现状断言）**

| 行 | 断言内容 | 锁定对象 |
|---|---|---|
| 656-666 | 未浮现流式 + 未知模型 → `st == 400` 且 body 是 JSON 而非 SSE | A 家族状态码 |
| 2299, 2304 | `/v1/messages` 缺/坏 key → `401` 且 `error.type == "authentication_error"` | D 家族 type |
| 2354-2355 | `/v1/messages` 白名单拒 → `403` + `permission_error` | D 家族 |
| 2360 | `/v1/messages` 未知模型 → `400` + `"not_found_error"` | D 家族码位 |
| 2385 | `/v1/chat/completions` 未列模型 → `403` + `error.type == "permission_error"` | A 家族 |
| 2480, 2485, 2543, 2548 | `/v1/responses` 401/403/400 的 `error.type` | A 家族（responses 走同一壳） |
| 3162-3209 | **body 内 `request_id`** 与 header `x-oneapi-request-id` 相等；message 以 ` (request id: <rid>)` 结尾；OpenAI/Anthropic/Gemini 三形各验 | A/D/E 家族 + message 后缀格式 |
| 3224-3230 | 客户端自带的 `x-oneapi-request-id` 被服务端忽略（不复用） | A 家族 |
| 4447-4450 | `/v1/embeddings` 未知模型 → `400` + `invalid_request_error`（:4445 另断言缺 key 401） | C 家族状态码 + type |
| 4776-4779 | `/v1/moderations` 未知模型 → `400` + `invalid_request_error`（:4774 缺 key 401） | C 家族 |
| 5062-5065 | `/v1/rerank` 未知模型 → `400` + `invalid_request_error`（:5060 缺 key 401） | C 家族 |
| 5347-5350 | `/v1/images/generations` 未知模型 → `400` + `invalid_request_error`（:5345 缺 key 401） | C 家族 |
| 5668-5688 | `/v1/audio/*` 401（multipart 线） | C 家族 |
| 6084 | Gemini 配额耗尽 → `429` 且 `error.status == "RESOURCE_EXHAUSTED"` | E 家族 |
| 6490-6499 | `/v1/completions` 缺 key 401、坏 key 401 | A 家族 |
| 6623 | `/v1/completions` 配额不足 → `429` | A 家族状态码 |
| 1200-1308 | 访问令牌错误（`ACCESS_TOKEN_EXPIRED` 等）的 `code`/message —— 非中继壳，相邻面 | F/相邻 |

**单测 / e2e**

| 文件:行 | 断言 | 锁定对象 |
|---|---|---|
| `tests/test_gap035_model_whitelist.mjs:244` | MJ `/mj/submit/describe` 403 且 `body.description == 'model not allowed for this token'` | MJ 壳（`description` 键，非 `error`） |
| `tests/test_gap035_model_whitelist.mjs:262-270` | 其余 MJ 入口同门禁 | MJ 壳 |
| `tests/test_model_endpoint.mjs:44-52` | `buildModelNotFound('nope')` deepEqual 4 字段 `{message,type,param,code}` | 模型目录 200 形（**与上游一致**） |
| `tests/test_model_endpoint.mjs:29` | 未知模型 `owned_by == 'newapi'` | 目录 |
| `tests/test_playground.mjs:151` | playground 401 `error.type == 'authentication_error'` | A 家族（`authOverride` 路径） |
| `tests/test_sse.mjs:86,114,132,174` | 流内终帧 `chunk.error.request_id` 存在；`type ∈ {upstream_error, upstream_disconnect, upstream_timeout}` | 流式错误帧（**非 body 壳，但同一请求 id 契约**） |
| `tests/test_log_export.mjs:212` | `messageWithRequestId('insufficient quota', rid)` 精确字符串 | 后缀格式 |
| `tests/test_images.mjs:189` | 未列模型 fail-closed | C 家族 |
| `tests/backtest_gap035_whitelist_e2e.py:150-152` | 四条单协议 relay：`403` + `permission_error` + **`message` 精确等于** `"model not allowed for this token"` | **C 家族（无后缀）精确文案** |
| `tests/backtest_gap035_whitelist_e2e.py:164` | 未知模型 → `400` 且 `error_code != "permission_error"` | A 家族状态码（400） |
| `tests/backtest_gap035_whitelist_e2e.py:173-175` | 无 key → 401，`error_code ∈ {authentication_error, invalid_request_error}` | A 家族（容忍双值） |
| `tests/backtest_gap035_relay_realkey_e2e.py:120` | 白名单拒 `403` + `permission_error` + message **含** `not allowed`（子串，容忍后缀） | C/A 家族（宽松） |
| `tests/backtest_gap035_relay_realkey_e2e.py:288` | 401 + `type ∈ {invalid_request_error, authentication_error}` | A 家族（容忍双值） |

**`tests/api-collection`**：本基线树中**不存在**（`ls tests/api-collection` → 空/无此目录）。同一结论此前已由 `reports/square-usage-impl-20261201.md:138` 在四棵树（`d9055f3`/`438ac39`/`240bcca`/`75a2b20`）上复核过。⟹ **本刀不把 collection 计入兼容面**；若用户认为 collection 资产应存在，那是资产缺失问题（另一 lane），不是壳决策的约束。

### 3.2 若选 B（对齐上游），断言破面分组

「必破」（形状变了，断言不可能同时成立）：

1. `tests/backtest.py:3162-3209`（body `request_id` + 后缀）——上游壳**没有 body `request_id`**，只要真对齐就必破；这同时会破 `test_sse.mjs:86` 的流内 `request_id` 契约（若一并对齐）。
2. `tests/backtest.py:2385, 2354-2360, 2299-2304, 2480-2548, 4447-4499, 6492-6499` 等所有 `error.type == <本地分类>` —— 上游中间件恒为 `new_api_error`，值域改了必破。
3. `tests/backtest_gap035_whitelist_e2e.py:150-152` 的 message **精确等值** —— 上游文案是 `This token has no access to model X`，必破。
4. `tests/test_gap035_model_whitelist.mjs:244`（MJ 的 `description` 键）——上游无 MJ 对应壳，需要新裁决，不算"对齐"能解决。
5. 配额 429→403（`backtest.py:6623`, `6084`, `test_...`）：状态码断言必破。
6. `tests/test_model_endpoint.mjs:44-52`：**不会破**（该形与上游一致，见 §2.4）——列入"不受影响"，避免高估。

「可能破」（取决于 B 的边界）：

7. chat 上游错误 200→真实状态码：`backtest.py` 里凡以 200 断言"上游错误"的段落（§1.2 #16-#21 的产品行为）都要改；同时计费口径（按上游状态码判定是否计费）需重核——**这是 B 真正的成本，不是改字符串**。
8. `retry-after` 在 chat 线补齐（若 B 顺手做）：无断言锁定，属新增行为。
9. C 家族补 `request_id`/后缀：`backtest_gap035_whitelist_e2e.py:150-152` 精确等值必破；单协议 `error.type` 若改成 `new_api_error`，§3.1 中 C 家族 5 处 `401 + type` 断言必破。

「不受影响」：`test_model_endpoint.mjs`、后台管理 API（`success:false` 家族）、日志导出壳、`/v1/models` 列表。

### 3.3 B 的下游行为面（只列可证据的）

- **状态码语义**：A 家族把上游 4xx 压成 200（`src/index.js:6727-6762` 自注 "legacy"）。选 B 会把"客户端可见失败率"从 0% 抬到真实值，直接影响：客户端重试/退避库、告警阈值、网关/CDN 的错误率统计、以及**按状态码计费/免计费**的判定（`src/index.js:6628-6634` 只在 `localError` 时释放预留，上游 4xx 计费路径另有一套）。改动前必须有一份"上游 4xx 是否计费"的口径文档，否则会在 B 里顺带改钱。
- **`retry-after`**：chat 线当前丢弃，单协议线保留（#17 vs #18）。若 B 统一，客户端退避行为会变（变好，但属行为变更）。
- **支持句柄**：body `request_id` 已被 1451 写成断言，说明它已被当作对外契约使用（用户报障可抄 body 里的 id）。B 若删掉，需同时在 header 保留（header 已有 `x-oneapi-request-id`）。
- **掩码**：上游对上游错误体做 URL/密钥掩码；本地 chat 逐字透传（#16 保留未知字段）。B 在这里是**安全性改善**，但也可能吞掉上游自定义字段（如 `metadata`），影响靠自定义字段排障的用户。

### 3.4 一处需要复核、但本刀不裁定的不一致

`tests/backtest_gap035_relay_realkey_e2e.py:120` 用**子串**匹配 message（`'not allowed' in message`），`tests/backtest_gap035_whitelist_e2e.py:152` 用**精确等值**。两者对"是否允许 message 后缀"的容错不一致。均可通过（因为命中的是 C 家族无后缀文案），但**若将来给 C 家族补后缀，前者过、后者破**。本刀只登记，不改断言、不判定谁对。

---

## 4. 选项表（A / B / 暂缓）

度量口径：`grep -rn "<fn>(" src --include=*.js` 计数（含定义行）。现壳由 **7 个生产者**覆盖：`relayErrorEnvelope`(19 命中)、`relayJsonError`(8)、`anthropicError`(10)、`geminiError`(23)、`errorResponse`(33)、`relayUpstreamErrorResponse`(8)，分布 **16 个文件**。

### 4.1 选项 A：维持本地外壳（留痕关闭 N4）

| 维度 | 内容 |
|---|---|
| 代码改动 | **0 行**（本刀已证明：不动实现即可留痕） |
| 测试改动 | **0 行** |
| 风险 | 把与上游的 6 类差异固化为契约（§2.3）；其中"chat 上游 4xx → 200"与"配额 429 vs 403"是**语义级**，不是格式级 |
| 回测口径 | 无需回测；以本包 §1.2 的 23 条实测行为作为"现状基线快照"，将来任一时刻可重跑复核（探针逻辑见 §1.1） |
| 关闭 N4 的条件（留痕即可关闭） | 见下方 4.1.1，四条全部满足 |
| 后续 lane | 无（可选：把 §1.2 快照做成 golden fixture，见 A-opt） |

**4.1.1 A 关闭 N4 的留痕条件（缺一不可）**

1. **用户书面选 A**（本报告 §4.4 勾选框 + 一句理由），存入 `reports/decisions/`（或本文件追加签字段）。
2. **三条偏离登记为"有意偏离"**并各写一句理由：
   - D1 `type` 值域用 OpenAI 细分 taxonomy 而非上游 `new_api_error` —— 理由候选：客户端按 `type` 分支更可用；1451 已锁。
   - D2 body 带 `request_id` —— 理由候选：SDK 丢弃未知 header，body 是唯一支持句柄（`backtest.py:3160-3163` 已如此论证）。
   - D3 配额 429（上游 403）+ chat 上游错误 200（上游真实码） —— **这两条必须单独签字**，它们改变客户端重试与计费语义，不能混在"格式差异"里默认通过。
3. **冻结声明**：在壳决策关闭后，任何"顺手对齐上游"的改动必须先开新 lane 并引用本包；禁止在功能 lane 里夹带壳改动。
4. **重开触发器**（任一命中即重开 N4）：上游改 `abortWithOpenAiMessage`/`ToOpenAIError` 形状；新增协议面；`tests/api-collection` 资产出现并被接入 CI；有付费方按 `error.type`/状态码投诉；计费口径变更。

**A-opt（可选加分项，不在本刀执行）**：把 §1.2 的 23 条场景做成 `tests/golden/error-shell.json`（只读快照 + 一次 `node` 比对），使"壳漂移"从"靠人看"变成"CI 红灯"。成本估：1 个测试文件 + 1 个脚本 ~120 行，无 src 改动。

### 4.2 选项 B：对齐上游 185e1e5

| 维度 | 内容 |
|---|---|
| 改动文件 | `src/index.js`（壳 + 20+ 调用点 + 透传状态码）、`src/relay/pipeline.js`、`src/anthropic.js`、`src/gemini.js`、`src/tasks/http.js`、`src/relay/{embeddings,moderations,rerank,images,audio,completions}.js`（调用点）、`src/relay/mjproxy.js`、`src/video/routes.js`；共 **16 文件 / 7 壳函数** |
| 行数估 | 壳函数重写 ~90 行 + 调用点语义迁移（type/code/message 三参数逐点裁决）~100 处 ≈ **250-400 行一次性 diff**；外加 chat 透传状态码 1 处（`src/index.js:6727-6762`）与 2 处 header |
| 测试改动面 | `tests/backtest.py` §3.1 所列 **17 处**断言块；2 个 gap035 e2e（`whitelist` 精确文案、`realkey` 子串）；6 个单测（`test_gap035_model_whitelist`、`test_model_endpoint` 不需改、`test_playground`、`test_sse` 若一并动流帧、`test_log_export`、`test_images`）；估 **60-90 行断言重写** |
| 非代码成本（真正的坑） | ① 上游错误"是否计费"的口径必须先定（§3.3），否则 B 会顺带改钱；② 上游掩码逻辑要移植，否则逐字透传保留泄密面；③ MJ/后台/视频这些上游没有对应物的壳，B 无法"对齐"，只能自定，B 的收益被摊薄 |
| 回测口径 | `python3 tests/backtest.py --mode local`（全量 1451 系，必须 100% 绿）+ `npm run test:unit`（或逐套件 `node tests/test_*.mjs`）+ 本包 §1.2 的 23 条快照逐条比对（**期望值全部改变**，需重新签发基线）+ 若要证明"对齐"，还需上游 185e1e5 侧同场景实跑对照（本刀未做，见 §5） |
| 后续 lane（只列，不执行） | L1 壳函数统一（7 函数 / 16 文件）→ L2 调用点 type·code·message 迁移（依赖 i18n 词表新增）→ L3 chat 透传状态码 + 计费口径复核（**独立 lane，需钱的口径签字**）→ L4 断言翻新（backtest + e2e + 单测）→ L5 golden fixture 建立 → L6 兼容公告与版本注记（对外 breaking） |
| 风险 | 5 个 lane 串行、跨 2 个测试层级；L3 与计费耦合，历史上有过"改状态码→改计费"的返工；且 B 完成后**并不等于**与上游一致（MJ/后台/视频仍本地），"对齐"这个说法本身会误导后续维护者 |

### 4.3 单一推荐 + 反方论点

**推荐：A（维持本地外壳）+ 本包留痕 + 可选 A-opt 快照。**

支持 A 的三条硬理由：

1. **现壳已是事实契约**：1451 系 17 处断言 + 8 个单测 + 2 个 e2e 按现状锁定，其中 `backtest.py:3160-3163` 还把"body 内 request_id"写成了**设计论证**（SDK 丢 header）。B 不是改格式，是推翻一条已经论证过的产品决定。
2. **B 的收益不可闭环**：上游自己没有 Gemini 形错误体（全仓 `RESOURCE_EXHAUSTED` 0 命中），也没有 MJ/后台/视频壳；本地 Gemini 形反而更贴 Google 规范。B 只能对齐"OpenAI/Anthropic 两条线的 type 值域与状态码"，却要付全仓 16 文件的迁移成本。
3. **B 会牵扯钱**：`chat 上游 4xx → 200` 与计费/预留释放逻辑相邻（`src/index.js:6628-6634`），L3 必须单独裁决。在无人签字计费口径的前提下推 B，等于把 doc-only 决策包变成计费变更。

**反方论点（B 的正当性，必须写进来）**

- 现壳的 `type` 值域是"本地发明"：上游维护者与第三方文档都按 `new_api_error` + `code` 描述，用户照上游文档排查会拿不到预期字段；长期看这是**认知债**，越晚还越贵。
- `chat 上游 4xx → 200` 是**真实缺陷级**行为（监控瞎、客户端不重试、`retry-after` 丢弃）。把它归入"有意偏离"需要非常强的理由；本刀没有找到任何书面理由，只找到代码注释自称 legacy。**如果用户在 D3 上不愿签字，B 的 L3 应当独立成刀先做**——这一点本刀明确写出，避免 A 被当成"什么都别动"。
- `error.type` 可缺失（#10/#19，`undefined` 被吞）是纯粹的 bug 面，不属于"风格差异"。即便选 A，也建议单开一刀修"type 缺失"（不涉及值域），本刀不执行。

**对 A 的反方**：A 的"零改动"是假象——登记三条偏离需要用户真签字；不签字的 A 只是"暂时不定"，N4 仍是开着的。

### 4.4 用户三选框（请勾选其一，本刀不代选）

- [ ] **A｜维持本地外壳**：按 4.1.1 四条留痕关闭 N4（含 D1/D2/D3 三条偏离签字）。→ 追加一句理由：__________
- [ ] **B｜对齐上游 185e1e5**：按 4.2 拆 L1-L6；其中 **L3（chat 状态码 + 计费口径）是否先行**请单独注明：是 / 否。→ 追加一句理由：__________
- [ ] **暂缓**：N4 保持开启，本包作为证据存档；下次开工需先回答"§3.3 计费口径"。→ 追加一句阻塞点：__________

（勾选后由用户所在 lane 写回本文件末尾"签字段"，本刀不预填。）

---

## 5. 覆盖边界、复现与未做项

### 5.1 本刀"做了但只覆盖到这里"（诚实边界）

| 项 | 状态 |
|---|---|
| 现壳 23 个场景实测 | ✅ 全部为 in-process Worker 实跑（非纸面推断） |
| 上游形状 | ✅ 全部来自 185e1e5 源码 file:line；**未在上游进程里实跑**（无 Go 构建/无 DB），故上游行为是"读码"而非"实测" |
| D1/DB 一致性 | ❌ 不宣称。全部用 `createFakeD1()` + `schema.sql`，与生产 D1 的差异不在本刀范围 |
| 1451 系全量回测 | ❌ 未跑 `tests/backtest.py`（需 live base + 完整种子）；本刀只跑了 `test_gap035_model_whitelist.mjs`（47/47）与三个探针 |
| 两个 gap035 e2e | ❌ 未跑（需 `BASE`） |
| 探针文件 | ❌ 未入库（`.probe/`，随克隆删除）；逻辑已在 §1.1 文字化，若要长期保留请走 A-opt |
| `tests/api-collection` | ❌ 树内不存在，未盘点 |
| 上游"上游错误是否计费" | ❌ 未取证。**这是 B 的前置条件**，本刀只标注不回答 |

### 5.2 复现命令（任何人可重跑 §1）

```bash
git clone --depth 1 --filter=tree:0 --no-checkout --single-branch \
  --branch migration/colab-20261126 <repo> gap035-shell
cd gap035-shell && git sparse-checkout set reports tests src && git checkout
git log -1 --format=%H            # 期望 d9055f3...
npm install sql.js --prefix external/tools --no-save
node tests/test_gap035_model_whitelist.mjs     # 47/47（不覆盖 HTTP 壳）
# 探针逻辑见 §1.1：fake D1 + schema.sql + worker.fetch() + stub globalThis.fetch
```

上游对照：

```bash
git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch main <upstream>
cd <upstream> && git fetch --depth 1 origin 185e1e51a0110b09098f466cebbdf4633cea2855
git checkout FETCH_HEAD && git log -1 --format='%H %s'   # 185e1e5 chore(deps): ...
git sparse-checkout set controller middleware relay relaykit service dto types i18n common model setting
```

### 5.3 证据附件（本刀产物）

1. 本文件 —— 唯一入库产物。
2. §1.2 表 + §1.2.1 JSONL —— 现壳实测原文（部分 rid 折叠，三行完整）。
3. §2.1/§2.3 —— 上游源码引用（file:line 全部可在 185e1e5 复核）。
4. §3.1 —— 断言行号全部在本基线上 `sed -n` 复核过。

### 5.4 与既往报告的关系

- `reports/square-usage-impl-20261201.md:138`：已证四棵树缺 `tests/api-collection`，本刀复用该结论（不重复取证）。
- 1451 系（`tests/backtest.py`）的"按现状断言"：本刀**只引用、不改写、不评判应然**。
- GAP-035 e2e(1400)：本刀**未重开、未修改、未执行**。

---

**签字段（用户填写，本刀不预填）**

```
选择：A / B / 暂缓 = ______
理由：__________________________
D3（配额 429、chat 上游错误 200）是否单独签字：是 / 否
日期：__________
```

NEWAPI-GAP035-SHELL-DECISIONPACK-DONE
