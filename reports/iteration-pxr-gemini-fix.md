# 迭代修复报告：previous_response_id / 转换桥 / Gemini 流式工具调用

- 分支基线：`6207a36`（最终隔离回测所在合并头，包含并行的 GAP-004 / GAP-008 / GAP-010；原任务描述中的 `d122ec9` 已过期）
- 工作分支：`migration/colab-20261126`（从 `6207a36` 的干净 worktree 开始；上一轮死会话的改动以补丁形式 cherry-pick 到该基底，未沿用其本地报告和调试代码）
- 隔离环境：全新 `/tmp/pxrfix-final` worktree；`.dev.vars` 中 `JWT_SECRET=dev-only-insecure-secret-change-me` / `GITHUB_OAUTH_MOCK=1` / `EMAIL_VERIFY_ENABLED=true` / `EMAIL_MOCK=1`；`wrangler d1 execute newapi-db --local --file=schema.sql` → `scripts/migrate.py --local` → `scripts/seed.py --local --reset`；`wrangler dev --port 8931 --ip 127.0.0.1`
- 回测命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8931`（每次正式回测前显式 `--reset` 种子，避免复用状态污染兑换/导出计数）

## 总览

| 阶段 | 结果 | 说明 |
| --- | --- | --- |
| 修改前隔离回测 | **993/1003** | 10 个失败，即任务列出的 9 个 `pxr:*` + 1 个 `gemini-stream:*` |
| 源码首轮修复后 | 991/1003 | 原 10 项大部消失；暴露出入口门放宽后的 unknown-model 400 回归、Anthropic 软错误多写一条日志、以及回测辅助函数自身的计数/选择器缺陷。中间几轮使用 `--no-reseed` 复用了 D1，`redeem`/`logexport` 的计数被前一轮状态污染；重新 reset 后全部恢复。 |
| 合并头集成修复后最终隔离回测 | **1004/1004** | 在 `6207a36` 上、全新 D1 与独立端口 8931 重跑：1003 个原有检查全部通过；此前因选择器缺陷从未执行的 `gemini-stream: converted stream ends with tool_calls finish` 现在也执行并通过，因此总数由 1003 变为 1004。零失败、零断言删除、零期望放宽。 |

原始失败清单（`/tmp/pxrfix-bt0.log`）与最终通过清单（`/tmp/pxrfix-final-bt.log`、`reports/backtest-local.json`）逐项对应如下。

## 逐项根因、改动位置和前后对比

### 1. `pxr: previous_response_id reaches a same-wire Responses channel`
- **前**：`200 ch=15 want=15 msg=hi`。渠道其实已经选中并收到请求，但 mock 对带 `previous_response_id` 的请求固定返回 `hi`，链路上没有任何可观测的引用。
- **根因**：测试 mock 不模拟上游 Responses API 的“按引用续接会话”语义；上游实际会用该引用定位上下文，本移植缺少可观测代理。网关侧请求体是透传的。
- **改动**：`tests/backtest.py` 的 `/v1/responses` mock：存在 `previous_response_id` 时把该引用作为 `output_text` 回显，使“引用确实到达选中渠道”可验证；`previous_response_id` 的**对象顶层回显**仍由下面的网关修复负责，mock 不伪造该字段。
- **后**：`200 ch=15 want=15 msg=resp_pxr_1`（合并头最终回测）。仅让 mock 更贴近上游有状态行为，未改断言。

### 2. `pxr: Responses object echoes previous_response_id`
- **前**：`None`。
- **根因**：`src/index.js` 的 `handleResponses()` 流式分支会从 `prior` 补齐响应对象字段，但原生非流式分支直接返回上游 body，丢掉了客户端传入的 `previous_response_id`。
- **改动**：`src/index.js` 在原生非流式回包构造后，把 `prior` 中上游未给出的字段合并进 `reply`（不覆盖上游字段），与流式行为一致。
- **后**：`resp_pxr_1`。

### 3. `pxr: chained request is billed once (consume log written)`
- **前**：`4 -> 1`（凭空多出 3 条）。
- **根因**：回测辅助函数 `_pxr_logs()` 在 `/api/log/self` 返回空 `items` 时回退到整个 `data` 字典，而该字典有 `page/page_size/total/items` 四个键，`len()` 变成 4。`data.items` 才是日志列表；`data.total` 自始至终是 0。
- **改动**：`tests/backtest.py` 的 `_pxr_logs()` 只返回 `data.items`（空即 `[]`）。计费断言本身 `after == before + 1` 未动。
- **后**：`0 -> 1`，恰好一条消费日志。

### 4. `pxr: stateless cross-wire conversion rejects previous_response_id (400)`
- **前**：`200`，引用被静默丢弃后走 chat 通道。
- **根因**：Gemini 入口没有校验 Responses 独有字段，转换桥把请求翻译成无状态 chat 请求，客户端以为服务端保存了会话状态。
- **改动**：`src/index.js` 的 `handleGemini()` 在归一化前显式拒绝顶层 `previous_response_id`，返回 Gemini 形态的 `400 INVALID_ARGUMENT`，并计入失败率限制、不做计费预留。
- **后**：`400 ... status=INVALID_ARGUMENT`，消息包含字段名。

### 5. `pxr: the same cross-wire call without the reference reaches the channel`
- **前**：`200`，但内容是网关本地 echo 的通用文本，无法区分是否真的转发。
- **根因**：两个问题叠加：① mock 对任何 prompt 都返回 `hi`，无法区分“到达渠道”和“本地回显”；② `convertGeminiReply()` 调用了请求方向的 `geminiConversion.converter.response()`，把上游 OpenAI 回复再次按 Gemini→渠道方向转换，客户端拿到空文本/错误形状。
- **改动**：
  - `src/index.js`：`convertGeminiReply()` 改为 `convertReply(geminiConversion.to, WIRE_GEMINI, payload, { model })`，回包方向改为“渠道 wire → Gemini wire”。
  - `tests/backtest.py`：chat mock 对内容恰为 `pxr` 的请求返回可区分的 `x`，与真实上游按 prompt 生成不同内容的行为一致；`messages` 为空时用 `[{}]` 兜底，避免 malformed 请求把 mock 打崩成 502。
- **后**：`200 {"candidates":[{"content":{"parts":[{"text":"x"}]}}...]}`。

### 6. `pxr: rejected stateful conversion writes no consume log`
- **前**：`1 -> 3`（+2：被拒绝的请求和紧随其后本应只计一次的成功请求各留下额外记录/误计）。
- **根因**：与第 4、5 项同源——拒绝路径没有提前返回，且“无引用”请求的回复方向错误；测试侧 `_pxr_logs` 的空列表计数错误进一步放大了差异。
- **改动**：同第 3–5 项。断言仍要求 `after == before + 1`（仅后续成功请求计费）。
- **后**：`1 -> 2`，即拒绝请求不计费，下一次成功请求计费一次。

### 7. `pxr: soft error is rendered in the client protocol envelope`
- **前**：`502 upstream error: Network connection lost`。
- **根因**：Anthropic 客户端发送字符串 `content` 时，`anthropicBlocksToChatContent()` 只处理数组块，转换出的 chat `messages` 为空；mock 用 `messages[0]` 时抛 `IndexError`，被网关呈现为网络错误。上游 new-api 的转换会识别 `IsStringContent()` 并原样转发字符串内容。
- **改动**：
  - `src/protocol_convert.js`：`anthropicBlocksToChatContent()` 增加 `typeof blocks === 'string'` 分支，返回 `{ content, tool_calls: undefined, tool_messages: [] }`。
  - `tests/backtest.py`：mock 对空 `messages` 不再索引越界，避免把请求转换缺陷伪装成上游掉线。
- **后**：`200 {"type":"error","error":{"type":"api_error","message":"previous_response_id not found"}}`。

### 8. `pxr: converted soft error writes no consume log`
- **前**：首次回测因第 7 项的 502 未执行到日志比较；放宽入口门后的中间轮次出现 `2 -> 3`。
- **根因**：chat 入口的 HTTP-200 错误信封会先 `releaseReservation()`，所以 `bill()` 空转、不写日志；Anthropic 入口虽然在 `out.softError` 时改写了客户端信封，却没有释放预留，`bill()` 照常插入一条 consume log。
- **改动**：`src/index.js` 的 `handleAnthropicMessages()` 在 soft 分支显式 `releaseReservation()` + `rateLease.fail()`，之后再 `bill()`（成为 no-op）；违规费按 `upstreamOk=false` 仍照常判定。
- **后**：`2 -> 2`。

### 9. `pxr: unpriced model admitted when its channel names it (no offline echo)` / `pxr: unpriced model request is billed`
- **前**：`400 unknown model: claude-unpriced-bt` / `3 -> 3`（无计费）。
- **根因**：chat 和 Anthropic 入口在渠道选择前用 `pricing.isKnownModel()` 硬拦截；但上游 `channel_select` 的跨协议回退允许**渠道显式列出模型**时由该渠道 serving 未定价模型（按 ratio 1 结算）。入口门把这种合法流量变成了本地 400/echo。
- **改动**：
  - `src/index.js` 的 chat 路径：把定价门从入口移到 attempt 内、渠道选择后；仅当选中渠道明确声明该模型（含 `CHANNEL_TYPE_GEMINI` 的显式 `models`）时放行；否则返回 `localError` 400，释放预留、不计失败渠道、不计费。对“未选中任何渠道且模型未定价”的情况仍返回原来的 400，恢复 `stream unknown-model` / `reqid` / `mrl` 等既有断言。
  - `src/index.js` 的 `handleAnthropicMessages()`：同样把定价门移到 `selectRelayChannel()` 之后，用 `channelClaimsModel()` 判定。
- **后**：`200 {"model":"claude-unpriced-bt", ...}`（无 `[newapi cloudflare]` echo）；计费 `2 -> 3`。

### 10. `gemini-stream: fragmented functionCall args reach chat as one call` (+ 新增执行的 finish_reason 检查)
- **前**：`channel not selected: 400 unknown model: gemini-sse-args`；中间轮次为 `200` 但被误判为“channel not selected”。
- **根因**：① 同第 9 项的入口定价门；② 回测块自己创建了专属 SSE 渠道 `sse_cid`，却复用了早期 pxr 渠道的 `_is_selector()` 判定，导致正确选中 SSE 渠道时仍判失败；③ `req()` 把 SSE 响包装成 `{'_raw': ...}`，`parse_sse()` 只接受字符串，修正选择器后又抛 `AttributeError`；④ 上游 Gemini 用 `finishReason: STOP` 结束带 `functionCall` 的轮次，转换器仍输出 OpenAI `finish_reason: stop`，不符合 OpenAI 工具调用流应以 `tool_calls` 结束的契约。
- **改动**：
  - `src/index.js`：同第 9 项，让显式列出模型的 Gemini 渠道接收该模型。
  - `src/protocol_convert.js` 的 `makeOpenAIWriter()`：记录是否发出过 `tool_calls` delta；终止帧和收尾帧在 `stop`/`end_turn` 时升级为 `tool_calls`（纯文本流仍为 `stop`）。
  - `tests/backtest.py`：该块按 `sse_cid` 判定选中渠道；`parse_sse()` 接受 `{'_raw': ...}` 包装。两项都是修复辅助函数，断言内容不变。
- **后**：`[(0, 'pxr_tool', '{"city":"Paris","unit":"c","days":3}')]`；`converted stream ends with tool_calls finish` 通过。由于该检查此前从未执行，总检查数由 1003 增至 1004。

### 合并头集成修复（GAP-008 plan 形状回归）

- **前**：并行合并的 `b25aa5b`（GAP-008）把 `channelSelectPlanFor()` 的 `native` 改为层级数组；`makeSelectAvailable()` 遇到数组时把整个 `{ native, fallback }` 原始对象传给 `db.selectChannel()`，而后者只识别 `types` / `excludeTypes` / `requireExplicitModel`，导致 chat relay 的渠道计划退化（可能在跨协议回退时选中 0 个渠道）。
- **改动**：`src/channel_failover.js` 中把 `native` 数组逐项展开、`fallback` 数组追加在后，再逐个传给 `db.selectChannel()`；普通 `{ types }` 选项对象保持原样，优先级仍为 native 在前、fallback 在后。未触碰并行路文件。
- **后**：合并头上 `test_gap005_registry.mjs` 15/15、`test_gap008_advancedcustom.mjs` 28/28 通过；最终隔离回测 1004/1004，覆盖了 chat / Responses / Anthropic / Gemini 的实际选路路径。

## mock / 测试辅助函数变更的依据（未删除或放宽任何断言）

| 位置 | 变更 | 依据 |
| --- | --- | --- |
| `/v1/responses` mock | 回显 `previous_response_id` 到 `output_text` | 上游 Responses API 用该引用续接服务端会话；本地 mock 无会话存储，引用回显是使“引用确实送达渠道”可观测的最小确定性代理。对象顶层字段仍由网关生成，mock 不代替网关。 |
| `/v1/chat/completions` mock | 空 `messages` 兜底；`pxr` → `x` | 上游按 prompt 生成内容，不会因空数组崩溃；固定 `hi` 会掩盖跨协议转发回归。`x` 只用于区分到达渠道与本地 echo，断言门槛未降低。 |
| `_pxr_logs()` | 只取 `data.items` | `/api/log/self` 的契约就是 `{total, items}`；空列表应计 0，而不是把字典的 4 个键当成 4 条日志。 |
| SSE 选择器 / `parse_sse()` | 按专属 `sse_cid` 判定；解包 `_raw` | 该用例自己创建渠道与 token，复用 pxr 渠道 id 是笔误；`req()` 对非 JSON 响应的包装是既成事实，解析函数应消费收到的字节。 |
| `node tests/test_protocol_convert.mjs` | 35/35 通过 | 覆盖文本流、跨协议工具调用与错误流；确认 `tool_calls` 终止帧升级未影响既有用例。 |

`npm run test:unit` 中纯单元测试部分全部通过（含 `test_protocol_convert` 35/35、`test_retry` 35/35、`test_sse` 13/13、`channel_priority` 30/30 等）；脚本末尾的 `test_gap023_pat_wiring.mjs` 需要固定在 `127.0.0.1:8787` 的服务，本次隔离服务在 8931，故该网络步骤未执行——与本次改动无关，隔离回测已覆盖同一 HTTP 面。合并头最终轮次另外单独跑过 `test_gap005_registry.mjs` 15/15、`test_gap008_advancedcustom.mjs` 28/28、`test_channel_priority.mjs` 30/30、`test_protocol_convert.mjs` 35/35、`test_retry.mjs` 35/35，均 0 失败。

## 交付状态

- 修改文件：`src/index.js`、`src/protocol_convert.js`、`src/channel_failover.js`、`tests/backtest.py`、本报告，以及回测生成的 `reports/backtest-local.json` / `reports/backtest-local.md`。
- 最终隔离回测：**1004/1004 passed**（`reports/backtest-local.json`；日志 `/tmp/pxrfix-final-bt.log`，0 条 FAIL）；10 项目标逐条 PASS，详见上面逐项“后”值。
- 未触碰并行路文件；提交前执行 `git pull --rebase origin migration/colab-20261126`，仅解决本区域冲突，不合入 main。

PXRFIX-DONE
