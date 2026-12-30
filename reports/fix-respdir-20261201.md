# newapi · 修复报告 · D1 跨协议「非流式响应」方向颠倒 · 2026-12-01

- lane：**NQ02-RESPDIR-FIX**（缺陷修复类，本轮唯一一刀）
- 基线：`origin/migration/colab-20261126 @ 30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a`
- 交付分支：`migration/nq02-respdir-fix-20261201`（自 `30a51e3` 切，只推分支，未合主头）
- 检查点分支：`migration/respdir-fix-ckpt-20261201 @ 086868f`
- 租约 / 后端：colab-b（pi-remote，Colab 远端）——实际执行后端见终报
- 缺陷来源：`migration/api-verify-nq02-6-20261201 @ b98b06e`，`reports/api-verify-nq02-6-20261201.md §6 D1`（1600 独立验证发现；先于 NQ02-⑥ 存在）

---

## 0. 一句话结论

`converterFor(from, to).response()` 把注册键（`from` = 客户端 wire、`to` = 通道 wire）原样喂给 `convertReply(from, to, …)`，而 `convertReply` 的第一个参数是**响应体当前所在的 wire**，于是非流式跨协议响应方向颠倒：OpenAI 客户端收到 Anthropic 形 body、Anthropic 客户端收到 `chat.completion`，两者文本均被清空。修复为 **一行方向反转 `convertReply(to, from, reply, opts)`**，并补注册表路径双向单测；未引新依赖、未动 `package.json`、未碰 `disable_parallel_tool_use`。五道闸门改前/改后同环境：新单测 **0/2 → 2/2**、整链日志 **diff 0 行**、全量回测 FAIL 名单 **diff 0 行**、相邻回归 **35/12/43/57 不变**、`package.json` blob **同 sha**。

---

## 1. 只读复现（改代码之前）

基线树 `/home/collin/newapi-respdir`（`30a51e3`，detached、干净 worktree）上，用 D1 报告 §6 的 4 行纯函数复现，**改代码前**原样输出：

```console
$ node /tmp/repro-d1.mjs
A {"id":"msg_1","type":"message","role":"assistant",...,"content":[{"type":"text","text":""}],...}
B {"id":"msg_1","object":"chat.completion",...,"choices":[{"message":{"content":"hello"}}],...}
C {"id":"chatcmpl-1","object":"chat.completion",...,"choices":[{"message":{"content":""}}],...}
D {"id":"msg_...","type":"message",...,"content":[{"type":"text","text":"hello"}],...}
```

- A = `conversionFor(OPENAI, 14).converter.response(anthropicReply)`：客户端应得 `chat.completion`，实得 **Anthropic 形 body + 文本清空**。
- C = `conversionFor(ANTHROPIC, 1).converter.response(openaiReply)`：客户端应得 Anthropic `message`，实得 **`chat.completion` + 文本清空**。
- B / D = `convertReply` 正确方向直调：文本保留、形状正确 → 证明缺陷在**注册表包装层**，不在转换函数本身。

与 1600 报告 §6 的 A/C 输出逐项一致；`30a51e3` 与 `b98b06e`/`d6e37ec` 上同一现象（`git log -S` 最早 `b5664cb`，非 NQ02-⑥ 引入）。

根因（`src/protocol_convert.js`）：

```js
function converterFor(from, to) {            // from = 客户端 wire, to = 通道 wire
  request(body, opts) { return fromChatRequest(to, toChatRequest(from, body, opts), opts); },
  response(reply, opts) { return convertReply(from, to, reply, opts); },  // ← 方向反了
  stream(r, opts) { return convertStream(r, { ...opts, from, to }); },    // 流式方向本来就对
}
```

`convertReply(from, to, reply)` 的语义是 `from` = 响应体所在 wire、`to` = 客户端 wire（`tests/test_protocol_convert.mjs:217/225` 一直这样直调，所以既有测试全绿、覆盖不到注册表包装）。

---

## 2. 上游对照（QuantumNous/new-api @ 185e1e5）

仓库内无该 commit 源码快照；按单文件 raw 只读取数（未 clone/fetch 全量），核对了三个直接对应点：

| 上游位置（`185e1e5`） | 事实 | 与本地缺陷的关系 |
|---|---|---|
| `relaykit/relayconvert/response_registry.go` | `ResponseConverterSpec{From, To}`；转换器 ID 形如 `claude_messages_to_oai_chat_resp`、`oai_chat_to_claude_messages_resp`；`ConvertResponse(c, info, target, response)` 先 `inferResponseRelayFormat(response)` 推出**源**，再按 **target（客户端格式）** 路由 | 上游语义 = **源是响应体所在 wire、目标是客户端 wire**，与本地 `convertReply(from=源, to=目标)` 一致；本地注册表包装却把 `from` 当源 → 反了 |
| `relay/channel/claude/relay-claude.go:389` | 上游回复是 Claude 时，客户端要 OpenAI：`openaiResponse := ResponseClaude2OpenAI(&claudeResponse)`（`:42` 定义为 `func ResponseClaude2OpenAI(claudeResponse *dto.ClaudeResponse) *dto.OpenAITextResponse`） | 明确「**通道 wire → 客户端 wire**」 |
| `relay/channel/openai/relay-openai.go:349` | 上游回复是 OpenAI 时，客户端要 Claude：`service.ConvertResponse(c, info, types.RelayFormatClaude, &simpleResponse)` | `target = RelayFormatClaude`（客户端），源由响应体推断 |

**差距**：本地唯一的偏差就是 `response()` 把 `(from, to)` 传反；转换函数与流式路径的方向都与上游一致。修复即把参数顺序改为 `(to, from)`，与上游 `infer source from response / route to client format` 等价。

---

## 3. 可复用开源方案调研（采用 / 不采用理由）

| 候选 | 事实（实测/注册表） | 结论 |
|---|---|---|
| `llm-bridge@2.0.1` | "The Universal Translation Layer for LLM APIs"；`dependencies = {}` | **不采用**：它是可独立运行的代理/服务（有自己的 HTTP 层与路由），本地需要的是纯函数转换；引入它会替换现有 `protocol_convert.js` 的流式/计费/错误语义，远超「一行方向修正」范围 |
| `@musistudio/llms@1.0.53` | "A universal LLM API transformation server"；依赖 `fastify`、`openai`、`@anthropic-ai/sdk`、`@google/genai`、`undici` 等 12 个包 | **不采用**：Fastify + 官方 SDK 栈不适合 Cloudflare Worker 打包；且必然改 `package.json`（闸门 ⑤ 要求 blob 不变） |
| `ai@7.0.186`（Vercel AI SDK） | 统一多供应商接口 | **不采用**：面向应用侧调用，不是 wire-to-wire 响应转换器；会引入大依赖并改变既有 relay 契约 |

**采用**：不引任何新依赖。缺陷是参数顺序错误，正确语义已由本地 `convertReply` 与上游 `response_registry.go` 双重确认；新增测试只依赖 `node:assert`。

---

## 4. 修复与单测

**代码**（`src/protocol_convert.js:2285` 起，+7/−1，含注释）：

```js
    response(reply, opts = {}) {
      // Registry keys are (from = client wire, to = channel wire), but a
      // non-streaming reply arrives in the *channel* wire and must be
      // converted to the client wire. convertReply's first argument is the
      // wire the body is currently in, so pass (to, from) — the reverse of
      // request(). Passing (from, to) handed clients the upstream wire
      // envelope with the text cleared (D1).
      return convertReply(to, from, reply, opts);
    },
```

**新单测** `tests/test_respdir_registry.mjs`（不入 `test:unit` 链，保持闸门 ⑤/② 口径），覆盖注册表路径非流式双向：

1. `conversionFor(OPENAI, 14).converter.response(anthropicReply)` → 断言 `object === 'chat.completion'`、`type === undefined`、`choices[0].message.content === 'hello'`、finish/usage 正确；
2. `conversionFor(ANTHROPIC, 1).converter.response(openaiReply)` → 断言 `type === 'message'`、`choices === undefined`、`content[0].text === 'hello'`、`stop_reason`/usage 正确。

改前（基线 `30a51e3`）实测 **`== RESULT: 0 passed, 2 failed ==`**（两条均因形状/文本断言失败）；改后 **`2 passed, 0 failed`**。

---

## 5. 五道闸门（改前 = `30a51e3`，改后 = 修复提交，同机同配方）

| # | 闸门 | 判定口径 | 改前 | 改后 | 结果 |
|---|---|---|---|---|---|
| ① | 新单测 | `node tests/test_respdir_registry.mjs` | 0/2 | 2/2 | ✅ 由红转绿 |
| ② | `npm run test:unit` | 整链日志（路径归一化）逐行 diff + 中止点 | 1287 行 / ok 961 / not ok 0 / rc=1 | 1287 行 / ok 961 / not ok 0 / rc=1 | ✅ **diff 0 行，同点同错误中止** |
| ③ | 全量回测 | `tests/backtest.py --mode local --base :8799/:8798 --no-reseed`，FAIL 名单 diff | 880/1004（121 FAIL / 3 skip） | 880/1004（121 FAIL / 3 skip） | ✅ **FAIL 名单 diff 0 行；1004 项全名单 diff 0 行** |
| ④ | 相邻回归 | `test_protocol_convert` / `test_channel_types` / `test_channel_health` / `test_billing_expr_gap037` | 35/12/43/57 | 35/12/43/57 | ✅ 不变 |
| ⑤ | `package.json` | `git rev-parse <base>:package.json` vs `HEAD:package.json` | `91cca93b9030…3d8b78` | `91cca93b9030…3d8b78` | ✅ **同 blob，未动** |

### 5.1 闸门 ② 环境说明（如实）

本轮 `:8787` 被**其它会话**的 `wrangler dev`（workerd pid 336764）占用，`test_gap023_pat_wiring.mjs` 不再以 `ECONNREFUSED` 中止，而是走到登录请求并因该实例 D1 无种子用户报 `用户名或密码错误` 后崩停。按「不碰其它会话实例」纪律未杀该进程；**改前/改后两侧在同一环境、同一文件同一行同一错误中止**，路径归一化后整链日志 diff 见下。

### 5.2 闸门 ③ 口径

沿用 1492/1558 配方：`rm -rf .wrangler` → `wrangler d1 execute schema.sql` → `scripts/seed.py --reset` → `wrangler dev --local --port <隔离>` → `backtest.py --no-reseed`。基线用 `:8799`，修复树用 `:8798`（均不占 `:8787`）。基线口径 **880/1004（3 skipped）**，`121` 条 FAIL 为环境类（如 `base_url rejected: port is not allowed`），本刀只要求 **FAIL 名单增量 0**。回测覆写的 `reports/backtest-local.{json,md}` 跑完即 `git checkout --` 复原，不进提交。

---

## 6. 边界（不掩盖）

- **只改方向错误**：未动 `disable_parallel_tool_use`（另 lane，NQ02-③），未改 `package.json` 入链，未改任何转换语义/期望值。
- 新测试**故意不入** `test:unit` 链（与 1558/⑥ lane 同口径）；留待后续统一入链。
- 未合 `migration/colab-20261126`、未合 `main`、未部署、未 force-push；合并下轮串行。
- 未使用 `--filter=blob:none`；未在 `/work/newapi` 的 229-ahead 分叉 / 114 脏树上改任何东西（本 lane 全程用独立干净 worktree）。
- `:8787` 的活体中止点属其它会话环境，非本刀引入，两侧一致。

---

## 7. 交付自证

```console
$ git ls-remote origin refs/heads/migration/colab-20261126 refs/heads/migration/respdir-fix-ckpt-20261201 refs/heads/migration/nq02-respdir-fix-20261201
30a51e39e5c4fea43ca9f2717f04c9df4cee3c5a	refs/heads/migration/colab-20261126
086868f1e3ef2a1b8c86590f06016968ec9069fc	refs/heads/migration/respdir-fix-ckpt-20261201

$ git log --oneline -2
<report commit> docs(report): D1 跨协议非流式响应方向修复 — 五闸门 增量 0
086868f fix(convert): make registry response() convert channel wire -> client wire (D1)

$ git diff --stat 30a51e3 HEAD
 reports/fix-respdir-20261201.md | <N> +++++
 src/protocol_convert.js         |   8 +++++++-
 tests/test_respdir_registry.mjs |  92 +++++++++++++++++++++++++++++
```

最终 `migration/nq02-respdir-fix-20261201` 支头以终报附带的 `git ls-remote` 原文为准（报告不能包含自身提交哈希）。

NEWAPI-RESPDIR-FIX-DONE
