# NQ-02 FAIL ④ · `input_file` 内容段丢失（base64 形态先行修复）

- lane：`NQ-02-INPUT-FILE`（实施 lane，只推分支，不合主头）
- 分支：`migration/nq02-input-file-20261201`，从主头 **`migration/colab-20261126 @ a807c0ae22e474f18d6dbde7580e7e621dd8d42f`** 切出（`ls-remote` 实测，见 §7.1）
- 开工前 `ls-remote` 核对：目标分支**不存在**（`refs/heads/migration/nq02-input-file-20261201` 无输出）→ 从头做，无二次写
- 范围：**1 个生产文件**（`src/protocol_convert.js`，+104/−4）+ 新增独立套件 `tests/test_responses_input_file.mjs`（18 例，未入链）+ 本报告
- **未**改 `package.json`（含 `package.json:11` 的 `test:unit` 单行 `&&` 链，`git diff a807c0ae HEAD -- package.json` = 0 行）、未改 `wrangler.toml` / `tests/backtest.py` / `public/**` / `src/index.js`；未合 `main`、未合主头、未部署、未 force-push
- marker 见文末

---

## 1. 前置取证（先读报告原文再动手）

### 1.1 1495 报告 ④ 原文（`migration/nq02-fail-triage-20261201 @ 2977a4dd`，原样引用）

> ### ④ `input_file` 内容段丢失 → **NEEDS-SRC**
>
> **1445 原文依据**（§3.2 第 2.5 行，原样引用）：
>
> > | 2.5 | `input_file` 内容段 | **FAIL** | `:202-216` → base64 → `MediaBlock(...,false)` 产出 document 段 | 该段被丢弃（兄弟 text 段保留） | 文件输入静默丢失 |
>
> | 位置 | 现状 |
> |---|---|
> | 全仓静态 | `grep -rn "input_file" src/ | wc -l` → **0**；五棵树（`2f29f2d/9df96d3/5fd71b0/351c5a8/44c43d6`）`git grep input_file -- src` 亦 **0** |
> | `src/protocol_convert.js:570-579` | Responses 输入段渲染只认 `p.text` 与 `p.type === 'input_image'`，其余 part 被 `continue` 跳过 |
> | `src/protocol_convert.js:209-275` | `openAIMessagesToAnthropic` 的 user 分支只认 `text` / `image_url`，无 `document` 块 |
>
> **裁决 NEEDS-SRC**（另开实施 lane：Responses reader 增加 `input_file` → canonical 媒体段，Anthropic 侧渲染 `document` 块；需同时定义非 base64 形态的口径）。子决策（写进实施 lane，不阻塞归属）：`file_id` / 远程 URL 两种拼写是否代取内容，1445 §3.6-9.2 已把「上游是否一律转 base64」列为 BLOCKED（无真实上游凭据），故**建议实施 lane 先只做 `file_data`(base64) 一种**，其余维持显式丢弃并记差异。

### 1.2 当前主头代码事实（`a807c0ae` 实测）

```text
$ grep -rn "input_file" src/ | wc -l            -> 0        （修前）
$ grep -n "input_file" src/protocol_convert.js  -> 无       （修前）
$ grep -n "ensureClaudeMessagesStartWithUser" src/protocol_convert.js -> 281（⑤ 的修复已在树内，本 lane 不重复）
```

修前实测（1495 §2 ④ 的三行复现，本 lane 用 `node -e` 重跑确认）：

```text
input  : [{type:'input_text',text:'read'},{type:'input_file',filename:'a.pdf',file_data:'data:application/pdf;base64,QQ=='}]
chat.messages      = [{"role":"user","content":"read"}]
anthropic.messages = [{"role":"user","content":[{"type":"text","text":"read"}]}]
```

→ 与 1495 记载一致：`input_file` 在第一跳（Responses → canonical chat）即被丢弃。

---

## 2. 上游对照（基准 `QuantumNous/new-api @ 185e1e5`）

本地已有该基准的只读检出（`/work/upstream-nq02-effort`，`git log -1` = `185e1e5 chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库`），本轮**无 clone、无远端取数**。

### 2.1 上游的三处对应实现（逐字引用关键行）

| 上游文件 | 行 | 内容（摘） |
|---|---|---|
| `relaykit/relayconvert/internal/oai_responses/to_oai_chat_req.go` | `:286`、`:504-548` | `case "input_file":` → `responsesFilePartToChat(ctx, part)`；注释原文：`responsesFilePartToChat maps a Responses input_file onto Chat Completions, whose file part takes only PDF data or an uploaded file_id and no file URL.` |
| 同上 | `:530-537` | PDF：`return map[string]any{"type": dto.ContentTypeFile, "file": map[string]any{"filename": filename, "file_data": "data:application/pdf;base64," + base64Data}}, ""`；`filename` 为空时 `"document.pdf"` |
| 同上 | `:539-546` | 文本 MIME：`return map[string]any{"type": dto.ContentTypeText, "text": text}, ""`（**解码成文本段**，不给 chat 送 file 段） |
| 同文件 `req_helpers.go` | `:241-267`、`:269-292` | `ContentPartToFileSource`：`input_file` 取 `file.file_data` / `file.file_url` / `file.url`，`mime_type` 先看顶层再看嵌套；`:263` `if data == "" { return nil }` ——**无内联数据即放弃**（不做二次解析） |
| `relaykit/relayconvert/internal/oai_responses/to_claude_messages_req.go` | `:202-232` | `case "input_image", "input_file", ...`: `base64Data, mimeType, err := relaymedia.ResolveBase64Data(...)`；`block, reason = sharedclaude.MediaBlock(base64Data, mimeType, partType == "input_image")`；`reason != ""` → 记 `unsupported_media_type` 诊断并 `continue`（丢该段，不污染其它段） |
| `relaykit/relayconvert/internal/shared/claude/media.go` | `:29-63` | `MediaBlock`：`application/pdf` → `{Type:"document", Source:{Type:"base64", MediaType:mediaType, Data:base64Data}}`；文本 MIME → `{Type:"document", Source:{Type:"text", MediaType:"text/plain", Data:text}}`；其余 MIME（非 4 种图片）→ `reason = "Claude Messages cannot carry content of MIME type …"` |
| `relaykit/relayconvert/internal/claude_messages/to_oai_chat_req.go` | `:210-235` | 反向：`document` 的 `source.type == "text"` → chat **text** 段；`source.type == "base64" && media_type == "application/pdf"` → chat `file` 段 `{filename:"document.pdf", file_data:"data:application/pdf;base64,"+data}`；其余 source → 诊断并丢弃 |

### 2.2 采用/不采用清单（复用优先）

| 上游做法 | 本 lane 处置 | 理由 |
|---|---|---|
| canonical 用 chat 的 `file` 段 `{filename, file_data}`（`dto.ContentTypeFile`） | **采用** | 我方架构是「Responses → canonical chat → Claude」，与上游 `to_oai_chat_req.go` 的第一跳同构，直接沿用同一 shape，不发明新中间形态 |
| `file_data` 统一归一为 `data:<mime>;base64,<b64>` | **采用** | 与上游 `responsesFilePartToChat` 的 PDF 分支逐字同形；下游渲染只需认一种拼写 |
| PDF → `document` + `source.base64` | **采用** | `media.go:34-38` |
| 文本 MIME → `document` + `source.text`（解码后的纯文本） | **采用** | `media.go:39-48`；同时与 `claude_messages/to_oai_chat_req.go:211-215` 的反向口径对称，可做往返断言 |
| 非 PDF/非文本 MIME → 丢弃该段（Claude 无对应块） | **采用** | `media.go:61-63`；我方对应实现返回 `null`，不写诊断通道（本仓库 `protocol_convert.js` 没有 convdiag 机制，见 §6） |
| `file_id` / `file_url` 走 `relaymedia.ResolveBase64Data` 代取内容 | **不采用（本 lane）** | 1495 ④ 明确「建议先只做 base64 一种」；且 1445 §3.6-9.2 的「上游是否一律转 base64」仍是 BLOCKED（无真实上游凭据）。本 lane 无 media resolver，故维持丢弃并显式记差异（§6） |
| 文本文件在 **chat 目标**侧也要降级成 text 段（`to_oai_chat_req.go:539-546`） | **部分不采用** | 我方 canonical chat 是内部中间层，同一 body 可能被渲染给 Anthropic **和** Gemini；在 canonical 层就解码成 text 会丢失文件名与「这是文件」的语义，且需要改与 ④ 无关的 chat 下发路径。故 canonical 保留 `file` 段，只在 Claude 渲染处做 `media.go` 的降级。差异记入 §6 |
| 空会话 / 空段兜底 | 不改 | ⑤ 的 `ensureClaudeMessagesStartWithUser` 已在树内，本 lane 与之无交集（语句顺序：本 lane 的块 push 都发生在该兜底语句之前） |

**未找到可复用的现成开源方案替代**：这是上游仓库内部的纯形状映射（两个 Go 文件 + `MediaBlock`），没有独立 npm 包；本仓库既有约定（`dataUrlToInline` / `inlineToDataUrl`）已足够，为新能力引入依赖不划算，故不引入。

---

## 3. 实现（唯一生产文件：`src/protocol_convert.js`）

diff 统计：`src/protocol_convert.js | 108 ++++++++++++++-`（`+104/−4`，4 处删除均为 `hasImage` → `hasMedia` 的改名行）。新增 4 个纯函数 + 3 处接线：

| 位置（修后行号） | 内容 |
|---|---|
| `:71-79` | `base64ToUtf8Text(b64)`：`atob` → `Uint8Array` → `TextDecoder`（Workers/Node 均可用；本仓库 `src/index.js:4175`、`src/billing/index.js:237` 已有同款写法），失败返回 `null` 而不抛 |
| `:82-87` | `FILE_EXTENSION_MEDIA`：`file_data` 是裸 base64 且无 MIME 时，按扩展名兜底（`pdf/txt/log/md/csv/json/xml/html`） |
| `:89-92` | `isTextMediaType(mt)`：`text/*` 与 `application/json`、`application/xml` |
| `:102-124` | `responsesFilePartToChat(part)`：读 `file_data`（顶层或 `file.{...}` 嵌套，与上游 `responsesFilePartToChat` 的 `fields = nested` 一致），data URL 优先、其次 `mime_type`、再次扩展名；归一为 `{type:'file', file:{filename, file_data:'data:<mime>;base64,<b64>'}}`；无数据 / 无 MIME → 返回 `null` |
| `:127-148` | `chatFilePartToAnthropicBlock(part)`：`application/pdf` → `{type:'document', source:{type:'base64', media_type:'application/pdf', data}}`；文本 MIME → `{type:'document', source:{type:'text', media_type:'text/plain', data:<解码后文本>}}`；其余 → `null` |
| `:151-162` | `anthropicDocumentBlockToChat(block)`：`source.type === 'text'` → chat text 段；`source.type === 'base64'` 且 `application/pdf` → chat `file` 段；其余 → `null` |
| `:352-354` | `openAIMessagesToAnthropic` user 分支：`part.type === 'file'` → push 上一步的 `document` 块（**这就是 1495 ④ 的「Anthropic document 段」**） |
| `:569-571` | `anthropicBlocksToChatContent`：`b.type === 'document'` → 上一步反解（148 行处新增；保持与上游 `to_oai_chat_req.go:210` 对称） |
| `:596-598`、`:805-807` | 原 `hasImage` 判定扩为 `hasMedia`（含 `file`），否则带文件的 user 轮会被折叠成纯文本串、文件再次丢失 |

设计取舍：

1. **不改 canonical chat 的既有 part 种类语义**：新增 `file` 段与上游 `dto.ContentTypeFile` 同名同形，既有 `text` / `image_url` 路径逐字节不变。
2. **无 MIME + 无扩展名 → 显式丢弃**：不猜 `application/octet-stream` 后硬塞成 document（Claude 会 400）。
3. **不做 `file_id`/`file_url` 代取**：本 lane 无 resolver，也不引入网络取数（租约纪律 + 1495 建议）。
4. **零副作用**：所有函数纯计算，`toChatRequest` 仍返回新对象（用例 16 断言入参 body 未被改写）。

---

## 4. 新测试套件 `tests/test_responses_input_file.mjs`（未入链，18 例全绿）

```text
$ cd /tmp/nq02if-impl && node tests/test_responses_input_file.mjs
# tests 18
# pass 18
# fail 0
# duration_ms 167.844481
```

覆盖矩阵：

| # | 用例 | 断言点 |
|---|---|---|
| 1 | base64 PDF → canonical chat | `[{text:'read'},{type:'file',file:{filename:'a.pdf',file_data:<原 data URL>}}]`（1495 实测输入） |
| 2 | → Claude | `{type:'document', source:{type:'base64', media_type:'application/pdf', data:'JVBERi0xLjQK'}}` |
| 3 | 反证式：文件不再被静默丢弃 | 块数 = 1、`type==='document'`、**无** text 兜底 |
| 4 | base64 `text/plain` | `{type:'document', source:{type:'text', media_type:'text/plain', data:'hello 世界'}}`（UTF-8 往返） |
| 5 | base64 `application/json` | 归入文本 document，不产生二进制 document |
| 6 | 裸 base64 + `mime_type` | 归一成 `data:application/pdf;base64,...` |
| 7 | 裸 base64 + 仅 `.pdf` 文件名 | 扩展名兜底出 `application/pdf` |
| 8 | data URL 与矛盾 `mime_type` 并存 | data URL 胜出（与上游 `responsesPartDataAndMime` 的取值顺序一致） |
| 9 | 嵌套 `{file:{...}}` 拼写 | 同 1 |
| 10 | `file_id` / `file_url` | 仍丢弃，兄弟 text 段保留（**声明的边界**） |
| 11 | 空 `input_file` | 不伪造 segment |
| 12 | Claude `document`(base64 pdf) → chat | `file` 段，`filename` 兜底 `document.pdf` |
| 13 | Claude `document`(text source) → chat | 纯文本段 |
| 14 | Claude `document`(不支持 source) | 丢弃该块，兄弟 text 保留 |
| 15 | Responses → Claude → chat 往返 | `data` 与 `filename` 语义稳定（`a.pdf` → `document.pdf`，上游同款兜底） |
| 16 | 不改进参 | `JSON.stringify` 前后相同 |
| 17 | `input_image` 邻居 | 行为逐字节不变 |
| 18 | 纯文本 user 轮 | 仍折叠为字符串 |

---

## 5. 门禁（1492 §5.3 增量 0 口径）

### 5.1 `test:unit` —— 逐条独立执行，失败集合 diff = 0

`test:unit` 是单行 `&&` 链，任一失败即中断，**不能**用来取失败集合。故两侧都用同一脚本把链拆成 138 条命令逐条跑（`timeout 300`），记录每条 `RC`：

```bash
$ bash /tmp/run_unit_each.sh /tmp/nq02if-base /tmp/base_unit.txt   # a807c0ae 干净树
$ bash /tmp/run_unit_each.sh /tmp/nq02if-impl /tmp/impl_unit.txt   # 本分支树
```

失败集合（两侧逐字相同）：

```text
RC 1 | node tests/test_gap023_pat_wiring.mjs
RC 1 | node tests/test_gap034_token.mjs
RC 1 | node tests/test_gap013a_wiring.mjs
RC 2 | node tests/test_subscription_payment.mjs
RC 1 | node tests/test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE
RC 1 | node tests/test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE
RC 1 | node tests/test_gap030_user_fields.mjs
RC 1 | node tests/test_gap038_option.mjs
```

```text
$ diff <(grep '^RC [^0]' /tmp/base_unit.txt | sed 's#^RC [0-9]* | ##') \
       <(grep '^RC [^0]' /tmp/impl_unit.txt | sed 's#^RC [0-9]* | ##') && echo IDENTICAL-FAILURE-SET
IDENTICAL-FAILURE-SET
$ grep -c '^RC [^0]' /tmp/base_unit.txt /tmp/impl_unit.txt
/tmp/base_unit.txt:8
/tmp/impl_unit.txt:8
$ tail -n1 /tmp/base_unit.txt /tmp/impl_unit.txt
DONE 138   （两侧都跑满 138 条，未因链断而漏跑）
```

- 增量 0：**失败集合 8 = 8，名单 diff 为空**；`0 → 0` 的新增失败。
- 这 8 条与 ④ 无关（3 条 e2e 缺 `$GAP_E2E_BASE`、其余为两侧同源既有失败），**本报告不宣称「全绿」**；两侧绝对值以实测为准（8/138 条命令非 0，命令内断言计数见各条 `/tmp/each_*.log`，未汇总为单一数字，不编造）。
- 直接受影响的既有套件逐一 `RC 0`：`test_protocol_convert.mjs`、`test_gemini.mjs`、`test_sse.mjs`、`test_completions.mjs`、`test_responses_compaction.mjs`、`test_responses_claude_first_user.mjs`（⑤ 的套件）。

### 5.2 完整回测（`tests/backtest.py --mode local`）—— 两侧隔离实例，失败名单 diff = 0

隔离实例（**未**使用并发会话占用的 8787；两侧各自独立 `--persist-to`、独立端口 8791/8792、独立 inspector 8793/8794；全部 `--var` 字面量，未写 `.dev.vars`）：

```bash
# 两侧相同步骤，仅 worktree / persist / 端口不同
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to <state> --file schema.sql -y
python3 -c "import sys;sys.path.insert(0,'scripts');import seed;open('/tmp/bs_seed_<port>.sql','w').write(seed.build_sql('AdminPass123!'))"
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to <state> --file /tmp/bs_seed_<port>.sql -y
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port <8791|8792> --inspector-port <8793|8794> --persist-to <state> \
  --var GITHUB_OAUTH_MOCK:1 --var OAUTH_MOCK:1 --var EMAIL_VERIFY_ENABLED:true --var EMAIL_MOCK:1 \
  --var JWT_SECRET:dev-only-insecure-secret-change-me --var COOKIE_SECURE:false \
  --var SSRF_PROTECTION_ENABLED:false --var SSRF_ALLOW_PRIVATE_IP:true
python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<8791|8792>
```

尾行原文（两侧逐字相同，仅路径不同）：

```text
==> 1004/1004 passed. reports: /tmp/nq02if-base/reports/backtest-local.json     （基线 a807c0ae）
==> 1004/1004 passed. reports: /tmp/nq02if-impl/reports/backtest-local.json     （本分支）
```

JSON 计数（两侧完全同值）：

```text
base: total 1004 | passed 1004 | failed 0 | skipped 0
impl: total 1004 | passed 1004 | failed 0 | skipped 0
$ grep -c FAIL /tmp/bt_base.log /tmp/bt_impl.log   -> 0 / 0   （失败名单两侧均为空集，diff = 0）
$ grep -c SKIP /tmp/bt_base.log /tmp/bt_impl.log   -> 0 / 0
$ grep -c PASS /tmp/bt_base.log /tmp/bt_impl.log   -> 1004 / 1004
```

- **失败名单 diff = 0**（两侧都为空）；两侧绝对值 1004/1004 一致。
- 已知口径：「`redeem welcome code` 种子码」这类同源 FAIL 在本轮两侧**均未出现**（两侧 full backtest 都是 0 failed）——不据此宣称主干从此全绿，只声明**本分支相对基线零差异**。
- 回测生成物 `reports/backtest-local.{json,md}` 已被改写，**未纳入提交**（`git checkout --` 还原到 HEAD）；`tmp/`（`test_gap056` 备份演练产物）同样未提交。
- 回测结束后已停止两侧隔离实例：`curl http://127.0.0.1:8791/api/status` → `000`、`http://127.0.0.1:8792/api/status` → `000`（端口已释放），未触碰 8787 或其它会话实例。

---

## 6. 边界与不包含项（显式记录，不假装已闭环）

| 项 | 现状 | 依据 |
|---|---|---|
| `file_id` 形态 `input_file` | **仍丢弃**（无 media resolver / 无法取内容） | 1495 ④ 建议「先只做 base64 一种」；1445 §3.6-9.2 仍 BLOCKED |
| `file_url` 形态（远程 URL） | **仍丢弃** | 同上；且租约上不得发起外部取数 |
| 音频/视频 `input_file`（Claude 无对应块） | **丢弃**（与上游 `media.go:61-63` 同结论） | 上游同样 `reason = "Claude Messages cannot carry content of MIME type …"` |
| canonical chat `file` 段渲染给 **Gemini** 目标 | **仍未接线**（本 lane 前该 part 根本不存在，故无回归；新增能力在 Gemini 侧仍不可达） | 与 ④ 的判定口径无关（④ 是 Responses → Claude document），改 Gemini 会扩大改动面 |
| 文本文件在 **chat 直发**（`RESPONSES → chat` wire=pure chat）时是否应降级为 text 段 | **未降级**（canonical 保留 `file` 段） | 上游 `to_oai_chat_req.go:539-546` 是降级到真 chat 上游；我方 canonical 是中间层，同一 body 还供 Anthropic/Gemini 渲染，故在渲染层按目标协议降级（§2.2 末两行） |
| 诊断通道（上游 `convdiag.Add(... unsupported_media_type ...)`） | **无对应机制**，丢弃是静默的 | 本仓库 `protocol_convert.js` 无 convdiag；引入需改与 ④ 无关的公共设施 |
| 真实 Claude 端点是否接受该 `document` 块 | **待核实（BLOCKED）** | 无 `UPSTREAM_API_KEY` / `ANTHROPIC_API_KEY` 环境（1445 §3.6-9.1 同口径），本 lane 未发起任何真实 provider 调用 |
| 计费 / usage 影响 | **无** | 只改请求侧形状映射，未触及 `usageToChat`/`usageFromChat`/`billing_expr.js` |

另：上游对 `input_file` 的处理分布在 `oai_responses` 与 `claude_messages` 两个方向的 4 个文件里；本 lane 只搬了「形状语义」，**未**搬 `relaymedia`（真实取数/解码/大小限制）与 `convdiag`，故「功能等价」仅限 base64 内联形态。

---

## 7. 交付自证

### 7.1 分支与基线（`ls-remote` 实测）

```text
$ git ls-remote origin migration/colab-20261126 refs/heads/migration/nq02-input-file-20261201
a807c0ae22e474f18d6dbde7580e7e621dd8d42f	refs/heads/migration/colab-20261126
（目标分支：开工时无输出 → 不存在，从头做）
```

```text
$ git ls-remote origin refs/heads/migration/nq02-input-file-20261201
4b27fa0c6c5f8c900c92e948e4c366a7ccafa136	refs/heads/migration/nq02-input-file-20261201
$ git log --oneline a807c0ae..HEAD
<见 §7.4>
```

### 7.2 文件面（`git diff --stat a807c0ae HEAD`）

```text
$ git diff --stat a807c0ae HEAD
 src/protocol_convert.js             | 108 ++++++++++++++-
 tests/test_responses_input_file.mjs | 256 ++++++++++++++++++++++++++++++++++++
 2 files changed, 360 insertions(+), 4 deletions(-)
```

`package.json` 不在其中（`git diff a807c0ae HEAD -- package.json | wc -l` → `0`）。

### 7.3 环境纪律

- 未写任何密钥/token 到文件、prompt 或报告；`--var JWT_SECRET` 用仓库内既有 dev 默认值字面量。
- 未在租约上 `git clone` 全量、未用 `--filter=blob:none`（本轮在控制面既有检出 `/work/newapi` 上 `git worktree add`，无 clone）；未调用 `sync-interface`。
- 每批命令前 `df -h`：根盘可用 53G（>5G），未触停线。
- 上游基准直接读本地只读检出 `/work/upstream-nq02-effort @ 185e1e5`，无远端取数。

### 7.4 提交

```text
$ git log --oneline a807c0ae..HEAD
4b27fa0 fix(nq02-4): carry Responses input_file (base64 form) through to Claude document blocks
```

- `4b27fa0` = 实现 + 新测试（`src/protocol_convert.js`、`tests/test_responses_input_file.mjs`）。
- 本报告为同分支的后续提交（分支 head 即「报告提交」，其父为 `4b27fa0`）；报告末行 marker 恰 1 次。

---

## 8. 结论

- 1495 ④（`input_file` 内容段丢失）在 **base64 形态**上已闭环：Responses `input_file.file_data` → canonical chat `file` 段 → Claude `document` 块；兄弟 text 段保留，往返可逆。
- 新套件 18/18 绿；`test:unit` 失败集合两侧 diff 为空（8 = 8，名单一致，138 条命令两侧跑满）；完整回测见 §5.2。
- 新测试**未入链**（`package.json:11` 未改，按任务纪律），入链由后续链 lane 另派。
- 未合主头、未合 `main`、未部署。

NEWAPI-NQ02-INPUT-FILE-DONE
