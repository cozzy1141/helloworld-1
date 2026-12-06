# OA-GAP-Q1 合入预演（mergeprep，分支-only）· seg0 骨架

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 预备分支（仅此一支，禁写 `main`）：`mergeprep/oa-gapq1-20261206`（自最新 `main` 起，upstream 已解除，push 一律显式 refspec）
- 对象：Q1 实施 `feat/oa-gap-q1-20261206 @ 5e406bfe036166de5557df0b0e0c4ac2f3304693`（源终判 `OA-GAP-Q1-DONE`，报告 `reports/oa-gap-q1-20261206.md`）
- 复验锚：`verify/oa-gap-q1-20261206 @ bcbc5f2bd30919a7bb6207404c869f9cb5d3f7a4`（终判 `OA-GAPQ1-VERIFY-PASS`；任务书口径 3706 `OA-GAPQ1-PASS`）——定向 9/9、全局搜索 12/12 且零改动、双侧全量 641/640/0/1 vs 基线 `c0b5e22` 634/633/0/1 对称差 0、浏览器真回合 PASS、typecheck/build PASS。本预演不重做复验，只做合入前变基与对账。
- 约束：Gate0 后把源有效提交重放到最新 `main`；`merge-tree` 预演；冲突清单；双侧全量对账（同跑器、同 Node、两侧独立 OUT）；合入刀提示词成稿（供后续合入刀直接执行，本刀不合入、不部署）；终判 marker 只在终稿按实测落位。

## Gate0（失败即停）

| 项 | 实测 |
|---|---|
| `git ls-remote https://github.com/stickland1101/one-agent.git HEAD refs/heads/main refs/heads/feat/oa-gap-q1-20261206 refs/heads/verify/oa-gap-q1-20261206 refs/heads/verify/oa-gapq1-20261206 refs/heads/mergeprep/oa-gapq1-20261206` | rc=0；`HEAD`=`refs/heads/main`=`cbf8b43d4d89d7f351197ee6c44913e4a10483d5`；源=`5e406bfe036166de5557df0b0e0c4ac2f3304693`；复验=`bcbc5f2bd30919a7bb6207404c869f9cb5d3f7a4`（`verify/oa-gapq1-20261206= dfa2a2b…` 为 seg0 骨架支，非终判支）；目标 `mergeprep/oa-gapq1-20261206` 无回读行（不存在） |
| 凭据（只报元信息，不输出值） | `~/.config/git/credentials` mode=600、size=397，sha256 前缀 `c543bdee`（与既往 lane 指纹同）；`credential.helper=store` |
| 工具链 | git 2.43.0 / Node v22.23.4 / npm 10.8.2 / tsc 5.9.3 |
| 远端口径 | `git remote -v` 的 `origin` fetch/push 均 = `https://github.com/stickland1101/one-agent.git`，与任务书显式远端一致；未从租约文件推断 |
| 源与 main 关系 | `merge-base(main, feat) = c0b5e223f5fa41a1e32bd139f5027963d6808572`（Q1 同步点）；`rev-list --left-right --count main...feat = 28 / 6`（main 已前进 28 步：dark-residual + P1R 合入面；feat 6 提交含 1 次同步合并 `b847a3f`） |
| 依赖面 | `package.json` blob `16f0a6f4…`、`package-lock.json` blob `7571b61f…`、全量跑器 blob `89f1d5e7…`：main / feat / `c0b5e22` 三侧逐字节一致 → 双侧共用同一 `node_modules` 软链（不入仓），无需各侧 `npm ci` 改写锁面 |
| 树（基线冻结） | main `cbf8b43…` 树 `e23278c73938dd8240b94e4479e7c1062867a1fc`；feat `5e406bf…` 树 `51a844dc88ef01999f8944dc1fbb051a1fd90e44`；基点 `c0b5e22…` 树 `a20c38f53468ace8488bfe5cf08c186cda5b1190` |
| merge-tree 初演 | `git merge-tree --write-tree --name-only origin/main origin/feat/oa-gap-q1-20261206` → **rc=0**，结果树 `831a1a175c3ea8f88d2a388699290360c466e649`，无冲突文件行（正式清单与逐提交变基在 seg1 登记） |
| 取仓落点 | 本克隆独立 worktree `/work/oa-gapq1-mp-20261206/cand`（本分支）+ 对账时 main 侧 detached worktree；`upstream` 已解除 |

## 执行计划与硬门

1. seg0 骨架提交并 push 目标分支（自证起点）。
2. 变基预演：以 `origin/main` 为新基，逐提交重放 Q1 有效提交 `fdab070 9e46ab0 3e9bc25 68ca148 5e406bf`（`b847a3f` 为同步合并提交，其 main 侧内容已在新基祖先链内，rebase 时按 `--onto` 语义跳过并单独登记）；任一冲突即停、逐 hunk 人工处置登记，不静默 ours/theirs、不整文件取舍。
3. 等价性：重放后候选树与 merge-tree 结果树 `831a1a1…` 对比，除本预备报告外应逐字节一致；不一致即停。
4. 冲突清单：main 侧改动 × Q1 改动文件交集（预期唯一交叠 `src/app/wave3-app.tsx`）、逐提交冲突实测、与在飞分支的交叉面（显式 `--merge-base=main` 预演）。
5. 双侧对账：两侧 `npm run typecheck:app` rc=0；候选侧定向 `tests/run_oa_gap_q1_generation_tools.sh`（9/9 口径）；双侧全量 `tests/run_oa_wave3_full_suite.sh` 同跑器同 Node、隔离 OUT，逐名对账失败集 / skip 集 / 测试名集对称差。
6. 终稿：合入刀提示词成稿（可直接委派合入刀执行：Gate0 → merge-tree 复核 → 合入 → 合入后回读/门禁 → 回滚路径）、回滚点冻结；按实测落 `OA-GAPQ1-MERGEPREP-DONE` 或 `-PARTIAL`，并回读远端三值（main 未被本刀写入）。

## 回滚点（预冻结）

| 点 | 值 |
|---|---|
| main（基线，禁写） | `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`，树 `e23278c73938dd8240b94e4479e7c1062867a1fc` |
| 源尖（feat） | `5e406bfe036166de5557df0b0e0c4ac2f3304693`，树 `51a844dc88ef01999f8944dc1fbb051a1fd90e44` |
| merge-tree 预演树 | `831a1a175c3ea8f88d2a388699290360c466e649` |
| 候选重放失败处置 | `git cherry-pick --abort` / `git rebase --abort` 回 seg0；预备分支废弃时删远端目标分支即可，对 main 零影响 |

（seg0 骨架；seg1 变基预演与冲突清单见下。）

## seg1 · 变基预演（逐提交重放）+ 冲突清单

### 1.1 重放方法与结果（实测，零冲突）

以最新 `main@cbf8b43…` 为新基，在 seg0 提交 `9a46157` 之上逐提交 cherry-pick Q1 有效提交（等价于 `git rebase --onto origin/main c0b5e22…` 的线性重放；`b847a3f` 同步合并提交不重放——其 main 侧内容已在新基祖先链内，单独登记于下）：

| # | 源提交 | 重放后 | rc | 冲突 |
|---|---|---|---|---|
| 1 | `fdab070` seg0 骨架（仅 Q1 报告） | `a87dd4a` | 0 | ∅ |
| 2 | `9e46ab0` seg0-relay（仅 Q1 报告） | `4653c1f` | 0 | ∅ |
| 3 | `3e9bc25` seg1 feat（代码+测试 6 文件，+613/−10） | `e05c9ca` | 0 | ∅（`src/app/wave3-app.tsx` Auto-merging 自动合入，无冲突标记） |
| 4 | `68ca148` seg-sync 文档（仅 Q1 报告） | `63f295b` | 0 | ∅ |
| 5 | `5e406bf` seg-final 文档（仅 Q1 报告） | `34f1cc4` | 0 | ∅ |

- 跳过项登记：`b847a3f` 为 `Merge origin/main (c0b5e22) into feat` 的同步合并提交；新基 `cbf8b43` 的祖先链已包含 `c0b5e22` 及其后全部 main 提交，`--onto` 语义下该合并提交无独立 patch 可重放，不构成缺失面（等价性由 §1.2 逐 blob 复核闭环）。
- 全程无 `--abort`、无手工改码、无 ours/theirs 取舍；每步 `git status` 干净。

### 1.2 等价性（逐 blob 复核）

| 对照 | 实测 |
|---|---|
| 重放后 HEAD 树（`34f1cc4`，本 seg1 文档提交前） vs merge-tree 结果树 `831a1a1…` | `git diff 831a1a1 HEAD` = **仅** `reports/oa-gapq1-mergeprep-20261206.md`（本预备 seg0 报告 42 行）；其余逐字节一致。合入刀口径（终稿 §3 定版）：合并对象为本预备分支终稿 HEAD，预测树由合入时 `merge-tree(当时main, 终稿HEAD)` 实测登记，且该结果树与 `831a1a1…` 的差**只能是本预备报告一文件**（不写终稿静态树 hash，避免文档提交自指） |
| 非 wave3 的 Q1 文件（`generationTools.ts`、`turn.ts`、Q1 测试、i1 测试、运行器、Q1 报告） | feat / HEAD / merge-tree 三侧 blob **逐一相同**（如 `turn.ts=7228ff0b…`、`generationTools.ts=7732b357…`） |
| `src/app/wave3-app.tsx` | HEAD blob `a6e661c2…` = merge-tree blob `a6e661c2…`；vs feat 仅差 main 侧 7 个 subagentUsage hunk，vs main 仅差 Q1 5 个 hunk（§1.3），双侧改动完整并存 |
| HEAD vs `origin/main` 总 diff | 8 文件 +716/−10 = Q1 原 7 文件（+674/−10）+ 本预备报告；与 feat vs `c0b5e22` 的文件集/增删行完全吻合（wave3 行数受 main 侧插入位移影响仅在上下文，不增删 Q1 行） |
| 合并后符号并存（结果树 wave3） | Q1 侧 `assembleGenerationTools`/`withTaskToolGuide`/`getGenerationTools`/`getTools` 与 main 侧 `recordSubagentUsage`/`attachSubagentUsageRecorder`/`subagentRunFromResult`/`__piSub` 全部在册（计数见证据 `seg1-equivalence.txt`） |

### 1.3 冲突清单（main × Q1，本刀合入面）

**结论：冲突文件 0、冲突 hunk 0。** `git merge-tree --write-tree --name-only origin/main origin/feat/oa-gap-q1-20261206` rc=0、结果树 `831a1a1…`，结果树冲突标记（`^<<<<<<<`/`^>>>>>>>`）扫描 0 命中；逐提交重放同样全程 rc=0。

文件交集（`c0b5e22` 基点后双侧改动集）仅 1 文件：

| 文件 | main 侧（基点后） | Q1 侧 | 判定 |
|---|---|---|---|
| `src/app/wave3-app.tsx` | 7 hunk：subagentUsage import、`Wave3AppOptions.subagentRuntime`、services 的 `recordSubagentUsage/subagentRuntimeAttached`、create 时 sink 接线、返回对象两字段、`subagentFallbackSeq`、tool_execution_end 的 subagent 记账块 | 8 hunk：generationTools import、services 接口 `generationTools` getter 注释+行、`getGenerationTools(sessionId?)`、create 时 `baseGenerationTools/getGenerationTools`、返回对象 getter、`runGenerationTurn` 调用点装配（`turnTools/guidedSystemPrompt/turnPriorWithGuide/tools/getTools`） | **hunk 不相交**：最近邻为返回对象处 main 插在基点 289 行后、Q1 改基点 294 行，相隔 `systemPrompt/runCommand/toolLoop/settingsMigration` 四行上下文，文本自动合并且语义并存（结果树已核：两字段与 getter 同在，见证据） |
| `src/agent/generationTools.ts`（新增）、`src/agent/turn.ts`、Q1 测试/运行器、Q1 报告 | main 侧零改动 | Q1 新增/修改 | 无交集 |
| main 侧其余改动（`src/index.js`、`src/providers/subagentUsage.ts`、dark 测试、legacy bundle、p1r 证据等） | — | Q1 零改动 | 无交集 |

### 1.4 交叉面（与在飞分支，本刀不处置、登记给合入顺序）

以候选 HEAD 与下列在飞分支做 `merge-tree` 预演（auto base 及 `--merge-base=origin/main` 显式基两口径）：

| 在飞分支 | tip | 与候选预演 | 登记 |
|---|---|---|---|
| `feat/oa-gap-q3-20261206` | `ec6fe00` | **rc=1，`src/app/wave3-app.tsx` 内容冲突**（两口径同） | 真实语义交叠：Q3 把静态 `generationTools=[execute,…fileTools]` 并给 services 加 `fileTools/vfs*` 字段，Q1 改为实时 getter + `assembleGenerationTools`；且 Q3 改发送点 `beforeToolCall`（approval skip）与 Q1 同一调用点相邻。**Q1 先合**；Q3 后合刀须先 rebase 到含 Q1 的新 main，并把 fileTools 并入动态装配（base 或 `getGenerationTools`），禁整文件取舍 |
| `feat/oa-gap-q4-20261206`（含其 verify 支 `80af6d5`，同源代码面） | `d6abab6` | **rc=1，`src/agent/turn.ts` + `src/app/wave3-app.tsx` 内容冲突** | 真实语义交叠：Q4 在 `runGenerationTurn` 内做 compaction/steering 编排（含 `prepareNextTurn`）与 Q1 的 `getTools` 动态刷新（同设 `prepareNextTurn`）同区；wave3 发送点亦相邻。**Q1 先合**；Q4 后合刀须单例 `prepareNextTurn` 复合两职责（工具刷新签名比较 + Q4 上下文手术），禁静默覆盖其一 |
| `merge/oa-stopretry-mergeprep-20261206` | `d452394` | 朴素三方 rc=1（`wave3-app.tsx`，旧基 `274d9e0` 所致）；`--merge-base=main` 口径 **rc=0** | 非 Q1 引入：stopretry 先 rebase 到当前 main 后与 Q1 hunk 不相交；顺序上 stopretry 在 Q1 之后合入亦可，仍须先 rebase |
| `feat/oa-gap-q2-20261206` / `q5` / `q6` | `0215c67` / `f618255` / `43946d3` | rc=0（Q2 触 wave3 但 hunk 不交；Q5/Q6 与 Q1 文件集不交） | 顺序任意；合入前仍以当时 main 重跑 merge-tree |

（seg1 完成；seg2 双侧对账见下。）

## seg1-relay / seg2-relay（会话迁移续推检查点）

- 两次网关迁移使执行端工作树与证据目录随旧租约消失（`PI_SESSION_ID=01a24929…` 同会话、后端同为 `gptload/stealth/tinsel-alpha` 环境回读）；远端已推检查点不受影响，本 lane 以远端为准续推、不重做 seg0/seg1。
- relay 复核（每段实测）：凭据由本机 `/work/credstage/.git-credentials` 恢复至 `~/.config/git/credentials`（mode=600、size=397、sha256 前缀 `c543bdee`，与 seg0 指纹同，值未输出）→ 显式远端 `ls-remote` rc=0：`main=cbf8b43…`（无漂移）、`feat=5e406bf…`、`mergeprep/oa-gapq1-20261206=c8327ef…`（= seg1 文档头）。重建取仓为 `--filter=tree:0 --no-checkout` 定向克隆 + cand/main-wt 双工作树；`merge-tree(main × feat)` 复现 `831a1a1…`、rc=0，`diff 831a1a1 HEAD` 仍仅本报告一文件。
- seg2 在本 relay 段重跑（前租约 typecheck/定向结果随日志丢失不引用；全量套件前租约从未跑完）：同一跑器 `tests/run_oa_wave3_full_suite.sh`、同一 Node v22.23.4、同锁 `npm ci --ignore-scripts` 后共用 `node_modules` 软链，双侧隔离 OUT `/tmp/oa-gapq1-mp-full-{main,cand}-r2`，结果登记于下、终稿回填完整对账。

（seg2-relay 检查点；双侧计数与对称差见段末更新。）

## seg2 · 双侧全量对账（终段实测）

| 项 | main `cbf8b43…` | 候选（rebased，HEAD 含本报告 docs 提交，代码面 = `34f1cc4`） |
|---|---|---|
| `npm run typecheck:app` | **rc=0**（0 诊断） | **rc=0**（0 诊断） |
| 定向 `tests/run_oa_gap_q1_generation_tools.sh` | —（该文件为 Q1 新增，main 侧无此面） | **9/9 PASS，rc=0**（assemble 序/去重、指南幂等、服务级实时加入+写门、注册表移除、真实三工具回合、回合中 `prime_mcp` 动态刷新、审批拒绝不落账 + i1 两例，与复验定向逐名一致） |
| 全量 `tests/run_oa_wave3_full_suite.sh` | **645 / 643 / 1 / 1**（唯一 fail 见下 flake 处置） | **652 / 651 / 0 / 1** |

### 2.1 双侧全量计数与失败集对账（逐名）

- 方法：同跑器（两侧 blob `89f1d5e7…` 同一）、同 Node v22.23.4、同锁依赖、两侧独立 OUT、顺序实跑（main 1156s、cand 496s；执行机多 lane 并发、load 一度≈20）。日志 sha256 前缀：main `9c5c1aaed5d8113b`（155031 B）、cand `03b06ed7d3d737ff`（154776 B）；逐名摘要入仓 `reports/oa-gapq1-mergeprep-20261206-evidence/full-suite-summary.txt`。
- 计数：main **645/643/1/1**，cand **652/651/0/1**；差 +7 tests/+8 pass 由下两项构成：Q1 新增 7 例全 PASS + OBS-1 在 cand 侧 PASS 而主侧 flake（见下）。自洽性 tests=pass+fail+skipped 双侧成立。
- `only_cand`（8 名）：Q1 七例（assemble 序/去重、指南幂等、服务级实时加入+写门、注册表移除、真实三工具回合、回合中动态刷新、审批拒绝不落账）+ `OBS-1: a successful retry clears the failure banner within ≤1.8s`。`only_main` = **∅**。
- 原始失败集对称差 = {OBS-1}（仅主侧）。**flake 处置（实测）**：主侧全量中该用例延迟 2065ms 超 1800ms 上限（时序敏感用例遇 load≈20）；候选侧全量同名 PASS；事后以双侧已编译产物隔离重跑 `oa_obs12_retry_banner.test.js`：main 侧 **2/2 PASS**、cand 侧 **2/2 PASS**（OBS-1 本体延迟 215ms/263ms）。Q1 对该面零触（diff 文件集无 retry/banner 相关面）。→ 定性为高负载时序 flake，**有效失败集对称差 = ∅，无 Q1 引入回归**；合入刀第 6 步复跑全量时若此用例再红，先隔离重跑定性再判，不得直接判合入失败、亦不得无据放行。
- skip 集：双侧同名同 1 项 `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`，对称差 ∅。
- 全局搜索面：cand vs `c0b5e22` 的 `GlobalSearch.tsx`/`globalSearch.ts`/`global_search.test.ts` 仍零 diff（seg1 文件集复核），裁决③保持；全量内含 `global_search` 测试双侧 PASS。

### 2.2 构建入口回读（未部署、产物不入仓）

| 侧 | `npm run build:wave3` | 入口 | 字节 | sha256 前缀 |
|---|---|---|---|---|
| main `cbf8b43` | rc=0 | `wave3-app-Dijh9RIt.js` | 1053776 | `8160499f6319dd76` |
| cand（rebased） | rc=0 | `wave3-app-C2Qllj32.js` | 1059567 | `2890fe238d2b863a` |

- cand bundle grep：`create_task`×3、`list_tasks`×2、`update_task`×2、`complete_task`×4、`Goal ledger: for multi-step work`×1、`recordSubagentUsage`×2、`__piSub`×3、`全局搜索`×3、大写 `PLAN` 0 命中 → Q1 动态装配与 main 侧 subagent 记账在同一产物并存。
- 双侧构建产物（untracked `public/assets/wave3-app-*.js`）已清理，工作树除本报告/证据外干净；未构建/未推送任何 Docker 镜像，未部署，未写 `main`。

## seg3 · 合入顺序、冲突处理口径与合入刀提示词成稿（终稿）

### 3.1 预演结论（全部为实测）

| 门 | 结果 |
|---|---|
| 变基预演（源 5 有效提交 → main `cbf8b43`） | **DONE**：5/5 rc=0，零冲突、零手工改码（seg1） |
| `merge-tree(main × feat)` | **rc=0**，结果树 `831a1a175c3ea8f88d2a388699290360c466e649`，冲突文件 0 |
| 等价性 | 重放 HEAD 与 `831a1a1` 仅差本预备报告；非 wave3 Q1 文件 feat/cand/merge-tree 三侧 blob 一致 |
| 冲突清单（main × Q1） | **0 文件 / 0 hunk**：唯一交叠 `src/app/wave3-app.tsx` 双侧 hunk 不相交（最近邻相隔 4 行上下文，自动合并且语义并存） |
| 双侧 typecheck | main rc=0 / cand rc=0（各 0 诊断） |
| 定向（cand） | Q1 9/9 PASS（本 relay 复跑，与复验逐名一致） |
| 双侧全量 | main 645/643/1/1 vs cand 652/651/0/1；原始失败对称差 {OBS-1 主侧时序 flake}，双侧隔离重跑均 PASS → 有效对称差 ∅；skip 同名同 1；`only_main=∅`，`only_cand`= Q1 七例 + OBS-1 |
| 构建入口 | main `Dijh9RIt`(8160499f…) / cand `C2Qllj32`(2890fe23…)，双 rc=0，产物未入仓 |
| 源复验锚 | `OA-GAPQ1-VERIFY-PASS`（3706 `OA-GAPQ1-PASS`）：定向/全量/浏览器/typecheck/build 全 PASS，本预演两轮（seg1 原租约 + relay 复核）未推翻其结论 |

合入预测（main 仍 `cbf8b43` 时）：以本预备分支终稿 HEAD 为合并对象，则结果树对 `831a1a175c3ea8f88d2a388699290360c466e649` 的 diff 只能是 `reports/oa-gapq1-mergeprep-20261206.md`（+ 本证据摘要文件）一/两文件，不得出现第三文件；合入刀执行时以实时 `merge-tree` 复核登记，不依赖本文静态终稿树 hash（避免文档自指）。

### 3.2 合入顺序（建议，Q1 先合）

1. **Q1 先合**（本刀对象，零冲突）：合入刀全文见 §3.3。
2. **Q3 后合**（`feat/oa-gap-q3-20261206@ec6fe00`）：必须先 rebase 到含 Q1 的新 main，再按 hunk 语义合并——把 Q3 fileTools 并入 Q1 动态装配（`baseGenerationTools` 或 `assembleGenerationTools` 的 base 集），保留 `services.fileTools/vfs/vfsKind/vfsReadOnly/releaseVfsLease` 字段与发送点 approval-skip（`skipTool`）语义；与 Q1 的静态 `generationTools` 行冲突处禁整文件 ours/theirs。
3. **Q4 后合**（`feat/oa-gap-q4-20261206@d6abab6`）：必须先 rebase；`runGenerationTurn` 的 `prepareNextTurn` 必须复合为单例——先 Q1 工具签名刷新（变化才替换 context tools）、再 Q4 compaction/steering 上下文手术，禁静默覆盖任一职责；wave3 发送点相邻 hunk 并存保留。
4. **stopretry-mergeprep 后合**：必须先 rebase 到当时 main（旧基 `274d9e0` 朴素三方对 wave3 是基线假冲突）；与 Q1 以 main 为基预演 rc=0。
5. **Q2/Q5/Q6**：与 Q1 预演 rc=0，顺序任意；每刀合入前仍以当时 main 重跑 `merge-tree`，本文结论只对 `cbf8b43` 有效。

### 3.3 合入刀提示词（成稿，下一刀可直接委派执行）

```text
one-agent GAP Q1 合入刀。显式远端 https://github.com/stickland1101/one-agent.git（不要从租约文件推断远端）。对象：mergeprep/oa-gapq1-20261206 终稿 HEAD（内含 Q1 五个有效提交重放到 main cbf8b43 之上 + mergeprep 报告/证据；源 feat/oa-gap-q1-20261206@5e406bfe036166de5557df0b0e0c4ac2f3304693，终判 OA-GAP-Q1-DONE；复验 verify/oa-gap-q1-20261206@bcbc5f2bd30919a7bb6207404c869f9cb5d3f7a4，OA-GAPQ1-VERIFY-PASS / 3706 OA-GAPQ1-PASS）。禁编造：每步先实测再行动，任一硬门不符即停手并落 -PARTIAL，禁带病推送。

Gate0：~/.config/git/credentials 只报元信息（mode/size/sha256 前缀，值不输出）→ git ls-remote 显式远端 HEAD/main/mergeprep/feat 四值 rc=0 并实测回读。main 当前值以本步回读为准，不得沿用任务书旧 sha。若 main 已前进到 cbf8b43 之后：先跑 git merge-tree --write-tree --name-only <新main> <mergeprep终稿HEAD>，必须 rc=0，且结果树与终稿 HEAD 的 diff 只能是新 main 自 cbf8b43 后的新增文件（逐名向用户解释）；有冲突即停，按 hunk 双侧并存处置并登记，禁 -X ours/theirs、禁整文件取舍、禁静默 squash。

合入（独立工作树执行，禁在他人脏工作树上操作；本刀分支 mergeprep 本身不得再改代码面）：从回读 main 切本地合入分支，git merge --no-ff <mergeprep终稿HEAD> -m "Merge branch 'mergeprep/oa-gapq1-20261206' into main (OA-GAPQ1-MERGE, GAP Q1 dynamic generation tools)"。合入树核对：若 main 仍为 cbf8b43d4d89d7f351197ee6c44913e4a10483d5，结果树对 831a1a175c3ea8f88d2a388699290360c466e649 的 diff 只能是 reports/oa-gapq1-mergeprep-20261206.md 与 reports/oa-gapq1-mergeprep-20261206-evidence/full-suite-summary.txt，出现第三文件即停手回滚排查。禁止 --squash（会丢重放提交边界与证据链）。

合入后门禁（合入树上实跑）：npm ci --ignore-scripts → npm run typecheck:app 须 rc=0 → bash tests/run_oa_gap_q1_generation_tools.sh 须 9/9 → OUT=<隔离目录> bash tests/run_oa_wave3_full_suite.sh 须与 mergeprep seg2 候选侧 652/651/0/1 逐数一致（失败集 ∅、skip 为 A4 R-c [BLOCKED-CODEKNIFE] 同名 1 项）；唯一例外处置：若 OBS-1（banner ≤1.8s 时序用例）单点红，先以该侧编译产物隔离重跑 oa_obs12_retry_banner.test.js 定性，隔离 PASS 则记 flake 放行、隔离 FAIL 才判门禁失败 → npm run build:wave3 入口须为 wave3-app-C2Qllj32.js（1059567 B，sha256 前缀 2890fe238d2b863a；不一致先查 Node/锁再议），grep 回读 create_task/list_tasks/Goal ledger 指引串在册、大写 PLAN 0、recordSubagentUsage 在册；构建产物不入仓，清理 untracked 后 git status 干净。任一硬门不符：未推送则 reset --hard 回合入前 main，已推送则 git revert -m 1 <merge-commit>，并写清根因。

推送与收尾：普通 push（禁 force）→ ls-remote 三值回读（main=合入新头，mergeprep/feat 两源头未被改写）→ 在 main 上追加一条合入收尾 docs 提交（记录 merge commit、结果树、新 main 头、上述门禁计数、回滚点）→ 再 push 并 ls-remote 回读终值。禁部署；部署与线上回读另刀（授权后按第 6 步清单执行）。工具调用走结构化通道，凭据值全程不输出、不落盘、未入报告。
```

### 3.4 合入后第 6 步复验清单（发布门；本 lane 未执行）

1. 远端回读：`refs/heads/main` = 合入新头；树与合入树一致（见 §3.3 核对口径）。
2. 类型/定向/全量：typecheck rc=0；定向 9/9；全量 **652/651/0/1**（OBS-1 时序 flake 处置同 §3.3）；skip 同名 1 项；Q1 七例在列。
3. 构建同源：入口 `wave3-app-C2Qllj32.js`（1059567 B，sha256 前缀 `2890fe238d2b863a`）；与部署面不一致先查锁/Node 再谈部署。
4. 线上真机（需部署授权，本 lane 不做）：部署后回读线上入口切换；agent-browser 真回合经 ask 审批门跑 `create_task`→`list_tasks`（工具面含任务四工具+execute+MCP 当前工具）、终文上屏、console/errors 0、network 全 2xx、大写 `PLAN` 入口不存在、全局搜索按钮仍在、全局搜索三文件对 `c0b5e22` 零 diff（裁决③）。

### 3.5 回滚点

| 点 | 值 |
|---|---|
| main（基线，本刀未写） | `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`，树 `e23278c73938dd8240b94e4479e7c1062867a1fc` |
| feat 源尖 | `5e406bfe036166de5557df0b0e0c4ac2f3304693`，树 `51a844dc88ef01999f8944dc1fbb051a1fd90e44` |
| merge-tree 预演树 | `831a1a175c3ea8f88d2a388699290360c466e649` |
| 预备分支终稿 HEAD | 以合入刀 Gate0 的 `ls-remote` 实测为准（本文不写静态 hash，避免自指） |
| 合入后回滚 | `git revert -m 1 <merge-commit>`（保历史）；未推送时 `git reset --hard <回合入前main>`；删除预备分支对 main 零影响 |

### 3.6 结论

| 项 | 判定 | 依据 |
|---|---|---|
| Gate0（显式远端、禁写 main） | **PASS** | ls-remote rc=0（relays 复测同值）；main 全程 `cbf8b43…` 未被本刀写入，终值回读见提交后自证 |
| 变基预演到最新 main | **DONE** | 5/5 rc=0 零冲突；等价性逐 blob 闭环（seg1 + 两次 relay 复核） |
| 冲突清单 | **DONE** | main×Q1：0 文件/0 hunk；交叉面 Q3/Q4 真实语义交叠与 stopretry 假冲突已登记处置口径 |
| 双侧对账 | **PASS** | typecheck 0/0；定向 9/9；全量 645/643/1/1 vs 652/651/0/1，有效失败对称差 ∅（OBS-1 高负载时序 flake 已双侧隔离重跑定性） |
| 构建回读 | **PASS** | 双 rc=0；cand 入口 `C2Qllj32` 指引串在册、PLAN 0、产物未入仓 |
| 合入刀提示词成稿 | **DONE** | §3.3 可直接委派执行，含 Gate0/合入树核对/门禁/回滚/推送回读闭环 |
| 合入、部署、线上真机 | **未执行（本刀禁做）** | 按任务书只做合入准备；留合入刀与第 6 步 |

- 本 lane 只推 `mergeprep/oa-gapq1-20261206`；**未写 main、未部署**、未本地打包 Docker 镜像（构建仅本地 `build:wave3` 回读且产物已清理）；凭据值全程未输出、未落盘、未入报告。
- 落点：后端 `PI_PROVIDER=gptload` / `PI_MODEL=stealth/tinsel-alpha`（env 回读）；会话两次网关迁移后均以远端 `c8327ef` 检查点续推、无重做。
- 终判：**OA-GAPQ1-MERGEPREP-DONE**

## 终稿后续回读附记（seg-final push 后实测）

- 终稿提交 `d06d404` 推送后 `ls-remote` 回读：`mergeprep/oa-gapq1-20261206=d06d4047a0f8165efefa67bc6de343eba659e52a`、`feat/oa-gap-q1-20261206=5e406bf…` 未变；`main` 已被他方推进至 `36fbfbff9fd19f65ad533ed28902da3ddf14bb00`（vault-obs1 closeout 合入：`Merge branch 'merge/oa-vault-obs1-20261206' into main (OA-VAULT-MERGE … onto cbf8b43)`，树 `a8587321…`）——**非本刀写入**，本刀对 main 零写、零 force。
- 漂移影响核查（实测）：新 main 相对 `cbf8b43` 共 19 文件、+641 行，全部为 `reports/**` 报告与截图证据（`src/tests/scripts/public/worker` 代码面 **0 文件**）；与 Q1 文件集交集 ∅。`git merge-tree --write-tree --name-only origin/main(36fbfbf) HEAD(d06d404)` → **rc=0**，结果树 `842aac73b1f2e46cee5f8855595e3d2771a88f73`；结果树 vs `831a1a1…` 的 diff = 19 个 vault 报告/截图文件 + 本预备报告与证据摘要，代码/测试面逐字节不变。→ 本文对 `cbf8b43` 的全部结论（变基、冲突清单、双侧计数、构建入口）在新 main 上原样成立；合入刀仍须在 Gate0 以当时 main 重跑 merge-tree（§3.3 漂移条款），预期结果树即 `842aac7…`（若 main 再前进则按 knock-on 文件逐名解释）。
- 本附记提交后 HEAD 再次前移，合入刀以其实测 `ls-remote` 终值为准（本文不写自指 hash）。

终判：**OA-GAPQ1-MERGEPREP-DONE**
