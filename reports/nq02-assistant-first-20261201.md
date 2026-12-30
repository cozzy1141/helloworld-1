# NQ-02 ⑤ · 首条 assistant 未补 user 前置 —— 窄修 1 处

- lane：`NQ-02-ASSISTANT-FIRST`（实施 lane，单点窄修）
- 分支：`migration/nq02-assistant-first-20261201`，从主头 **`migration/colab-20261126 @ 318f9d4703098a8ff8baef0ab1910cda46ff0b6e`** 切出，只推分支
- 范围：**1 处生产改动**（`src/protocol_convert.js` 的 `openAIMessagesToAnthropic`，函数末尾 +14 行）+ 新增独立套件 `tests/test_responses_claude_first_user.mjs`（未入链）
- **未**改 `package.json`（含 `package.json:11` 的 `test:unit` 单行 `&&` 链）、`wrangler.toml`、`src/index.js`、`src/anthropic.js`、`public/**`、`tests/backtest.py`；未合 main、未部署、未 force-push、未触碰主头 `318f9d4`
- 本 lane **不参与合入排序、不合并**（1492 §6 的链 lane 另开）
- marker 见文末

---

## 1. 取证（先读报告原文再动手）

### 1.1 1495 报告 §2 ⑤ 原文（`migration/nq02-fail-triage-20261201 @ 2977a4dd`，原样引用）

> | ⑤ | NEEDS-SRC | `2f29f2d:src/protocol_convert.js:209-276`；实测 roles `["assistant","user"]` | **需另开实施 lane**（首条 user 前置，窄修） |

同报告 §2 ⑤ 小节正文（原样引用其判定与两条代码证据）：

> | `src/protocol_convert.js:209-276` | `openAIMessagesToAnthropic` 全程只做 role 归类 + `push()` 合并相邻同 role，**无任何「首条必须 user」的兜底** |
> | 全仓静态 | 无 `ensureClaudeMessagesStartWithUser` 等价函数（grep 该名 0 命中） |
>
> ```text
> input: [assistant/prefill, user/go]
> ⑤ anthropic roles = ["assistant","user"] | first block = [{"type":"text","text":"prefill"}]
> ```
>
> **裁决 NEEDS-SRC**（窄修 1 处，无需产品拍板：这是协议合法性修复，不启用新能力）。实施 lane 须同时定「补哪种 user 内容」——1445 测试注释与 §3.2-2.8 均记录上游用文本块 `"..."` 兜底，实施时以回读上游原文为准。

### 1.2 1445 原文（§3.2 第 2.6 行 / 第 2.8 行，原样引用）

> | 2.6 | 会话首条为 assistant | **FAIL** | `:161,345` `ensureClaudeMessagesStartWithUser()` 补 `user` 前置 | `messages` 直接以 `assistant` 开头 | Claude 400（messages 必须以 user 开头） |
> | 2.8 | 空会话 | DIFF-OK | `:137-145,351-357` 用文本块 `"..."` 兜底 | `messages:[]` | 两边都不是正常客户端请求；仅记录 |

1445 §4 候选 NQ02-5 修面原文：`openAIMessagesToAnthropic`（窄修，1 处）。

### 1.3 上游原文回读（本轮唯一新增取数，1 次 raw GET，无 clone）

- 文件：`QuantumNous/new-api@bea3616473` → `relaykit/relayconvert/internal/oai_responses/to_claude_messages_req.go`
- 取数：`curl raw.githubusercontent.com/...` → 360 行；`git hash-object` = **`6e5d0a36fe6cb3b5108f941cd60b5ea574fe1ea6`**，与 1445 §2 表中登记的 blob sha1 **逐字节一致**（该文件即 1445 的 oracle，非二次解释）
- 原文（`:345-360`，逐字）：

```go
func ensureClaudeMessagesStartWithUser(messages []dto.ClaudeMessage) []dto.ClaudeMessage {
	if len(messages) > 0 && messages[0].Role == "user" {
		return messages
	}
	return append([]dto.ClaudeMessage{
		{
			Role: "user",
			Content: []dto.ClaudeMediaMessage{
				{
					Type: "text",
					Text: kitutil.GetPointer("..."),
				},
			},
		},
	}, messages...)
}
```

- 调用点原文（`:160-162`）：`if len(claudeRequest.Messages) > 0 || len(systemMessages) > 0 { claudeRequest.Messages = ensureClaudeMessagesStartWithUser(claudeRequest.Messages) }`；空分段填充 `"..."` 的另一处（`:137-145`）与 1445 §3.2-2.8 一致。

→ **占位选值定为 `"..."`（3 个 ASCII 点）**，理由见 §3。

### 1.4 当前主头代码事实（`318f9d4`）

- `grep -n openAIMessagesToAnthropic src/protocol_convert.js` → `:209`（定义）、`:739`（唯一调用点，位于 `fromChatRequest` 的 `WIRE_ANTHROPIC` 分支）；全仓其它文件 0 命中。
- `grep -n "ensureClaudeMessagesStartWithUser" -r src/` → **0 命中**（修前）。
- 1495 引用的 `:209-276` 行号在本主头**未漂移**（函数仍在 209 起）；但按任务要求**以函数名定位**，不依赖行号。NQ-03 的 `flattenTopLevelSchema` 已在此树内（`grep -c` = 3 处），与本项无交集。
- Claude 请求体的唯一构造路径：`toChatRequest(WIRE_RESPONSES)` → `fromChatRequest(WIRE_ANTHROPIC)` → `openAIMessagesToAnthropic`（`src/index.js:7326` 的 Responses 组合路径）。`src/anthropic.js` 只做本地 echo/计费/响应体（`buildMessage`/`extractLastUser`/`inputTokens`），**不构造上游 Claude 请求**，未改动。

---

## 2. 实现（唯一生产改动）

文件 `src/protocol_convert.js`，函数 **`openAIMessagesToAnthropic(messages)`**：

- 修后函数行区间：**`:209-291`**（修前 `:209-276`）
- 新增行区间：**`:276-289`**（14 行 = 11 行注释 + 3 行代码），diff hunk 头 `@@ -273,6 +273,20 @@`

```diff
     push('user', blocks);
   }
+  // Claude REQUIRES messages[0].role === "user" (...)
+  // ... 12 行注释，含上游文件/函数/钉死 commit 与占位理由 ...
+  if (out.length > 0 && out[0].role !== 'user') {
+    out.unshift({ role: 'user', content: [{ type: 'text', text: '...' }] });
+  }
   return { system, messages: out };
 }
```

语义：

1. 判定条件是**渲染后**（经过 role 归类 + 相邻同 role 合并后的）`out`，不是原始输入，因此 `tool`→`user`、`system` 被剥离后的真实首条才决定是否补——与上游「先渲染再 `ensure…`」的次序一致。
2. `out.length > 0` 才补：空会话保持 `messages: []`，**不改变** 1445 §3.2-2.8 已登记的 DIFF-OK 行为（本 lane 只做 ⑤，不顺带改 2.8）。
3. 已有 `user` 首条时**一字不改**（`notEqual` 引用级断言见套件第 7 条）。
4. 除 `unshift` 一条外，**不重排、不合并、不改写**任何既有消息（第 3 条断言对 `slice(1)` 做 `deepEqual`）。
5. 占位块是**每次调用新建**的对象（第 12 条断言证明跨请求无共享可变状态）。

---

## 3. 占位内容选值与理由

**选值：单个文本块 `{type:"text", text:"..."}`**（ASCII 三点，非 `…` U+2026，非空串）。

| # | 理由 | 依据 |
|---|---|---|
| 1 | **与上游逐字同形**：上游 `ensureClaudeMessagesStartWithUser` 补的就是 `Content: [{Type:"text", Text:"..."}]` | §1.3 原文（blob `6e5d0a3…` 已核 sha1） |
| 2 | **最小占位**：`"..."` 是 3 字符、单块、纯文本；不需要 `document`/`image`/`tool_result` 之类会引入新语义或新失败面的段类型 | 上游同函数只此一种形态 |
| 3 | **避开「空 content」这个二级 400**：Anthropic 同时拒绝 `content: []` 的空 user turn；`"..."` 保证 user turn 非空 | 上游 `:137-145` 对空分段也是用 `"..."` 兜底（1445 §3.2-2.8） |
| 4 | **不改写业务语义**：不是「把 assistant 内容搬到 user」（那会篡改对话），只是给协议一条合法起始轮；文本量最低，对计费/估算影响可忽略（且上游同值，两边 token 估算口径一致） | 上游同函数；1445 §4 NQ02-5 |
| 5 | **未选空串/空格/`"(empty)"`/`"continue"`**：空串会被 Claude 拒；空格无法与「真实空输入」区分；后两者是自造文案，会与上游字节级 oracle 分叉，破坏后续等价性回归 | 保守选择 oracle 原文 |

---

## 4. 修前 / 修后实测（同一探针，逐字输出）

探针：`toChatRequest(WIRE_RESPONSES,{model:'gpt-test',input})` → `fromChatRequest(WIRE_ANTHROPIC,…)`。
输入与 1495 的实测输入同形：

```text
input = [
  {role:'assistant', content:[{type:'output_text', text:'prefill'}]},
  {role:'user',      content:[{type:'input_text',   text:'go'}]},
]
```

| | `chat.messages` roles | `anthropic.messages` roles | 首块 | 尾部两条 |
|---|---|---|---|---|
| **修前**（`318f9d4` src，stash 后实测） | `["assistant","user"]` | **`["assistant","user"]`** | `[{"type":"text","text":"prefill"}]` | 原样 |
| **修后**（本分支） | `["assistant","user"]`（canonical 层不动） | **`["user","assistant","user"]`** | `[{"type":"text","text":"..."}]` | `assistant/prefill`、`user/go` 逐字不变 |

- 修前实测与 1495 §2 ⑤ 的 `roles ["assistant","user"]` **完全一致**（复现成立，非换输入）。
- 修后 `roles[0] === "user"`，Claude 的「messages 必须以 user 开头」前置条件满足；canonical chat 层**未改**（该层本就无需合法化，Claude 渲染侧才是拒因）。

---

## 5. 测试

### 5.1 新增套件 `tests/test_responses_claude_first_user.mjs`（12 条，未入链）

`node tests/test_responses_claude_first_user.mjs` → **`12/12 passed`**；`node --test tests/test_responses_claude_first_user.mjs` → **`# pass 1 / # fail 0`**（文件级）。

| # | 断言 |
|---|---|
| 1 | ⑤ 首条 assistant → roles `["user","assistant","user"]`，首位为 user |
| 2 | ⑤ 占位即上游最小块 `{type:"text",text:"..."}`，单块、纯 text |
| 3 | ⑤ 既有消息只整体后移一位，内容/顺序逐字不变 |
| 4 | ⑤ 后续 assistant 轮次不加占位 |
| 5 | ⑤ 首条 `function_call` 项（同样会以 assistant 开头）也补前置，`tool_use`/`tool_result` 段不受影响 |
| 6 | ⑤ `instructions`/system 不计入首轮（system 仍走顶层 `system`） |
| 7 | **回归**：user 首条会话逐字不变、无 `"..."` 注入 |
| 8 | **回归**：纯字符串 `input`、`function_call_output` 首条（渲染为 user）均不改 |
| 9 | **回归**：空会话保持 `messages: []`（1445 §3.2-2.8 DIFF-OK 未被顺手改掉） |
| 10 | **回归**：chat 线（`fromChatRequest(WIRE_ANTHROPIC)` 直入）同规则 |
| 11 | ⑤ `model`/`max_tokens`/`tools`/`tool_choice` 不受影响 |
| 12 | ⑤ 占位块每次新建，跨请求无共享可变状态 |

### 5.2 既有在链/相关套件（未改任何既有断言）

| 套件 | 结果 |
|---|---|
| `node tests/test_protocol_convert.mjs` | `== RESULT: 35 passed, 0 failed ==`（链路内套件，修前修后同值） |
| `node tests/test_channel_adapter.mjs` | `16 passed, 0 failed` |
| `node tests/test_completions.mjs` | `35 passed, 0 failed` |
| `node tests/test_gemini.mjs` | `36 passed, 0 failed` |
| `node tests/test_responses_compaction.mjs` | `7 passed, 0 failed` |
| `node tests/test_native_channel_adapters.mjs` | `17 passed, 4 failed` —— **前置既有失败，与本项无关**：把 `src/protocol_convert.js` stash 回 `318f9d4` 后同命令仍为 `17 passed, 4 failed`（失败项为 native vendor adapter/bedrock/channel_adapter 解析，该套件**不在 `package.json:11` 链上**，且不 import `protocol_convert.js`） |

### 5.3 完整回测（fresh D1 + 隔离 Worker）

环境（仅本地隔离工作树，全部不入库）：

1. 全新 D1：`rm -rf .wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql -y` → `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`
2. `.dev.vars`（gitignore 命中 `.gitignore:3`）：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、伪 `GITHUB_CLIENT_SECRET`、`JWT_SECRET=dev-only-insecure-secret-change-me`、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=1-65535`（与 1492/iteration-010 同一本地前置口径，否则 mock upstream 的 `127.0.0.1:<rand>` 会被 SSRF 拒，实测 902/1004）
3. `wrangler dev --local --ip 127.0.0.1 --port 8961 --inspector-port 8962`（隔离端口，非 8787；回测后已 kill，8961 已确认 `connection refused`）
4. `python3 tests/backtest.py --mode local --base http://127.0.0.1:8961 --no-reseed`

结果：

```text
==> 1004/1004 passed. reports: .../reports/backtest-local.json
EXIT=0        PASS=1004    FAIL=0    SKIP=0
```

- **与基线同值 1004/1004**：未出现环境类 FAIL，因此不需要按 1492 口径报「增量 0」，也未编造数字。
- **PASS/FAIL/SKIP 名单 diff = 空**：FAIL 集合 ∅→∅（`0 - 0`），SKIP 集合 ∅→∅（`0 - 0`），PASS 计数 1004→1004；本项改动不新增/不删除任何回测项（新增套件**不入链、不入回测**）。
- 回测生成物 `reports/backtest-local.json`/`.md` 已 `git checkout --` 还原到 HEAD，不随本 lane 提交（与本仓库既有惯例一致）；原始日志留存 `/tmp/nq02-backtest-final.log`，快照副本 `/tmp/nq02-backtest-local.{json,md}`（均为本次会话临时文件，不入库）。

---

## 6. 改动面与未改清单

`git status --short`（本分支相对 `318f9d4`）：

```text
 M src/protocol_convert.js                     ← +14 行，函数 openAIMessagesToAnthropic
?? tests/test_responses_claude_first_user.mjs  ← 新增套件（未入链）
```

- `git diff --stat package.json wrangler.toml src/anthropic.js src/index.js` → **空**（`package.json:11` 的 `test:unit` 单行 `&&` 链未被改；新测试**不入链**，链 lane 另开，见 1492 §6）
- 未新增端点、未新增 option、未改价、未改错误体、未改 `wrangler.toml`
- 未触碰 `tests/test_responses_claude_equiv.mjs`（该套件在 NQ-02 分支 `9df96d3` 上，本主头**不存在该文件**）；1495 §4.5 登记的「NQ-03 合入后 2 条断言需翻面」**仍原样留给 NQ-02 侧**，本 lane 不翻期望值
- 未改主头 `318f9d4`、未合 main、未部署、未 force-push

### 6.1 合入时 rebase 参考（精确函数名与行区间）

| 项 | 值 |
|---|---|
| 文件 | `src/protocol_convert.js` |
| 函数 | `openAIMessagesToAnthropic`（唯一调用点 `:739`，`fromChatRequest` 的 `WIRE_ANTHROPIC` 分支） |
| 修后函数区间 | `:209-291` |
| 新增行区间 | `:276-289`（14 行 = 11 注释 + 3 代码） |
| diff hunk | `@@ -273,6 +273,20 @@ function openAIMessagesToAnthropic(messages)`（上下文行 `push('user', blocks);` / `}` / `return { system, messages: out };` / `}`，hunk 头里的 `-273` 即 git 上下文起点，非新增行） |
| 与 NQ-03 的关系 | NQ-03（`flattenTopLevelSchema`）**已在主头内**（本分支基线即 `318f9d4`），二者改的是不同函数（NQ-03 在 `chatToolsToAnthropic` 一带 `:401`；本项在 `openAIMessagesToAnthropic`），**不存在与 NQ-03 分支的冲突**；本 lane 不臆断其它分支冲突情况 |

---

## 7. 与合入排序的关系（不越界）

- 1492 §6 已定：NQ-03 → NQ-04 → NQ-05 三支串行 `--no-ff`，链 lane 另开。**本 lane 不参与合入排序、不合并、不改链路**。
- 若后续把本分支与 NQ-02 分支一并处理：本项只加 `user` 前置，会让 1445 §3.2-2.6 的 FAIL 行翻面（`["assistant","user"]` → `["user","assistant","user"]`），即 1445 套件中该行的「实测」列将不再等于其登记值；该套件的期望值更新属 NQ-02 侧（1495 §4.5），**不在本 lane**。

## 8. 结论

⑤ 窄修完成：Responses/chat → Claude 渲染路径在首条非 user 时补一条 `{role:"user",content:[{type:"text",text:"..."}]}`，占位逐字取自上游 `ensureClaudeMessagesStartWithUser`（`bea3616473`，blob sha1 已核）；其余消息顺序/内容零改动，空会话与 user 首条行为零变化。新增 12 条断言套件 12/12，链路内既有套件未见回归（`test_protocol_convert` 35/35 等），fresh-D1 全量回测 **1004/1004，FAIL 0，SKIP 0**，名单 diff 为空。

NEWAPI-NQ02-ASSISTANT-FIRST-DONE
