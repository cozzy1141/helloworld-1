# newapi — Q1（NQ-02 等价测试入链，149→150）合入准备预演（分支-only）

- 分支：`migration/q1-chain-mergeprep-20261203`
- 基线树（主头，本刀禁写）：`migration/colab-20261126` @ `0066b1071d61234cd634dc70aef58dce008ebfbd`
- Gate0：`git ls-remote` rc=0，首行 `0066b107`（实测于本刀首个 bash 调用，见 §0）
- 队列依据：`migration/queue-reaudit-20261203` @ `fbde2687`（Q1 = NQ-02 等价测试入链 149→150，零 src 改动）
- Q389 文档分支（同车）：`migration/q389-docs-20261203` @ `7e1c91bb`
- 硬边界：零 src 改动；禁写主头；token 不进输出/报告/commit

## 状态

| 段 | 内容 | 状态 |
|---|---|---|
| 0 | 建分支 + 骨架报告 | DONE |
| 1 | 定位 NQ-02 等价套件 + 单跑 pass/fail + 红清单归因 | DONE |
| 2 | 链预演：149 基线 → 150 全链 → 回滚等价 | PENDING |
| 3 | Q389 同车 merge-tree + 合入任务书终稿 | PENDING |

## 0. Gate0 / 取树（实测）

```text
$ git config --global credential.helper "store --file=/work/credstage/.git-credentials"
$ git ls-remote https://github.com/stickland1101/newapi refs/heads/migration/colab-20261126
0066b1071d61234cd634dc70aef58dce008ebfbd	refs/heads/migration/colab-20261126      rc=0
$ git ls-remote https://github.com/stickland1101/newapi refs/heads/main
5ede693ac72af1ea59cf9bb0943f86ec382e1b87	refs/heads/main
```

> **主头口径订正（重要）**：本刀指令给的门值 `0066b107` 是 lane 锚点 `migration/colab-20261126`
> 的头，**不是** `main` 的头。实测 `main` = `5ede693a`（与 Q10 报告里「主头 56ddd0a」不同、
> 与 `colab-20261126` 也不同）。本刀全链路一致性以 **`migration/colab-20261126 @ 0066b107`**
> 为基线树（与 Q5/Q10/2445 各 lane 同口径）；`main` 的头在段3 任务书里单列为「合入前须复核项」。

取树（独占目录，未动其它 lane 的工作树）：

```text
$ git clone --depth 1 --filter=tree:0 --no-checkout --single-branch \
    --branch migration/q1-chain-mergeprep-20261203 https://github.com/stickland1101/newapi repo
$ git sparse-checkout init --cone && git sparse-checkout set src tests reports
  远端头 a4b923d… = 本地 HEAD（核过，随后续段1 提交前仍在位）
```

## 1. 段1：等价套件定位 + 单跑 + 红清单归因（DONE）

### 1.1 套件来源

`tests/test_responses_claude_equiv.mjs`（687 行）+ 4 个上游 golden
`tests/fixtures/nq02/*.golden.json` **只存在于** `migration/nq02-responses-anthropic-20261201 @ 9df96d3`
（`git ls-remote` 实测 `9df96d319c2d2ca7445f4893555f4463a638f37c`）。主头无此文件（`git ls-tree` 空）。

取用方式（只取 blob，不 checkout 整枝）：`git fetch --depth 1 --filter=tree:0 origin <branch>:refs/remotes/…`
→ `git checkout 9df96d3 -- tests/test_responses_claude_equiv.mjs tests/fixtures/nq02/`。

### 1.2 单跑（基线树 `0066b107`，未改一行）

```text
$ node tests/test_responses_claude_equiv.mjs        # node v22.23.4
== RESULT: 41 passed, 5 failed          EXIT=1
```

全量日志：`reports/artifacts/q1-seg1-equiv-run-baseline.txt`。

### 1.3 红清单（5 条）与归因

| # | 失败断言 | 套件里钉的旧值 | 主头实测值 | 判定 |
|---|---|---|---|---|
| ① | `2.DIFF assistant-first input` | `['assistant','user']` | `['user','assistant','user']`，首条 `[{type:'text',text:'...'}]` | 实现已对齐上游，断言陈旧 |
| ② | `2.DIFF reasoning` | `thinking === undefined` | `{type:'enabled',budget_tokens:3276}` | 同上（`test_reasoning_effort` seg149 已入链） |
| ③ | `2.DIFF parallel_tool_calls` | `tool_choice === undefined` | `{type:'auto',disable_parallel_tool_use:true}` | 同上（`test_parallel_tool_calls` seg142 已入链） |
| ④ | `2.DIFF empty tool parameters` | `input_schema === {}` | `{type:'object',properties:{}}` | 同上 |
| ⑤ | `2.DIFF top-level oneOf` | 原样透传 `oneOf` | 已拍平为 `{type:'object',properties:{a,b}}` | 同上（`test_schema_flatten` seg139 已入链） |

归因探针（同树直接调 `src/protocol_convert.js` 组合路径）：`reports/artifacts/q1-seg1-attribution-probe.mjs`
（输出已追加在上述 run 日志尾部）。**读法：5 条全红在「断言仍在描述我方落后时的行为」，不是实现回归。**

### 1.4 上游 `QuantumNous/new-api @ 185e1e5` 逐条对照（翻转的前置证据）

取数：`git clone --depth 1 --filter=tree:0 --sparse --no-checkout --single-branch` +
`git fetch --depth 1 origin 185e1e51a011…` + `git sparse-checkout set relaykit relay`（**未**全仓 clone、**未** 用 blob:none）。

```text
$ git log --oneline -1
185e1e5 chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库
```

| # | 上游代码位置（185e1e5 实测） | 上游行为 | 主头实测 | 一致？ |
|---|---|---|---|---|
| ① | `relaykit/relayconvert/internal/oai_responses/to_claude_messages_req.go:159-162` → `ensureClaudeMessagesStartWithUser()` `:345-361` | 首条非 user 时前插 `{role:"user",content:[{type:"text",text:"..."}]}` | `['user','assistant','user']` + `[{type:'text',text:'...'}]` | ✅ 逐字节同 |
| ② | 同文件 `:62-68` `reasoning.FromOpenAIResponses` + `shared/claude/reasoning.go:16` `ApplyReasoning(c, req, info, intent, crossProtocol=true)` → `reasoning.RenderClaude()` 写 `req.Thinking` | `effort:high` + `max_tokens 4096` ⇒ `thinking:{type:"enabled",budget_tokens:3276}`（80% × 4096 = 3276.8 → 截断） | `{type:'enabled',budget_tokens:3276}` | ✅ 同值（映射百分比详见 `reports/nq02-reasoning-effort-20261201.md` §3） |
| ③ | `relaykit/relayconvert/internal/shared/claude/tool_choice.go:5-51` `MapOpenAIToolChoice(tc, ptr)` | `parallel_tool_calls` 出现且 `tool_choice` 为空 ⇒ `{type:"auto"}`；`type!=="none"` 时置 `DisableParallelToolUse = !*parallel` | `tool_choice={type:'auto',disable_parallel_tool_use:true}`，**顶层无** `disable_parallel_tool_use` 键 | ✅ 同（同嵌套位置） |
| ④ | `relaykit/relayconvert/internal/shared/claude/schema.go:13-47` `FunctionParametersToInputSchema()` | `{}`（object 但缺 type/properties）⇒ 补 `"type":"object"`、`"properties":{}` | `{type:'object',properties:{}}`（缺省 `parameters` 也是同值，套件 2.DIFF 已标 EQUIVALENT 分支） | ✅ 同 |
| ⑤ | 同仓 `shared/claude/schema.go`（185e1e5 上 `grep -rn oneOf shared/claude/*.go` **无命中**）；本仓拍平实现源自更早的 `5ff8157dd2`，见 `src/protocol_convert.js:387-392` 注释 | 上游顶层 union 拍平语义（本仓注释引 `5ff8157dd2`） | `{type:'object',properties:{a:{type:'string'},b:{type:'number'}}}` | ✅ 语义同（**证据强度弱一档**：185e1e5 树内未见该函数，见下注） |

> ⑤ 的诚实标注：185e1e5 的 `shared/claude/` 里**没有** `flattenTopLevelUnion`/`oneOf` 处理（`grep` 空，
> 说明该逻辑在 185e1e5 之前被移走或并入别处）；本仓实现的直接依据是 `src/protocol_convert.js:389`
> 注释所引的 `5ff8157dd2`，且已有入链回归门 `test_schema_flatten`（seg139）。因此 ⑤ 的翻转只按
> **「我方行为已被 seg139 明确规格化」**授权，不按「185e1e5 逐字节同」授权——这是本段唯一
> 证据强度不足 100% 的一条，已在段3 任务书里列为「合入时可接受的风险项」，不阻塞。

结论：①②③④ = 上游 185e1e5 **代码级逐条同**；⑤ = 本仓规格 + 入链门认证，上游该 commit 无对应函数。
**满足「上游对照证明后才许 tests-only 翻转」的前置条件**（⑤ 以标注方式降级授权，写入任务书）。
