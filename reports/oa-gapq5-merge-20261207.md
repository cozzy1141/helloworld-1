# one-agent GAP Q5 合入刀终局报告（2026-12-07）

- 任务：`one-agent GAP Q5 合入刀`（串行 main 写者；本仓当前唯一 main 写者）；**只合入、不部署**。
- 显式远端：`https://github.com/stickland1101/one-agent.git`。
- fresh clone：`/work/oa-gapq5-merge`（未复用租约 `/work/one-agent`）。
- 合入分支：`merge/oa-gapq5-20261207`（按准备报告 §3.2 命名）；Gate0 另核对 `merge/oa-gapq5-20261206` 初始不存在。
- 基线：`main = 12856dd80ed4e9ecac9eabd70fa96f681a287079`（Q4 合入后新头）。

## 0. Gate0 v3（不过即停；本次全过）

- `mkdir -p ~/.config/git`（HOME=/tmp）；`/work/credstage/.git-credentials` 复制到 `~/.git-credentials` 与 `~/.config/git/credentials`，`chmod 600`（397 bytes），`credential.helper=store`；凭据值未打印、未入仓。
- `git ls-remote --heads <显式远端>` **rc=0**（证据：`oa-gapq5-merge-20261207-evidence/gate0-lsremote.txt`），五锚点逐字核对：

| ref | 回读 hash | 判定 |
|---|---|---|
| `main` | `12856dd80ed4e9ecac9eabd70fa96f681a287079` | 全哈希精确一致 |
| `feat/oa-gap-q5-20261206` | `2af23f2db9e1205065c77d1e0fe5c69d1d5e7d47` | 前缀 `2af23f2` 一致 |
| `fix/oa-gapq5-eviction-20261206` | `f77a5e74fc29de66c4f1f764498f27670857cc92` | 前缀 `f77a5e7` 一致 |
| `verify/oa-gapq5-20261207-r2` | `a7a9621855dfe71f291faa2d0e868536add426db` | 前缀 `a7a9621` 一致 |
| `prep/oa-gapq5-mergeprep-20261207` | `d2e9b8d132cebd7302abdf66f4cf10f7610df60e` | 前缀 `d2e9b8d` 一致 |

- `merge/oa-gapq5-20261206`：**不存在**（Gate0 要求）。`main` 不再是旧 `d089436`；Q4 已落地（新 main 含 21 个 Q4 提交与 `OA-GAPQ4-MERGE-DONE`）。

## 1. 合入动作（按准备报告 §3.2）

1. 从 `verify/oa-gapq5-20261207-r2@a7a9621` 新建 `merge/oa-gapq5-20261207`，执行 `git rebase --onto 12856dd d0894366fc1cc8b6522c0502c5c7dbcbc28c4373`。
2. 重放源严格为 verify `a7a9621`（含 fix `f77a5e7` 的 eviction 修复与终局 `OA-GAPQ5-PASS`）；**未**使用裸 feat `2af23f2`，避免静默丢 fix。线性重放 **12/12** 提交（verify 链中的 `09d2fb3` 合流提交按默认 rebase 展平，其第二亲本提交已独立重放，源码面无丢失）。
3. 唯一冲突：第 4/12 提交 `22ef3ce`，`src/agent/turn.ts` 接口尾。按并集规则解：`GenerationTurnInput` 保留 Q1 `getTools?`、Q4 `queues?/compaction?/onCompaction?` 并追加 Q5 `thinkingLevel?/onThinkingLevelResolved?`；Q4 的 T2 单例复合 `prepareNextTurn` 原样保留（先 Q1 签名刷新、后 Q4 压缩检查，单一 `{context:{...turn.context,messages,tools}}` 返回），Q5 `thinkingResolution` 解析与 `reasoning` 显式转发在册。未用 `-X ours/theirs`、未整文件取舍。
4. rebase 完成后的代码头 `faa44754f2ea450e0ad03827d09246ddaab14491`；`rev-list --count 12856dd..HEAD = 12`；status clean。
5. **4104/4131 教训落地**：rebase 一完成立即 `git push -u origin merge/oa-gapq5-20261207`（推送成功，远端回读 `faa4475`），然后才跑长测试。合入代码面相对新 main 为 9 文件 `+801/−7`（`src/agent/turn.ts`、`src/app/wave3-app.tsx`、`src/providers/settings.ts`、`src/session/manager.ts` + 5 个测试文件）。

## 2. 静态门

证据：`oa-gapq5-merge-20261207-evidence/static-gates.txt`。

- `git grep -E '^(<<<<<<<|=======|>>>>>>>)' src tests`：**0 命中**。
- `src/agent/turn.ts`：`resolveThinkingLevel` 定义 = 1；`thinkingLevel: thinkingResolution.resolved` = 1；`reasoning: thinkingResolution.resolved === "off" ? undefined : ...` 显式转发在册；`config.prepareNextTurn =` **仅 1 处**，内部 Q1 刷新与 Q4 压缩同传、单返回。
- `src/app/wave3-app.tsx`：`thinking-level-select` = 1；`get generationTools()` = 1；`skipTool` = 1；`apiKeyExplicit` = 3；vault 守卫逐字含 `(options?.apiKeyExplicit || next.apiKey)`；Q4 `summaryGenerate` 与 `withTaskToolGuide` 派生仍在册。
- `src/providers/settings.ts` / `src/session/manager.ts`：Q5 五落点的 settings 阶梯、归一化投影、`appendThinkingLevelChange` / `currentThinkingLevel` 均在册。

## 3. 验收门（全部绿）

| 门 | 结果 | 证据 |
|---|---|---|
| `npm run typecheck:app` | rc=0 | `typecheck-app.log` |
| Q5 定向 71（Q5 thinking 10 + eviction E1–E3 + vault providerkey 9 + write-contract 15 + composer 2 + A4 写失败 11 + persistence 2 + session manager 7 + tree meta 3 + Q1 gen-tools 7 + Q1 tool wiring 2） | **71/71 pass**，0 fail / 0 skip | `directed-71.tap.log` |
| Q4 runner（含 C1–C9 双保留硬门） | **20/20 pass** | `q4-runner.tap.log` |
| Q1 generation tools | **9/9 pass** | `q1.tap.log` |
| Q2 terminal route | **10/10 pass** | `q2.tap.log` |
| Q3 file tools | **13/13 pass** | `q3.tap.log` |
| DV-1 lab | **5/5 pass** | `dv1.tap.log` |
| 合入侧全量 | **713 tests / 712 pass / 0 fail / 1 skip**，rc=0 | `full-candidate.tap.log` |
| main 侧全量（detached `12856dd`，同跑器/同锁/同 Node v22.23.4） | **700 tests / 699 pass / 0 fail / 1 skip**，rc=0 | `full-main.tap.log` |

- 双侧失败集对称差 = **∅**；skip 集对称差 = **∅**（双侧同 1 例 `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`，设计默认跳过）。
- 逐名对称差：`only_cand = 13`（Q5 thinking 10 例 + eviction E1/E2/E3），`only_main = 0`；`700 + 13 = 713` 闭合。机算结果：`dual-reconciliation.json`。
- 浏览器/API-MCP 真机走查：本刀未执行，按准备报告口径记 **pending**，不冒领；Q5 复验的 jsdom 活路径 `/api/proxy` envelope 证据已随 71 定向集重跑覆盖。

## 4. 收口（FF-only 前置与推送）

- FF 前置复核：`git merge-base --is-ancestor 12856dd HEAD = YES`；推前 `ls-remote` 远端 `main` 仍为 `12856dd80ed4e9ecac9eabd70fa96f681a287079`，合入分支 `faa44754f2ea450e0ad03827d09246ddaab14491`。
- 本报告所在提交随合入分支推送后，以 `git push origin merge/oa-gapq5-20261207:main`（**无 force**）FF 推进 main；随后 `ls-remote` 回读登记新头（回读值见本次会话收口转录，本文件不写自引用 hash）。
- 部署边界：未部署、未构建/推送镜像、未改远端配置、未 force push；Q6 仍排在 Q5 之后。

OA-GAPQ5-MERGE-DONE
