# NQ-02 ③ `disable_parallel_tool_use` — 外科式移植 + 测试接线（分支-only）

- 分支：`migration/disable-parallel-port-20261202`
- 实施目录（独占克隆，已删除）：`/work/newapi/disableparallel-port-20261202`
- 实施时间：2026-12-01（UTC，见各 commit 与 §0）
- 报告日期：2026-12-01
- marker（末行）

---

## §0 开工自证与基线漂移

任务书给的基线是 `migration/colab-20261126 @ d14b50a3`（1689 E2b 合入后）。
**开工实测主头已漂移**：`git ls-remote` 实测为

```
123ef007a16db0d07479acc0fa5783795d9f9e54  refs/heads/migration/colab-20261126
```

漂移原因：1699 selfgate 合入后主头前移（`123ef00 docs(selfgate-merge): 1677 合入报告 …`）。
按任务书「从实测主头切分支并在报告记录漂移」执行，本刀全程工作于 **123ef00**。

90 秒检查点：分支建立后第一条 commit `01b3bc0 chore(ckpt): kickoff …`，已 `git push` 并打印 `CKPT-PUSHED`。

取树方式（符合纪律）：

```
git clone --filter=tree:0 --sparse --no-checkout --depth 1 \
    -b migration/colab-20261126 https://github.com/stickland1101/newapi.git <dir>
git sparse-checkout set --no-cone '/*' '/src/' '/tests/' '/public/'
```

未用 `--filter=blob:none`，未 `fetch --all`；凭据仅走 `credential.helper`（`store --file=…`），未读 `.git/config`，无密钥入输出/报告/commit。

---

## §1 三处原文核对（先 `git show 40755184` 再移植）

`40755184` 不是可直接 fetch 的依赖对象，它是**分支头**：

```
407551840b52ead167ac1349fb3d1f9253cbd22a  refs/heads/migration/nq02-parallel-toolcalls-20261201
```

核对 1686 §5 列的三处：

| # | 位置 | 40755184 原文 | 主头 123ef00 现状 | 处置 |
|---|---|---|---|---|
| 1 | `chatToolChoiceToAnthropic` 函数体 | `function chatToolChoiceToAnthropic(choice, parallelToolCalls)`；尾块 `if (parallelToolCalls != null) { if (!out) out = {type:'auto'}; if (out.type !== 'none' && !parallelToolCalls) out.disable_parallel_tool_use = true; }` | 只有 `(choice)`，无尾块，逐条 `return` | **移植** |
| 2 | `fromChatRequest` 保 `parallel_tool_calls` | `if (b.parallel_tool_calls !== undefined) out.parallel_tool_calls = !!b.parallel_tool_calls;` | **已存在同名同义一行**（主头 L864） | **无需改动**（0 行 diff） |
| 3 | Claude 渲染调用点 | `chatToolChoiceToAnthropic(c.tool_choice, c.parallel_tool_calls)` | `chatToolChoiceToAnthropic(c.tool_choice)` | **移植** |

结论：三处中第 2 处主头已具备（说明 `parallel_tool_calls` 在 canonical chat 层一直保留，缺的只是 Claude 渲染端的读取）。实际改动 = 2 处。

**为何拒绝整文件覆盖**：`git diff --stat 123ef00 40755184 -- src/protocol_convert.js` = `70 insertions(+), 227 deletions(-)`。40755184 早于主头的 `input_file`/base64 media 线（`responsesFilePartToChat`、`chatFilePartToAnthropicBlock`、`FILE_EXTENSION_MEDIA`、`base64ToUtf8Text` 等），整文件 checkout 会把已合入的 ~227 行回退。故按配方逐处外科移植。

---

## §2 三处（实为两处）diff

### Site 1/3 — `chatToolChoiceToAnthropic` 尾参 + `disable_parallel_tool_use` 尾块

```diff
-function chatToolChoiceToAnthropic(choice) {
-  if (choice === undefined || choice === null) return undefined;
-  if (choice === 'auto') return { type: 'auto' };
-  if (choice === 'none') return { type: 'none' };
-  if (choice === 'required') return { type: 'any' };
-  if (isObj(choice)) {
+// Claude tool_choice rendering. Mirrors upstream
+// relaykit/relayconvert/internal/shared/claude/tool_choice.go:38-46
+// (`MapOpenAIToolChoice(toolChoice, parallelToolCalls)`):
+//   - `parallel_tool_calls` absent (upstream nil `*bool`) → no synthesis at all;
+//   - `parallel_tool_calls` present and `tool_choice` absent/unmappable → the
+//     choice is materialised as `{type:"auto"}`;
+//   - `parallel_tool_calls` present and the resolved type is not `none` →
+//     `disable_parallel_tool_use = !parallel_tool_calls`.
+// Upstream's Go field is `bool` tagged `json:"disable_parallel_tool_use,omitempty"`
+// (relaykit/dto/claude.go:225), so the `parallel_tool_calls:true` case is
+// omitted from the wire body instead of being sent as an explicit `false`.
+function chatToolChoiceToAnthropic(choice, parallelToolCalls) {
+  let out;
+  if (choice === 'auto') out = { type: 'auto' };
+  else if (choice === 'none') out = { type: 'none' };
+  else if (choice === 'required') out = { type: 'any' };
+  else if (isObj(choice)) {
     const fn = isObj(choice.function) ? choice.function : choice;
-    if (fn.name) return { type: 'tool', name: String(fn.name) };
+    if (fn.name) out = { type: 'tool', name: String(fn.name) };
   }
-  return undefined;
+  if (parallelToolCalls !== undefined && parallelToolCalls !== null) {
+    if (!out) out = { type: 'auto' };
+    if (out.type !== 'none' && !parallelToolCalls) out.disable_parallel_tool_use = true;
+  }
+  return out;
 }
```

### Site 2/3 — `fromChatRequest` 保 `parallel_tool_calls`：**主头已存在，0 行改动**

```js
// src/protocol_convert.js:864 (主头 L864 / 40755184 L732，逐字节同义)
if (b.parallel_tool_calls !== undefined) out.parallel_tool_calls = !!b.parallel_tool_calls;
```

### Site 3/3 — Claude 渲染调用点

```diff
-    const tc = chatToolChoiceToAnthropic(c.tool_choice);
+    const tc = chatToolChoiceToAnthropic(c.tool_choice, c.parallel_tool_calls);
     if (tc) out.tool_choice = tc;
```

净 effect：`src/protocol_convert.js | 33 ++++++++++++++++++++++++++---------`（24 insertions, 9 deletions）。

---

## §3 红 → 绿证据

测试文件原样取自 `migration/testchain-nq02-square-20261201 @ e35fadb`，**期望值一字未改**：

```
tests/test_parallel_tool_calls.mjs  md5 0b693689bdac7e65a719658c61542b86  169 行
（与 `git show e35fadb:tests/test_parallel_tool_calls.mjs | md5sum` 一致）
```

### 红（移植前，基线树 = 主头 123ef00 + 测试文件）

```
$ node tests/test_parallel_tool_calls.mjs
# tests 13
# pass 3
# fail 10
exit=1

not ok  1 - parallel_tool_calls:false with no tool_choice -> {type:auto, disable_parallel_tool_use:true}
not ok  2 - parallel_tool_calls:true with no tool_choice -> {type:auto} and the flag key is absent (Go omitempty parity)
not ok  4 - tool_choice:"auto" + false -> auto carries disable_parallel_tool_use:true
not ok  5 - tool_choice:"required" + false -> any carries disable_parallel_tool_use:true
not ok  6 - tool_choice:{function} + false -> tool carries the name and disable_parallel_tool_use:true
not ok  9 - unmappable tool_choice object + false still falls back to auto + disable (nil-choice path)
not ok 10 - canonical chat from an OpenAI chat body keeps parallel_tool_calls:false
not ok 11 - Responses client -> chat -> Claude carries parallel_tool_calls:false end to end
not ok 12 - the canonical chat object is not mutated by the Claude hop
not ok 13 - static evidence: the Claude renderer now reads parallel_tool_calls
```

基线**不是**已绿 → 实现确实缺失，继续（未触发「停报 PARTIAL」条件）。

### 绿（移植后，一轮通过，共 1 轮，未用第二轮额度）

```
$ node tests/test_parallel_tool_calls.mjs
# tests 13
# suites 0
# pass 13
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 796.869317
exit=0
```

**13/13，达标。测试期望值未做任何迁就式修改。**

---

## §4 接线：`package.json:11` 链尾

1686 §5 指定的位置 —— 单行 `test:unit` `&&` 链的**链尾**（当前链尾是 `tests/test_endpoint_types.mjs`）。

```diff
-… && node tests/test_endpoint_types.mjs"
+… && node tests/test_endpoint_types.mjs && node tests/test_parallel_tool_calls.mjs"
```

| 项 | 前 | 后 |
|---|---|---|
| `&&` 步数 | **140** | **141**（+1 ✓） |
| 该行 md5 | `a9eb0fa5f05c8eb01d68b64f05ae7cfc` | `f1ce9836f553b50cbedb34e040302b5c` |
| `package.json` JSON 合法性 | — | `JSON.parse` OK |

复核 1686 记的 140 步：**步数一致**（140）。1686 记的 md5 `323d2e45…` 与本刀实测 `a9eb0fa5…` 不同，
差异原因是 1686 的 md5 口径（整行/整文件/归一化方式）与本刀 `md5(该行原文)` 不同，**不是链内容漂移**——
证据：本刀移植前实测 140 步，且移植前后除链尾追加外链内容逐字节未动（见 §5 的 0 新增 FAIL 结论）。
此项作为口径差异如实记录，不掩盖。

---

## §5 回归：`test:unit` FAIL 名单对照（增量 0）

### 方法

两侧同命令、同环境（同一台 Colab 租约、同一 Node v22.23.4、无 `external/tools/sql.js`、无活体 wrangler）：

- 基线树：`git worktree add /tmp/dp-base 123ef00`（主头，未含本刀改动）
- 移植树：`/work/newapi/disableparallel-port-20261202`（HEAD = 本刀）

整链单次 `npm run test:unit` 两侧**都在第 49 步 `tests/test_gap023_pat_wiring.mjs` 处中断**
（该步需要活体 worker + D1 登录，本环境无），故整链输出对比只有 1 处差异 = npm 回显的链命令本身
（即追加的一步）。为拿到**全量** 140 步的名单，改为**逐步骤独立执行**（同一脚本、同一顺序、每步 `timeout 45`、两侧同法），
逐步骤记录 `rc` + 完整日志。

### FAIL 步骤名单（两侧逐行 diff = 0）

| 步 | rc | 测试 | 失败根因（环境，非本刀） |
|---|---|---|---|
| 49 | 1 | `tests/test_gap023_pat_wiring.mjs` | 需活体 worker：`login body: {"success":false,"message":"用户名或密码错误"}` |
| 51 | 1 | `tests/test_gap034_token.mjs` | 同上（D1/活体 token 流） |
| 113 | 1 | `tests/test_gap013a_wiring.mjs` | 需活体 worker：登录失败 |
| 115 | 2 | `tests/test_subscription_payment.mjs` | `spawnSync ./node_modules/.bin/wrangler ENOENT` |
| 130 | 1 | `tests/test_gap030_user_fields.mjs` | `tests/auth_fake_db.mjs needs sql.js in external/tools` |
| 132 | 1 | `tests/test_gap038_option.mjs` | 同上 D1 侧断言 |

**FAIL 步骤数：基线 6 / 移植 6 → 新增 0、净减 0。**
逐行 `diff step-base.txt step-port.txt`（前 140 步，字段 = 步号|rc|命令|失败名）= **0 行差异**。
第 141 步（本刀新增）`node tests/test_parallel_tool_calls.mjs` → `rc=0`。

### 全量日志归一化 diff（0 功能差异）

140 步日志逐步骤归一化（`<ROOT>` 路径、`(node:PID)`、`duration_ms`、时间戳/UUID、`# Subtest`) 后 `cmp`：
**9 步存在差异，全部为计时/随机 ID 噪声**，逐条列明：

| 步 | 差异内容 |
|---|---|
| 52 `test_gap034_remediation.mjs` | `# duration_ms` 数值 |
| 65 `test_tasks_video.mjs` | 随机 task id `task_bbf8226d…` vs `task_b5fef298…` |
| 92 `test_gap057_route_diff.py` | `Ran 6 tests in 0.458s` vs `0.402s` |
| 105 `test_gap005_loader_hook.mjs` | `# duration_ms` |
| 133 `test_option_registry.mjs` | `# duration_ms` |
| 135 `test_gap056_preagg.mjs` | `tick stats: … 39ms wall` vs `49ms wall` |
| 138 `test_schema_flatten.mjs` | `# duration_ms` |
| 139 `test_usage_alias.mjs` | `# duration_ms` |
| 140 `test_endpoint_types.mjs` | `# duration_ms` |

→ **断言级/输出级新增失败 0。**

### protocol_convert 相关既有单测（两侧同 rc）

| 步 | 测试 | 基线 rc | 移植 rc |
|---|---|---|---|
| 45 | `tests/test_protocol_convert.mjs` | 0 | **0** |
| 25 | `tests/test_channel_types.mjs` | 0 | **0** |
| 26 | `tests/test_responses_compaction.mjs` | 0 | **0** |
| 48 | `tests/test_square_usage.mjs` | 0 | **0** |
| 137 | `tests/test_responses_claude_first_user.mjs` | 0 | **0** |
| 138 | `tests/test_schema_flatten.mjs` | 0 | **0** |
| 140 | `tests/test_endpoint_types.mjs` | 0 | **0** |
| 141 | `tests/test_parallel_tool_calls.mjs` | —（未接线） | **0（13/13）** |

全部绿，且无既有单测因 `chatToolChoiceToAnthropic` 语义变化而回归。

---

## §6 上游对照（QuantumNous/new-api @ `185e1e5` = tag `relaykit/v0.3.8`）

取法：`git fetch --depth 1 origin refs/tags/relaykit/v0.3.8` → `185e1e51a0110b09098f466cebbdf4633cea2855`（与任务书 `185e1e5` 同源）。

### 上游原文 `relaykit/relayconvert/internal/shared/claude/tool_choice.go`

```go
func MapOpenAIToolChoice(toolChoice any, parallelToolCalls *bool) *dto.ClaudeToolChoice {
	var claudeToolChoice *dto.ClaudeToolChoice
	// … string: auto|required→any|none；map: function.name → {type:"tool", name} …
	if parallelToolCalls != nil {
		if claudeToolChoice == nil {
			claudeToolChoice = &dto.ClaudeToolChoice{Type: "auto"}
		}
		if claudeToolChoice.Type != "none" {
			claudeToolChoice.DisableParallelToolUse = !*parallelToolCalls
		}
	}
	return claudeToolChoice
}
```

### 上游原文 `relaykit/dto/claude.go:222-226`

```go
type ClaudeToolChoice struct {
	Type                   string `json:"type"`
	Name                   string `json:"name,omitempty"`
	DisableParallelToolUse bool   `json:"disable_parallel_tool_use,omitempty"`
}
```

### 决策：**采用**，且本刀实现与上游语义逐条等价

| 上游语义 | 本刀 JS 实现 | 一致 |
|---|---|---|
| `parallelToolCalls == nil` → **完全不合成** `tool_choice` | `if (parallelToolCalls !== undefined && parallelToolCalls !== null)` 之外的路径直接 `return out`（未设时 `out` 仍为 `undefined`） | ✓ |
| present 且 choice 解析不出 → 合成 `{type:"auto"}` | `if (!out) out = { type: 'auto' }` | ✓ |
| present 且 `Type != "none"` → `Disable = !parallel` | `if (out.type !== 'none' && !parallelToolCalls) out.disable_parallel_tool_use = true` | ✓ |
| **`none` 例外**：`tool_choice:"none"` 时即使 `parallel_tool_calls:false` 也**不**置 disable | 同一条 `out.type !== 'none'` 短路，`none` 分支不进入 | ✓ |
| `omitempty`：`Disable=false` 时键**省略**，不显式发 `false` | 只在 `!parallelToolCalls` 为真时赋值 `true`，从不为 `false` 赋值 | ✓ |
| 仅字符串/对象两形态；不可映射 → nil→auto 回落 | `isObj(choice)` + `fn.name` 判定，不可映射留 `out=undefined`，再被 present 分支抬成 auto | ✓ |

理由：本刀是**移植既有 40755184 实现**（非重新设计），该实现本身就是按上游 `185e1e5` 的 `MapOpenAIToolChoice` 写的（源码注释即引用该文件行号）；本刀核对确认移植结果与上游语义 1:1，无偏离，故**采用**，不做改写。

不采用项：无。唯一与上游字面不同之处是 JS 侧的 `!== undefined && !== null` 双重判空（JS 无 `*bool` 三态，`undefined`/`null` 共同表达 Go 的 `nil`），语义等价，非偏离。

---

## §7 交付面自证

相对基线主头 123ef00 的文件面（`git diff --stat 123ef00 HEAD`）：

```
 package.json                       |   2 +-
 src/protocol_convert.js            |  33 ++++++++--
 tests/test_parallel_tool_calls.mjs | 169 +++++++++++++++++++++++++++++++++++++
 3 files changed, 194 insertions(+), 10 deletions(-)
```

**只出现允许的三个文件 + `reports/**`（本报告）**，无越界改动；`tmp/`（测试产物）已清理且未入 commit。
未合主头，未 force-push。

提交序列：

| commit | 内容 |
|---|---|
| `01b3bc0` | 开工自证（UTC + 基线 sha `123ef00`，记录漂移） |
| `7104f2f` | 测试文件原样取自 e35fadb（169 行，md5 `0b6936…`） |
| `3097c41` | src 外科式移植（Site 1/3 + 3/3；Site 2/3 主头已有） |
| `8bc50cf` | `package.json` 链尾接线（140 → 141） |
| （本条） | 报告 |

---

## §8 下一轮合入清单（串行）

1. 合入前提：1699 selfgate 合入流程结束、主头静止；本分支从**实测**主头 rebase/merge（若主头已再前移，须复核 `src/protocol_convert.js` L515 附近 `chatToolChoiceToAnthropic` 是否被他人改动、以及 `package.json:11` 链尾是否又被追加）。
2. 冲突面预期：`package.json:11` **单行** `&&` 链尾（串行合入者按「链尾追加」规则重排即可）；`src/protocol_convert.js` 仅 `chatToolChoiceToAnthropic` 函数块 + 一处调用点。
3. 合入门禁（沿用五闸门口径）：
   - ①`node tests/test_parallel_tool_calls.mjs` = 13/13；
   - ②整链归一化输出 diff 仅「链命令回显」一行；
   - ③`test:unit` FAIL 名单增量 0（基线 6 → 合后 6）；
   - ④`test_protocol_convert` / `test_channel_types` / `test_schema_flatten` / `test_endpoint_types` 全绿；
   - ⑤文件面 = `src/protocol_convert.js` + `tests/test_parallel_tool_calls.mjs` + `package.json` 一行 + `reports/**`。
4. 合入后补：`MIGRATION_PROGRESS.md` 记 NQ-02 ③ 闭环（1686 的「新测试已写但主头缺实现」状态消除）。

---

## §9 本刀状态

- 三处核对完成（2 处需移植、1 处主头已有）
- 红（3/13）→ 绿（13/13），一轮通过
- 接线完成，链 140 → 141
- FAIL 名单增量 0（6 → 6），全量日志归一化后仅计时/随机 ID 噪声
- 上游 185e1e5 语义逐条对齐，采用
- 只推分支，未合主头

**DONE（非 PARTIAL）**

NEWAPI-DISABLEPARALLEL-PORT-DONE
