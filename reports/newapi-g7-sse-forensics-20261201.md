> **[落档注记 · Q389 · 2026-12-03]** 本文按 blob 原文取自带 `migration/g7-sse-forensics-20261201`（提交 `165da9a63b14e1be2128ec7307dfe598eb2fb3db`）`reports/newapi-g7-sse-forensics-20261201.md`，逐字保留原文、未改动任何结论；末行 marker `NEWAPI-G7-SSE-FORENSICS-DONE`，SSE 对照结论 `ALIGNED`（G7 可关、src/** 零改动）。本次仅追加本注记行，正文一字未删。

# NEWAPI G7 · SSE 帧字节取证 + 1436 两处「反转结论」独立复核

- lane：`migration/g7-sse-forensics-20261201`（只新增本文件；`src/**`、`tests/**`、`package.json` 零改动）
- 本方基线：`migration/colab-20261126` = `2f29f2d`（未触碰；本 lane 起点 `migration/drift-queue-20261201` = `d7fcad6`）
- 上游：`QuantumNous/new-api`，钉死基线 `04dfcbb7128982d78b63a2ecb15f6d20c7305f44`（committer date `2026-11-27T17:12:36Z`，root tree `38cb6ab1d0b025ac4ed4968cee8691787e0c816b`），对照基线 `185e1e51a0110b09098f466cebbdf4633cea2855`
- 方法：GitHub REST 直读（tree 枚举 → contents/blob base64 解码）；**未 clone 上游**、**未 fetch 我方**、未跑门禁
- API 用量：**11 次 core**（预算上限 30；`code_search` 0 次）；无 `Retrying (attempt` 出现

---

## A. 复核 1436 的两条修正

### A1. `src/sse.js` 的帧拼接函数原文（转义显示）

`src/sse.js:133-139` 逐字原文：

```js
// Serialize one SSE data frame. `data` may be an object (JSON encoded) or the
// literal string '[DONE]'.
export function frame(data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}
```

实测字节（`node -e` 直接调用 `src/sse.js` 导出函数，非静态阅读）：

```
frame({a:1,b:'x\ny'})  → JSON "data: {\"a\":1,\"b\":\"x\\ny\"}\n\n"
                       → hex  646174613a207b22…0a0a（原串 52 hex，已截断；任务书标 56，实测 52）
frame('[DONE]')        → JSON "data: [DONE]\n\n"   (14 bytes)
```

逐字符断言 —— **等价于 `data: <payload>\n\n`，成立**：

| 位 | 事实 | 来源 |
|---|---|---|
| `d a t a : SPACE` | 前缀 6 字节 `64 61 74 61 3a 20` = `data: `，冒号后**恰好一个空格** | hex `646174613a20…` |
| payload | 对象 → `JSON.stringify`；字符串 → 原样。JSON 内换行被**转义为 `\n`（两字符 `5c 6e`）**，不产生裸 LF | hex `…5c6e…` |
| 结尾 | **双 LF**：`0a 0a`，即恰好两个 `\n`，即为 SSE 的空白行终止符 | hex 尾 `7d0a0a` / `5d0a0a` |
| `\r\n` | **不存在** `0x0d`（无 CRLF）；终止符不是 `\r\n\r\n` | 全串 hex 无 `0d` |
| `event:` 行 | `frame()` **不发送** `event:`（OpenAI `chat.completion.chunk` 契约只用 `data:`）。需要 `event:` 的路径各有独立函数，字节同为单空行终止：`src/anthropic.js:59-61`（`event: ${type}\ndata: ${…}\n\n`）、`src/responses.js:34-36` 同形 | `grep -n 'data: \${' src/*.js` |
| 多行 `data:` | **不做多行拆分**（不按 SSE 规范把裸 LF 拆成多条 `data:` 行）；依赖 payload 侧 JSON 转义。与本轮上游实现（不拆分）**同构** | 见 B 段 `writeData` |
| 额外空行 | 全仓 `src/**` 无 `\n\n\n`：`grep -rn '\\n\\n\\n' src/*.js` → 0 命中 | 同左 |
| 心跳行 | `src/sse.js:40` `': heartbeat\n\n'`（注释行 + 空行，符合 SSE comment 语义，不被客户端当作 data） | 原文 |

**结论 A1：1436「我方 `src/sse.js:136-139` 已是 `data: X\n\n`，SSE 帧尾无需动作」= 成立（CORRECT）。** 1429 的「SSE 帧尾是漂移项、需要动作」在本方侧**不成立**（反向被推翻）。

### A2. Responses→Claude（`anthropic` 兼容）转换器：`185e1e5` 已在，非 `bea3616473` 引入

实测证据（全部来自 GitHub 直读，非引用 1436 文本）：

1. **基线存在性与体量**（`GET contents/relaykit/relayconvert/internal/oai_responses/to_claude_messages_req.go?ref=185e1e5…` → HTTP **200**）：

| 项 | 值 |
|---|---|
| path | `relaykit/relayconvert/internal/oai_responses/to_claude_messages_req.go` |
| blob sha @`185e1e5` | `423f966399fad2fdd84e5e1cbdd545a4f000f789` |
| size / lines | **11763 B / 360 行** |
| sha256 | `ea587a59defa3239a32b4b2baa672ce59a94642ec2977274b4bfd0dd0285869e` |
| blob sha @`04dfcbb` | `6e5d0a36fe6cb3b5108f941cd60b5ea574fe1ea6`（11766 B，+3 B） |

基线原文首行实测（`sed -n '1,40p'`）：

```go
package oairesponses
...
func convertOpenAIResponsesRequestToClaudeMessages(c context.Context, info convmeta.Meta, request any) (any, error) {
	responsesRequest, err := OpenAIResponsesRequestFromAny(request)
	if err != nil { return nil, err }
	return OpenAIResponsesRequestToClaudeMessages(c, info, responsesRequest)
}

func OpenAIResponsesRequestToClaudeMessages(c context.Context, info convmeta.Meta, req *dto.OpenAIResponsesRequest) (*dto.ClaudeRequest, error) { … }
```

2. **注册表在基线也已接线**（`GET contents/relaykit/relayconvert/request_registry.go?ref=185e1e5…` → HTTP **200**；blob `584656e1eef350805ba9fc3eeb16012534e10333`，18213 B，sha256 `e94d7196a93bfbdc089bb18611ba9fc1980211e96f3ddd8ef271b5442abbf89e`）——**该 blob sha 与 `04dfcbb` 树中同路径 blob sha 完全相同**（逐字节相同）：

```
:74	requestConverterResponsesToClaude = ConverterOpenAIResponsesToClaudeMessages
:83	ConverterOpenAIResponsesToClaudeMessages = "openai_responses_to_claude_messages"
```

3. **`bea3616473` 实际改了什么**（`GET commits/bea3616473` → HTTP 200；`sha bea3616473070fc1c6060e4b029fd66429c1d5f8`，`2026-11-27T12:13:18Z`，message `feat(relay): 路由转换器支持 OpenAI Responses 转 Anthropic Messages (#8465)`，**files=19**）：

```
pluginkit/provider_test.go +5/-0        relaykit/dto/channel_settings.go +8/-7
pluginkit/v1.d.ts +1/-1                 relaykit/dto/channel_settings_test.go +30/-14
pluginkit/v1.md +1/-0                   relaykit/relayconvert/request_registry_test.go +5/-4
pluginkit/v1.schema.json +1/-1          web/src/features/channels/lib/advanced-custom.ts +14/-5
relay/channel/advancedcustom/adaptor.go +13/-1   web/.../advanced-custom.test.ts +27/-0
relay/channel/advancedcustom/adaptor_test.go +101/-0   web/src/features/channels/types.ts +1/-0
web/src/i18n/locales/{en,fr,ja,ru,vi,zh,zh-TW}.json 各 +1/-0
```

**19 个文件里没有任何 `relayconvert/internal/**` 转换器实现文件**（`request_registry_test.go` 只是测试）。patch 本体（实测原文）确认它做的是「允许值开放 + 路径校验合并 + 渠道走性」：

- `relaykit/dto/channel_settings.go`：新增常量 `advancedCustomConverterOpenAIResponsesToClaudeMessages = "openai_responses_to_claude_messages"`（`:192` 区），加入 `IsAdvancedCustomConverterAllowed` 白名单（`:481` 区），并把 `validateAdvancedCustomConverterPath` 中 `OpenAIResponsesToOpenAIChat` / `OpenAIResponsesToGemini` 两个 case **合并**成含新值的多值 case（`:693` 区，`/v1/responses` 校验）。
- `relay/channel/advancedcustom/adaptor.go`：`ConvertOpenAIResponsesRequest` 新增 `case relayconvert.ConverterOpenAIResponsesToClaudeMessages`（类型断言到 `*dto.ClaudeRequest`）；`DoResponse` 把新值并入 `ConverterOpenAIChatToClaudeMessages` 分支（走 `claudeAdaptor`）；`shouldApplyClaudeHeaders` 加新值。
- `pluginkit/v1.*`：允许值枚举同步；`web/**`：TS 联合类型 + 8 个语种文案 + 测试。

4. **反证（谁真正改过转换器文件）**：`GET commits?path=…/to_claude_messages_req.go&sha=04dfcbb&per_page=5` → HTTP 200，最近 5 次：

```
5ff8157dd2 2026-11-27T11:16:11Z  fix(relaykit): flatten top-level oneOf/anyOf/allOf in Claude input_schema
d0b840e75f 2026-10-22T12:21:04Z  fix(relay): keep the client's JSON Schema property order
e0483122c7 2026-10-09T11:53:38Z  fix(relayconvert): drop trailing assistant text from Responses input …
0a03088e0e 2026-10-07T14:56:12Z  fix(relayconvert): fix lossy conversions and converted-stream failure …
1a4166d8e8 2026-10-01T11:50:53Z  fix(relayconvert): keep Responses custom tools on Claude and Gemini up …
```

最近一次（`5ff8157dd2`，比 `bea` 早 57 分钟）改的是 G5 的 schema flatten；`bea3616473` **不在**该文件的变更历史上。

**结论 A2：1436「转换器在 `185e1e5` 已存在、`bea3616473` 只是把允许值开放给 advancedcustom/插件渠道」= 成立（CORRECT）。** 1429 把 G4 读成「NEW-CONVERTER（新转换方向）」属于**归属误判**。

### A3. 综合判定

**`1436-CORRECT`**（两条独立成立，均以本轮实测原文为准，未引用 1436 自身文本）：

| # | 1436 断言 | 本轮实测 | 判定 |
|---|---|---|---|
| ① | Responses→Claude 在 `185e1e5` 已存在；`bea` 只开允许值 | blob `423f9663…`/360 行/@185e1e5；registry blob 两者相同；`bea` 19 文件不含实现体；`5ff8157dd2` 才是最近改动 | **CORRECT** |
| ② | 我方 `src/sse.js:136-139` 已是 `data: X\n\n`，帧尾无需动作 | 实测 hex `…7d 0a 0a`，无 `0d`，无三连 LF，全仓无 `\n\n\n` | **CORRECT** |

---

## B. 上游 SSE 帧真实字节（换方法：tree 枚举 → blob 解码）

### B1. 路径定位（不出于猜测）

1. `GET /repos/QuantumNous/new-api/git/trees/04dfcbb7128982d78b63a2ecb15f6d20c7305f44?recursive=1` → HTTP **200**，`truncated=false`，**3312** entries（1.02 MB）。本地过滤 `(sse|event)` 且 `.go`：
   - `common/custom-event.go`
   - `relay/channel/providerplugin/eventstream.go`
   - `relay/channel/providerplugin/eventstream_test.go`
   - `common/` 下另枚举得 `common/endpoint_type.go` 等 100+ 路径（`common/` 前缀 blob 全量已落表）。
2. 方法学注记（诚实披露）：该 tree 响应的顶层 `sha` 字段回显为请求的 commit sha（`04dfcbb…`），而 `commits/04dfcbb` 给出的真实 root tree 是 `38cb6ab1d0b0…`。为排除镜像/代理回显造成的伪证，**另取** `git/trees/38cb6ab1…?recursive=1` → HTTP **200**，`sha 38cb6ab1…`、同样 **3312** entries → 两次枚举结果一致，blob sha/size 一致。

### B2. 命中路径取原文（`contents?ref=` base64 解码，附 blob sha + sha256）

| 路径 @ref | HTTP | blob sha | size | sha256 |
|---|---|---|---|---|
| `common/custom-event.go` @`04dfcbb` | 200 | `4ba00cd34b5a67a965c6ec1b959288a7ec66159a` | 1856 | `976bdfe44d5607032de6992602b7363a0ae5cfb27622d0da1fa9d9d6553d00b9` |
| `common/custom-event.go` @`185e1e5` | 200 | `4ba00cd34b5a67a965c6ec1b959288a7ec66159a`（**同上，逐字节相同**） | 1856 | `976bdfe4…d6553d00b9` |
| `relay/helper/common.go` @`04dfcbb` | 200 | `977fdf0e4fb414a910af8651c5021c3e018ffb95` | 10578 | `8a2845d95e5d9d2f931d667954b1d8a0db0c7605377a196b7cd3a6d7e9c80633` |
| `relay/helper/common.go` @`185e1e5` | 200 | `16e5deff85c798358c261ee1f423e7f6dd5c5f1e` | 10580 | `5a2e376c…85fbaf（原串 64 hex，已截断）` |

`relay/helper/common.go` 两个 ref 的**唯一差异**（实测 `diff`，单行）：

```diff
236c236
< 	c.Render(-1, common.CustomEvent{Data: fmt.Sprintf("data: %s\n", data)})   # 185e1e5
---
> 	c.Render(-1, common.CustomEvent{Data: fmt.Sprintf("data: %s", data)})    # 04dfcbb
```

### B3. 上游 `common.CustomEvent.Render` 实现原文（`04dfcbb`，转义显示）

```go
// common/custom-event.go:46-48
var dataReplacer = strings.NewReplacer(
	"\n", "\n",      // 实质 no-op：不拆分、不转义裸 LF
	"\r", "\\r")

// common/custom-event.go:59-62
func encode(writer io.Writer, event CustomEvent) error {
	w := checkWriter(writer)
	return writeData(w, event.Data)   // Event / Id / Retry 字段被忽略：永不输出 `event:` / `id:` / `retry:` 行
}

// common/custom-event.go:64-73
func writeData(w stringWriter, data any) error {
	if _, err := dataReplacer.WriteString(w, fmt.Sprint(data)); err != nil {
		return err
	}
	if strings.HasPrefix(data.(string), "data") {   // 仅当 data 以 "data" 开头
		_, err := w.writeString("\n\n")             // 固定补双 LF（SSE 空白行终止符）
		return err
	}
	return nil
}

// common/custom-event.go:75-78
func (r CustomEvent) Render(w http.ResponseWriter) error {
	r.WriteContentType(w)
	return encode(w, r)
}
```

`relay/helper/common.go:235-237`（`ResponsesStream` 帧，两个 ref 均为该三行、仅 `:236` 不同）：

```go
c.Render(-1, common.CustomEvent{Data: fmt.Sprintf("event: %s\n", resp.Type)})
c.Render(-1, common.CustomEvent{Data: fmt.Sprintf("data: %s", data)})     // 04dfcbb；185e1e5 为 "data: %s\n"
_ = FlushWriter(c)
```

合并 `writeData` 后**实际落到 wire 的字节**：

| ref | Data 入参 | `writeData` 行为 | 线上字节 |
|---|---|---|---|
| `04dfcbb` | `"data: <json>"` | 前缀命中 → 补 `\n\n` | `data: <json>\n\n`（**单空行**） |
| `185e1e5` | `"data: <json>\n"` | 前缀命中 → 再补 `\n\n` | `data: <json>\n\n\n`（**多一空行**） |
| 两者 | `"event: <type>\n"` | 前缀不命中 → 不补 | `event: <type>\n`（由紧随其后的 data 帧的双 LF 收尾 → `event: t\ndata: X\n\n`） |

即上游那次改动修的是**基线多出的一个空行**，`04dfcbb` 的输出才是 `data: X\n\n`。

### B4. 与我方 `src/sse.js` 的逐帧对照结论：**`ALIGNED`**

| 帧位 | 上游 `04dfcbb` | 我方 | 判定 |
|---|---|---|---|
| OpenAI chat data 帧 | `data: <json>\n\n`（`writeData` 补 `\n\n`，`:64-73`） | `src/sse.js:136-139` → `data: <payload>\n\n`（实测 hex `…0a0a`） | 逐字节一致 |
| 终止符 | 双 LF，无 CR | 双 LF `0a 0a`，无 `0d` | 一致 |
| 尾部 `[DONE]` | 同走 `writeData` → `data: [DONE]\n\n` | `frame('[DONE]')` = 14 B `data: [DONE]\n\n` | 一致 |
| event+data 帧（Responses/Claude 面） | `event: <type>\ndata: <json>\n\n` | `src/responses.js:35`、`src/anthropic.js:61` 同形同字节 | 一致 |
| 多行 data | 不拆分（`dataReplacer` 的 `\n→\n` 为 no-op） | 不拆分（JSON 转义） | 一致 |
| 我方是否残留基线的「多一空行」 | — | `grep -rn '\n\n\n' src/*.js` → **0 命中** | 无残留 |

**B5. 判定与动作**：`ALIGNED` → **G7 可关（CLOSE），无需实现 lane，`src/**` 零改动。** 唯一登记性备注（不构成动作、不改任何代码）：

- 上游 `common/custom-event.go:59-62` 的 `encode` 忽略 `Event/Id/Retry`，故 `event:` 只能靠调用方把 `"event: …"` 塞进 `Data`（并因此吃不到 `\n\n` 自动补齐）；`:68` 的 `data.(string)` 在 `Data` 非 string 时 panic。这两点是 `04dfcbb` 头部**可直接引 file:line 复现的实现形态**，仅作事实登记，**不构成本轮结论所依赖的「上游缺陷」判定**（我方 `frame()` 走独立实现，不受影响）。

---

## C. 与 1429 / 1436 的关系

- 1429 判「SSE 帧尾/Responses→Claude 转换器 是漂移项、需要动作」→ **本轮不支持**（B 段 `ALIGNED`、A2 归属误判）。
- 1436 的两条反转 → **本轮独立复核为 `1436-CORRECT`**；证据全部重取，未引用 1436 的既有结论。
- 1434 的 `NQ-01`（G7 SSE 帧字节取证）**已补齐**：`common.CustomEvent.Render` 原文已取到（`04dfcbb` blob `4ba00cd3…`，sha256 `976bdfe4…`），该 lane 的唯一缺口关闭。
- 本轮**未**改变 1404/1429 对 44 项本体、N1–N4、GAP 队列的任何判定；不代定任何未决项。

## D. 边界与合规

- 只新增 `reports/newapi-g7-sse-forensics-20261201.md`；`src/**`、`tests/**`、`package.json`、`schema.sql` 零改动；未合 main；未跑门禁；未触碰 `migration/colab-20261126`。
- 未 clone 上游（未产生任何 pack），仅 11 次 REST core 调用；未打印任何凭据。
- 所有上游事实均带 `ref` + `blob sha` + `sha256`；未把「上游有缺陷」写成结论（见 B5 备注）。
- push 后 `git ls-remote` 回读结果见交付消息。

---

## E. 复核结论一行摘要

**`1436-CORRECT`** —— ① 转换器 `185e1e5` 已在（blob `423f9663…`, 360 行），`bea3616473` 只改允许值/路由/插件类型/i18n（19 文件，零实现体）；② 我方 `src/sse.js:136-139` 字节 = `data: <payload>\n\n`（hex `…0a0a`，无 CR、无双空行）；**上游 `04dfcbb` 线上字节同为 `data: X\n\n` → `ALIGNED`，G7 可关、无需实现 lane。**

NEWAPI-G7-SSE-FORENSICS-DONE
