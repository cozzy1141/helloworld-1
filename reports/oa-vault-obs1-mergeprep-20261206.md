# one-agent vault+OBS-1 收口合入准备（OA-VAULT-OBS1-MERGEPREP）
# 状态：SKELETON（分段写入中，终稿标记见文末）

- 任务分支：prep/oa-vault-obs1-mergeprep-20261206（分支-only，禁写 main、禁部署、禁本地打包）
- 显式远端：https://github.com/stickland1101/one-agent
- 基线（Gate0 ls-remote rc=0）：main=cbf8b43d4d89d7f351197ee6c44913e4a10483d5；prep/oa-vault-obs1-closeout-20261206=684f367cfc96e8810985e467a9073fb34302557b
- 背景引用：生产面复验 3709 OA-VAULT-OBS1-PROD-PASS；收口准备 3741 OA-VAULT-OBS1-CLOSEOUT-DONE（branch prep/oa-vault-obs1-closeout-20261206 @684f367c，main 全程 cbf8b43d）
- 实际后端/主机：hostname=76ba248c8f1c；PI_MODEL=stealth/tinsel-alpha；PI_PROVIDER=gptload；harness=pi
- Gate0：mkdir -p ~/.config/git 后从 /work/credstage/.git-credentials 复制至 ~/.config/git/credentials；git ls-remote 显式远端 rc=0；独占克隆 /work/oa-mergeprep-20261206，tree porcelain=0

## seg1 现 main 回读、主头漂移与在飞文件面交叉（实测 2026-12-06T03:11Z ls-remote/fetch）

| 面 | 实测值 | 判定 |
|---|---|---|
| 现 main | `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`，树 `e23278c73938dd8240b94e4479e7c1062867a1fc` | 与 3741 时点逐值同，**主头漂移=0** |
| closeout | `prep/oa-vault-obs1-closeout-20261206=684f367cfc96e8810985e467a9073fb34302557b`，树 `c5fa391e7e3926366b4202b2cb8b47d5b27e4dfd`；`merge-base(main,closeout)=main` 本身（closeout 为 main 后代，`--is-ancestor` rc=0） | 合入形态=后代四路，预期干净（seg4 演练证） |
| Q1 合入准备 3743 | `mergeprep/oa-gapq1-20261206=c9f04247775ab99bf5a6f3d3f2b6aa2c0ccabd6b`（基点即 `cbf8b43`）；源 `feat/oa-gap-q1@5e406bf`（基 `c0b5e22`）、复验 `verify/oa-gap-q1@bcbc5f2` PASS | 在飞，文件面见下；merge-tree(main×候选) rc=0 树 `db2f4de5…` |
| P1 后复验 3751 | `verify/oa-p1-postmerge-20261206=8813223690ab246551426ce45a5b1f9d6d582ff4`（基 `cbf8b43`）；lane 内由 seg0 `4f8b5e0` 推进至 seg1 `8813223`（D2 定向 18/18、双侧全量 5508d80 640/639/0/1 vs cbf8b43 645/644/0/1、失败/skip 对称差 ∅，seg2–4 待填） | 在飞（reports-only 面）；其计数为双侧口径现行基线锚（645 面） |
| lane 内在飞头漂移 | Q5 `f618255→d77171f`（seg1a 代码面落地）、P1 verify `4f8b5e0→8813223` 于本 lane 03:05–03:11Z 间推进；main/closeout/Q1候选/Q4/Q6 头未动 | 登记「在飞头持续漂移」：合入刀须以动手时刻 ls-remote 为准重跑 merge-tree，本报告为 03:11Z 快照 |

文件面交叉总表（`git diff --name-status merge-base...branch` 与 `merge-tree --write-tree` 本 lane 实测）：

| 分支（tip） | 对现 main 文件面 | 与 closeout 交集 | merge-tree 要案 |
|---|---|---|---|
| closeout `684f367` | 仅 A `reports/oa-vault-obs1-closeout-20261206.md` + A evidence 15 文件（seg2） | — | main×closeout rc=0 树 `c5fa391e…` |
| Q1 候选 `c9f0424` | A `src/agent/generationTools.ts`、A 报告 2、M `src/agent/turn.ts`、M `src/app/wave3-app.tsx`、测试 A/M/A 共 3 | ∅ | closeout×候选 rc=0 树 `c643edab…` |
| P1 verify `8813223` | 仅 A `reports/oa-p1-postmerge-20261206.md` + A evidence 9 文件 | ∅ | main×verify rc=0 树 `68674408…`；closeout×verify rc=0 |
| Q4 `d6abab6`（基 `c0b5e22`） | M `src/agent/turn.ts`、M `src/app/wave3-app.tsx`、A 测试 3、A 报告 | ∅ 文件交集 | main×Q4 **rc=1 仅 `wave3-app.tsx`**（135/496 两组，对 P1R 面）；候选×Q4 rc=1 `turn.ts`+`wave3-app.tsx` |
| Q5 `d77171f`（基 `5508d80`，seg1a） | M `turn.ts`、M `src/providers/settings.ts`、M `src/session/manager.ts`、A 报告（wave3 接线尚未落地） | ∅ | main×Q5 rc=0；候选×Q5 **rc=1 仅 `turn.ts`**（66–84 单 hunk）；Q4×Q5 rc=1 仅 `turn.ts`（143–277 单 hunk） |
| Q6 `d05e326`（基 `5508d80`，seg3） | M `wave3-app.tsx`、`session-history-wiring.ts`、`compaction/entries.ts`、`session/manager.ts`、`ui/SessionTree.tsx`、A `session/sessionActions.ts`、测试 3 | ∅ | main×Q6、候选×Q6、Q4×Q6、Q5×Q6 两两 rc=0（旧基口径）；对 Q1 合入后新 main 的 wave3 面须在 Q6 合入刀重跑，本轮 rc=0 不预支 |

### turn.ts 同行协调面逐项登记（对现 main `turn.ts` blob `69b9f8c`，98 行）

现 main 形状：`GenerationTurnInput` 尾为 `tools?`（:40），`runGenerationTurn` 中 `const tools`（:46）、`thinkingLevel:"off"`（:67）、config 字面量无 `prepareNextTurn`（:75–85）。

| # | 协调点 | Q1 候选 | Q4 | Q5（seg1a 实测） | Q6 | 处置口径（合入刀） |
|---|---|---|---|---|---|---|
| T1 | `GenerationTurnInput` 尾插入同一点（`tools?` 后加可选字段） | 加 `getTools?` | 加 `queues?/compaction?/onCompaction?` | 加 `thinkingLevel?/onThinkingLevelResolved?` | 不碰 `turn.ts`（零改动） | 文本冲突必现、语义可并存：**字段并集**，禁整文件取舍；任一单合后其余在飞分支先 rebase 再合 |
| T2 | `prepareNextTurn` 单槽位语义冲突（真冲突） | `getTools` 在时 `config.prepareNextTurn=` 做工具签名刷新并更新 `agent.state.tools` | `compaction` 在时 config 字面量内 `prepareNextTurn` 做 compaction 检查（after-tool/before-assistant） | 不设 | 不碰 | 朴素自动合并（merge-tree 树实测）：Q4 字面量值先在、Q1 随后赋值覆盖，**Q4 在环 compaction 被静默丢弃**。合入刀必须写**单一复合 `prepareNextTurn`**：同次调用先按签名刷新 tools（变则更新 `toolSignature`/`agent.state.tools`），再对刷新后 context 做 compaction 检查，返回 `{messages:压缩后, tools:刷新后}` 并触发 `onCompaction`；时序留定向用例钉住（seg3） |
| T3 | `tools` 变量形状 | `const tools`→`let tools=adaptAll(getTools??tools)`+`signatureOf` | 消费外层 `tools` 于其 prepareNextTurn 返回与 overflow-retry 的 `agentLoopContinue({tools})` | 不改 | 不碰 | T2 复合时 overflow-retry 须用刷新后 `tools` 变量；合入后回读确认仍为 `let` 单一声明，禁双声明各行其是 |
| T4 | `thinkingLevel:"off"` 同行 | 保持字面（移至 :81） | 保持字面（移至 :269） | 替换为 `thinkingResolution.resolved`（无入参恒 `off`，与 Q4 无入参口径兼容） | 不碰 | 自动合并该行已为 Q5 形（候选×Q5 树实测）；Q5 在 Q1/Q4 后合时仅核该行未被回退 |
| T5 | import 面 | 不加新 import | 加 `agentLoopContinue`、`AgentQueues`、compaction 库 4 组 | 加 `clamp/getSupportedThinkingLevels`、`ModelThinkingLevel` | 不碰 turn.ts；其 `compaction/entries.ts` 仅加 `SESSION_ENTRY_TYPES` 导出（与 Q4 消费面无同行） | import 区自动合并可并存（Q4×Q5 树无冲突标记）；合入刀清重复/未用并跑 typecheck |
| T6 | `messages` const→let（slice） | 不改 | pre-turn compaction 需 `let`+`.slice()` | 不改 | 不碰 | 归 Q4 单方面，与 T2 复合无耦合 |
| T7 | `wave3-app.tsx` 发送点连带面（turn.ts 之外） | 装配 `getGenerationTools` 传 `getTools` | 传 `queues/compaction/onCompaction` + busy/steer 改线 | wave3 选择面未落地（现仅 settings 字段+turn 入参） | 会话行导出/树动作+转录按叶投影 | wave3 为最高碰撞文件：候选×Q4 共 6 组标记、main×Q4 2 组（对 P1R）。合入序见 seg3，逐组人工并集，禁整文件 ours/theirs |


## 待填章节（续）
2-5 见后段。
