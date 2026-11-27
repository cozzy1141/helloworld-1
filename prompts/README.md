# prompts/ — 版本化提示词

本目录存放 OnePagent（one-agent）运行时可用的**权威提示词文本**。文件内容必须与当前激活 bundle 中的提示词**逐字一致**；不是参照、不是改写，而是同一份字符串。

- 基线 bundle：`public/assets/index-6b43af336f.js`（953,863 B，P0 / v48，HEAD `4a01a16`）
- 生成/校验脚本：`scripts/prompt_extract.mjs`
- 机读清单：`prompts/_prompt-manifest.json`（符号、bundle 字节偏移、长度、sha256）

```
node scripts/prompt_extract.mjs write   # 从 bundle 重新生成 prompts/*.md
node scripts/prompt_extract.mjs check   # 校验 prompts/*.md 与 bundle 解码文本逐字相等
```

`check` 模式会打印每个文件的 md/bundle 字节数与 sha256，并以 `ALL PROMPTS VERBATIM OK` 结束。CI / PR 必须附上这次 `check` 的输出。

## 文件

| 文件 | 来源符号（bundle 偏移） | 角色 | sha256 |
|---|---|---|---|
| `system.md` | `Ug` @ 590124 | 静态系统提示词基座（`role:"system".content`） | `b5e08f9585a1bc55…` |
| `compaction-summary.md` | `__piV49BranchPrompt` @ 841255 | 压缩/分支摘要指令（结构化摘要模板） | `76cf34f4204cc546…` |
| `tool-call-format.md` | `dg` @ 493973 | 文本工具调用协议（`tool_call` 信封） | `d46eeec186bb6e6f…` |

> `tool-call-format.md` 是运行时模板：`${t.map(...)}` 是本轮工具清单插值，`_s`/`Rn` 两个标签常量已解析为字面量 `<tool_call>` / `</tool_call>`。逐字校验针对模板源码（去掉 JS 转义后）比较。

## 版本化规则

1. **只随 PR 修改。** 任何 `prompts/*.md` 的变更必须在一个 PR 中提交，禁止直接改控制面文件或线上 bundle。
2. **PR 描述必须写明评测分数。** 引用 `/eval/` 跑出的 Tier A（10 题）与 Tier B（20 题）通过数、token、cost、turns；未附分数不放行。
3. **改提示词 = 改语义。** 修改后必须重跑 `node scripts/prompt_extract.mjs check`（确认 `prompts/*.md` 与**目标 bundle** 一致）与 P0 回测 `tests/session_entries_v49_backtest.py`（67/67）。
4. **不许凭记忆手写。** 修改走「改源码 → 重建 bundle → `prompt_extract.mjs write`」链路；直接编辑 `prompts/*.md` 只在回填已确认的 bundle 文本时允许，且必须用 `check` 证明一致。
5. **回滚。** 提示词变更随并发版；回滚用对应 tag（如 `live-20261127`）+ `git revert <prompt-commit>`，二者择一并记录在报告。

## 完整系统提示词是如何拼装的

运行时最终发给模型的 system 消息并非只有 `Ug`。按 bundle 的 `Gi()` / `309262` 处逻辑，system 内容为：

```
Ug                     // 本目录 system.md（静态基座）
"\n\n" + <project_context>    // AGENTS.md 注入
"\n\n" + <available_skills>   // 已启用 Skill 列表
"\n\n" + <active_mode ...>    // 当前 mode.prompt
"\n\n" + <ext_* ...>          // 每个激活扩展的 prompt
"\n\n" + <runtime ...>        // 工作区/工具/运行态说明（含动态插值）
```

随后，在文本工具调用格式（`format === "openai"|"azure"|"prompt"`）下，provider 层会把 `dg(tools)`（即 `tool-call-format.md`）**追加**到 system 末尾（bundle `495024`）。

因此：`system.md` 只固定**静态基座** `Ug`；`project_context / skills / mode / extensions / runtime` 是运行期按会话动态拼装的段落，不适合作为静态字符串入库（它们含工作区路径、Skill、mode 名、工具清单等插值）。本轮只固定可静态复现的三段。

## 校验用伴随字符串（逐字，来自 bundle）

压缩摘要链路的其余字符串不是独立 `.md`，但同样必须逐字；`scripts/prompt_extract.mjs check` 会一并解码校验，清单见 `_prompt-manifest.json`：

- 摘要器 system 行（`__piV49SummarySystemPrompt` @ 842150）：
  ```
  You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

  Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.
  ```
- 摘要后导语（`__piV49BranchPreamble` @ 841993）：
  ```
  The user explored a different conversation branch before returning here.
  Summary of that exploration:

  ```
- 摘要注入包装（`__piV49BranchText`）：`"The following is a summary of a branch that this conversation came back from:\n\n<summary>\n"` + `{summary}` + `"</summary>"`
- 对话包装（`__piV49Summarize.promptText`）：`"<conversation>\n${conversation}\n</conversation>\n\n"` + 摘要指令（可选 `"\n\nAdditional focus: " + customInstructions`）

## 许可

以上提示词均取自本仓库自身产物（`public/assets/index-6b43af336f.js`），非第三方拷贝；随本仓库许可分发。调研中参考的上游项目（Pi、OpenHands、bolt.diy 等）仅用于方法论借鉴，未拷贝其提示词或代码，详见交付报告。