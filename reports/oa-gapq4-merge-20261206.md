# OA-GAP Q4 合入刀终局报告（2026-12-06）

- 任务：`one-agent GAP Q4 合入刀 fresh 接力`；**只合入、不部署**；本 lane 从 Gate0 v3 整条重开，未依赖前任 4104 转录。
- 远端（显式）：`https://github.com/stickland1101/one-agent.git`。
- 工作树：fresh clone `/work/oa-gapq4-merge`；合入分支 `merge/oa-gapq4-20261206`；基于 main `d0894366fc1cc8b6522c0502c5c7dbcbc28c4373`。

## 0. Gate0 v3 与远端锚点

- `mkdir -p ~/.config/git`，从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，`chmod 600`，397 bytes，与 staged 源 byte-identical；`credential.helper=store --file ~/.config/git/credentials`（`HOME=/tmp`）。凭据值未写入任何日志/报告。
- `git ls-remote <显式远端>` **rc=0**（日志 `/tmp/oa-gapq4-lsremote-gate0.txt`）。
- 开工锚点回读：
  - `main = d0894366fc1cc8b6522c0502c5c7dbcbc28c4373`（与任务书一致）
  - `feat/oa-gap-q4-20261206 = d6abab6b0b9b51065af34550074d1bb0c1016e38`（一致）
  - `prep/oa-gapq4-mergeprep-20261206 = 51697eaec5a12e876f8dfaed981ecb45d22333e5`
  - `33b24ca7b16313d8579a2ee5002294a5466bb36d` 对象存在并被采用为 verify 源
  - `merge/oa-gapq4-20261206` 初始**不存在**
- 名称歧义登记：`origin/verify/oa-gap-q4-20261206` 实际指向 `f604c9565608f2bac2841e0811f62169c1f81dab`；任务书指定的 `33b24ca` 对应 `origin/verify/oa-gapq4-f4-20261206`。本次严格按任务书给定的对象 hash `33b24ca` 取源，未取 `f604c95`。
- 一致性：`git merge-base --is-ancestor d6abab6 33b24ca` = YES；`ff28d935` 亦为 `33b24ca` 祖先；`merge-base(main, verify) = c0b5e223f5fa41a1e32bd139f5027963d6808572`；`c0b5e22..33b24ca` 共 **18** commit。

## 1. 合入动作（seg4 §4.0–§4.6）

1. fresh clone 到 `/work/oa-gapq4-merge`，`npm ci --no-audit --no-fund` rc=0（273 packages）。
2. 从 `33b24ca` 建 `merge/oa-gapq4-20261206`，执行 `git rebase --onto d089436 c0b5e22`。
3. 2/18 冲突（与准备报告预测一致）：`src/agent/turn.ts`（T2 单槽位复合钩子）与 `src/app/wave3-app.tsx`（W1–W7 并集）。首轮脚本在 `=======` 处截断导致重复代码/多余 `}`，已 `git rebase --abort`，修正 `/tmp/oa-gapq4-resolve.py` 后完整解析并重放；删除多余 `}`，`npm run typecheck:app` rc=0。
4. 冲突解析口径：
   - `turn.ts`：接口并集 `getTools?/queues?/compaction?/onCompaction?`；唯一 `config.prepareNextTurn = async (turn) => …` 先做 Q1 签名刷新（三更新 `toolSignature`/`tools`/`agent.state.tools`），再做 Q4 压缩检查，单次返回 `{ context: { ...turn.context, messages, tools } }`；steering/follow-up 保持独立轮询槽位。全文件只有一处 `let tools`、一处赋值点。
   - `wave3-app.tsx`：`get generationTools()` getter（无 shorthand），compaction settings/window 两处 spread，`subagentFallbackSeq` 与 `isRunning` 同在；入口先做 Q4 pre-turn 压缩改写 `prior`，后派生 `turnPriorWithGuide`（`TASK_TOOL_GUIDE` 恰一次）；`beforeToolCall: approvalBeforeToolCall(...)` 并集 Q3 skipTool/富化与 Q4 `queues`/`compaction`/`onCompaction`。
5. rebase 完成 **18/18**，冲突提交新 hash `baa0e6b`（2 files changed, 589 insertions(+), 33 deletions(-)）；合入代码头 `2e095481ddce2710b58e527eb29b688a83565723`，`rev-list --count d089436..HEAD = 18`，status clean。
6. 4104 教训落地：先 `git push -u origin merge/oa-gapq4-20261206`，再跑长测试；回读 `main = d089436`、`merge = 2e09548`。

## 2. C1–C9 正式入仓（准备报告 §2.3 硬门）

- 新增 `tests/oa_gap_q4q1_composite_prepare_next_turn.test.ts`，并入 `tests/run_oa_gap_q4_20261206.sh`，Q4 runner 由 11 例扩为 **20 例**。
- C1（硬门）同传 `getTools`+`compaction`：第二请求同时含刷新后 `mcp__demo__read_file` 声明、压缩摘要前缀与 `[masked tool result]`，原始大日志不在；新工具真实执行；`onCompaction` checkpoint=`after-tool` 且 ≥1 次。
- C2 仅 compaction、C3 仅 getTools、C4 两者皆无、C5 签名未变+压缩命中（原 tool 实例保留）、C6 签名变+未超阈（无误压缩、零 `onCompaction`）、C7 overflow 用刷新后 tools（恰一次 compact-and-retry、上下文掩码）、C8 steering 复合序、C9 follow-up 复合序，全部入仓。
- 两次修正提交已推远端：`f4a6895`（C1–C9 入仓）、`d0f1a3d`（C1 硬门补掩码/原始日志断言）。合入代码头 `d0f1a3d19764a3ec061b442d8ef0aa3a19f1b58d`；`d089436..HEAD` 共 20 commit（18 rebase + 2 测试）。

## 3. 验收门（全部绿）

| 门 | 结果 | 日志 |
|---|---|---|
| `npm run typecheck:app` | rc=0 | 本次多次执行 |
| Q4 runner（含 C1–C9 + F4 shell + SR） | **20/20 pass**，rc=0 | `/tmp/oa-gapq4-q4-run4.log` |
| Q1 generation tools | **9/9 pass**，rc=0 | `/tmp/oa-gapq4-q1.log` |
| Q2 terminal route | **10/10 pass**，rc=0 | `/tmp/oa-gapq4-q2.log` |
| Q3 file tools | **13/13 pass**，rc=0 | `/tmp/oa-gapq4-q3.log` |
| DV-1 lab | **5/5 pass**，rc=0 | `/tmp/oa-gapq4-dv1.log` |
| 合入侧全量 | **700 tests / 699 pass / 0 fail / 1 skip**，rc=0 | `/tmp/oa-gapq4-full-merge.log` |
| main 侧全量（detached `d089436`，同跑器） | **681 tests / 680 pass / 0 fail / 1 skip**，rc=0 | `/tmp/oa-gapq4-full-main.log` |
| 双侧失败集对称差 | **∅**（两侧 0 fail）；skip 同名单例 `A4 R-c … [BLOCKED-CODEKNIFE]` | `/tmp/oa-gapq4-fail-{main,merge}.txt`、`/tmp/oa-gapq4-skip-{main,merge}.txt` |
| F4 success-clear | Q4 runner `ok 6/7/16/19/20`：once 恢复、twice 结构化终止、`providerError` 清除、Retry 清错相位完好 | `/tmp/oa-gapq4-q4-run4.log` |

静态回读：`turn.ts` 只有 1 处 `config.prepareNextTurn =`、1 处 `let tools`、四字段齐全、单返回形；`wave3-app.tsx` getter 1、shorthand 0、compaction spreads 在册、`subagentFallbackSeq`/`isRunning` 同轴、guide 派生行晚于入口压缩；两文件冲突标记 0 命中。

## 4. 收尾（FF push main / 回读）

- FF 前置：`git merge-base --is-ancestor d089436 HEAD` = YES；远端 main 在推前再次回读仍为 `d0894366fc1cc8b6522c0502c5c7dbcbc28c4373`。
- `git push origin merge/oa-gapq4-20261206:main`（无 force）：从 `d089436` 快进到本报告所在分支 tip；`ls-remote` 回读见本次会话末尾记录。合入分支与 main 同 tip。
- 部署边界：本 lane **未部署**、未 force push、未改任何远端配置。

OA-GAPQ4-MERGE-DONE
