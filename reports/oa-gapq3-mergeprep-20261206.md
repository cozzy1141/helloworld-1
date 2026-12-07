# one-agent GAP Q3 合入准备（mergeprep，分支-only）— 2026-12-06/07

> 本文件为预备分支 `prep/oa-gapq3-merge-20261206` 的 mergeprep 报告（seg0–seg3 终稿）。
> 远端显式：`https://github.com/stickland1101/one-agent.git`。本刀不合入、不部署、不写 `main`。

## Gate0 基线（2026-12-06 实测，ls-remote rc=0）

| 项 | 值 |
|---|---|
| `main`（预备锚） | `cc15983664ff16bc881718d12402bb057d8e3e81`，树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2` |
| 源尖（feat） | `ec6fe005946ec900ed6519175c2566c28f55ed83`，树 `730ea388d41fd427cfee1d75821045889dbff454` |
| 复验锚（verify） | `dfc396d4b7ada7f0baf827ddb9555cc78918102d`，树 `30b4f09a9556486f66fe5f1971f5f66156500d43` |
| 基点 | `c0b5e223f5fa41a1e32bd139f5027963d6808572`（feat 分叉点） |
| 计数 | `rev-list --left-right --count main...feat = 57 / 6`；`main...verify = 57 / 8` |
| 凭据元信息 | `~/.config/git/credentials` mode=600 size=397 sha256 前缀 `c543bdee`，helper=store（只报元信息） |
| 工具链 | git 2.43.0 / Node v22.23.4 / npm 10.8.2；2 核 |
| 依赖面 | `package.json` blob `16f0a6f4…`、`package-lock.json` `7571b61f…`、跑器 `tests/run_oa_wave3_full_suite.sh` blob `89f1d5e7…` 在 main/`c0b5e22`/feat 三侧逐字节一致 |

## 计划（seg0 登记）

1. **seg1**：以 `main@cc15983` 为基逐提交重放 Q3 五个有效提交（`9dc2f8e a70cdc7 8f523a7 c01e72c ec6fe00`），跳过同步合并提交 `24a2975`（其内容已在 main 祖先链）；冲突逐 hunk 语义处置并登记。
2. **seg2**：双侧对账（同跑器、同 Node、隔离 `OUT`）：定向 13/13 + wave1d 40/40、双侧 `typecheck:app`、双侧全量对称差、`build:wave3` 入口回读。
3. **seg3**：交叉面登记（Q2 在飞、Q4/Q5/Q6）、合入刀任务书、终判 marker。
4. 合入串行位：Q1（已合 `cc15983`）→ Q2（在飞）→ **Q3（本刀）** → Q4 → Q5 → Q6。

## seg1 · 变基预演（逐提交重放）+ 冲突处置 + 冲突清单 + 交叉面

### 1.0 relay 注记（多次会话迁移，磁盘现状为准）

- 本 lane 多次网关迁移、执行端工作树随旧租约丢失；远端已推检查点不受影响，以远端为准重建本地 worktree 续推，不重做 Gate0/seg0。链条：seg0 `f04f9c2`（已推）→ 首端 seg1 重放（树 `c7798d0d…`）→ 迁移后第二端以远端 `f04f9c2` 重建并逐字重放 seg1（同解决编辑，树复算一致 `c7798d0d73c80464c88ad9d49e5d945f5e4e1f33`）推 `588b121` → 测试适配 `5a56ecc`（已推）→ 证据摘要 `97cb606`（已推）→ 第三次迁移后以远端 `97cb606` 重建，seg2/seg3 在本端复跑确认（见 §3.0/§3.1）。各端 `main` 回读无漂移（至 `cc15983`；末段漂移至 `076c8088` 见 §3.0）。落点后端 `gptload` / `baidu/ernie-5.5-flash-preview:free`（env 回读）。

### 1.1 重放方法与结果（实测，1 冲突提交 / 3 hunk 已处置）

以最新 `main@cc15983…` 为新基（seg0 提交 `f04f9c2` 之上），逐提交 cherry-pick Q3 五个有效提交（等价 `git rebase --onto cc15983 c0b5e22` 线性重放）：

| # | 源提交 | 重放后 | rc | 冲突 |
|---|---|---|---|---|
| 1 | `9dc2f8e` seg0 骨架（仅 Q3 报告） | `f513a25` | 0 | ∅ |
| 2 | `a70cdc7` seg1 feat（代码+测试 6 文件，源 +1360/−7） | `546fae3` | 手工处置后 0 | **`src/app/wave3-app.tsx` 内容冲突，恰 3 hunk**（与 Gate0 `merge-tree` 预测逐字一致：接口字段、base 定义、return 对象；处置见 §1.3）；其余 5 文件自动合入 |
| 3 | `8f523a7` seg2 文档（仅 Q3 报告） | `53c572b` | 0 | ∅ |
| 4 | `c01e72c` seg-relay 文档（仅 Q3 报告） | `5e2678d` | 0 | ∅ |
| 5 | `ec6fe00` seg-final fix（DiffPreview 修复 + 浏览器证据 6 文件） | `588b121` | 0 | ∅ |

- 跳过项登记：`24a2975` 为 `Merge origin/main (c0b5e22) into feat` 同步合并提交，其 main 侧内容（K9 flake 测试修复）已在新基 `cc15983` 祖先链内，`--onto` 语义下无独立 patch，不重放（等价性由 §1.2 逐 blob 复核闭环）。
- 处置纪律：无 `--abort`、无 ours/theirs、无整文件取舍；冲突仅在 `a70cdc7` 一步发生，逐 hunk 按 Q1 预备 §3.2 双侧并存处置（§1.3），每步后 `git status` 干净。重放提交 `546fae3` 统计 +1370/−13（源 +1360/−7），增量即三 hunk 处置行。
- 测试适配（resolution touch，另立提交 `5a56ecc`，不混入重放提交）：重放后先跑定向，`tests/run_oa_gap_q3_filetools.sh` 为 12/13，唯一红即测试 ④——其对 `generationTools` 的三处精确名表断言仍按 Q3 原基线（无 task 工具）书写，实测面为 `[execute, read, list, grep, find, write, edit, create_task, update_task, complete_task, list_tasks]`。适配仅改该测试三处断言与标题（base 集合语义：fileTools 在 base、优先于 Q1 task 工具；无 VFS 面 = Q1 base+task、无文件工具），适配后定向 13/13（多端复跑确认）。

### 1.2 等价性（逐 blob 复核）

| 对照 | 实测 |
|---|---|
| 重放后 HEAD 树（`588b121`，树 `c7798d0d73c80464c88ad9d49e5d945f5e4e1f33`） vs Gate0 merge-tree 结果树（`57f8003c…`，含冲突标记） | `git diff <mt树> HEAD` = **仅**本预备报告 + `wave3-app.tsx` 处置区（33 行增删面）；其余逐字节一致。合入刀口径见 §3.3 |
| Q3 的 11 个文件 | 10 个非 wave3 文件 HEAD blob 与 `ec6fe00` **逐一相同**（`fileTools.ts`、`Approval.tsx`、`DiffPreview.tsx`、Q3 测试/运行器、`diff_preview.test.tsx`、浏览器 harness/证据/报告）；唯一 DIFF 为 `src/app/wave3-app.tsx`（HEAD `16568131…` vs 源 `7b7dead0…` vs main `a6e661c2…`） |
| `wave3-app.tsx` vs `ec6fe00` | 10 个 hunk 恰为 main 侧（Q1+subagent）hunk 组：generationTools/subagentUsage imports、`subagentRuntime` 选项、services 接口、subagent sink 接线、动态装配与 return getter、fallbackSeq、tool_execution_end subagent 记账、发送点 `turnTools/getTools`。Q3 hunk 组无一丢失（自动合并区核：VFS 块在 `mcpSources` 行后、`effectiveVfs` 交 ToolLoop、发送点 `skipTool` 与 `turnTools` 并存、只读横幅、DiffPreview 真落盘 `onApply`、unmount 释放租约均在册） |
| HEAD vs `origin/main@cc15983` 总 diff（重放时点 `588b121`） | 12 文件 +2562/−16 = Q3 原 11 文件（对 `c0b5e22` 为 +2509/−10，wave3 行数受 Q1 处置增减）+ 本预备报告；叠加测试适配与证据摘要后 13 文件 +2587/−16 |
| 合并后符号并存（HEAD wave3，grep -c 行计数） | Q1 侧 `getGenerationTools`×6、`assembleGenerationTools`×3、`baseGenerationTools`×2、`turnTools`×4、`recordSubagentUsage`×5 与 Q3 侧 `fileTools`×9、`skipTool`×1、`READ_ONLY_BANNER`×2、`applyProposedFileChanges`×2 同在册；`baseGenerationTools` 定义行含 `...fileTools`（§1.3 处置核心） |

### 1.3 冲突清单（main × Q3，本刀合入面）

**结论：冲突文件 1（`src/app/wave3-app.tsx`）、冲突 hunk 3，全部已逐 hunk 处置；其余 10 个 Q3 文件与 main 零交叠。** `git merge-tree --write-tree --name-only cc15983 ec6fe00` rc=1、结果树 `57f8003c…`；逐提交重放仅 `a70cdc7` 一步冲突、区位与 merge-tree 逐字一致。

文件交集（`c0b5e22` 基点后双侧改动集）仅 1 文件：

| 文件 | main 侧（基点后，57 步含 Q1 合入 `cc15983`） | Q3 侧 | 判定与处置（实测后树） |
|---|---|---|---|
| `src/app/wave3-app.tsx` hunk-1（`Wave3Services` 接口） | Q1 动态 registry 注释 + `generationTools` 字段 + `getGenerationTools(sessionId?)` 方法行 | 静态注释 + `generationTools` 字段 + `fileTools/vfs/vfsKind/vfsReadOnly/releaseVfsLease` 五字段 | **双侧并存**：保留 Q1 注释（补「+ Q3 file tools（base 集）」）+ getter 字段语义 + `getGenerationTools` 方法，继加 Q3 五字段；`generationTools: Tool[]` 字段由 return getter 满足（同 main 口径） |
| 同文件 hunk-2（装配定义） | `baseGenerationTools = toolLoop ? [execute] : []` + `getGenerationTools` 经 `assembleGenerationTools(base/taskStore/mcp)` 实时装配 | `const generationTools = [...(toolLoop?[execute]:[]), ...fileTools]` 静态数组 | **并入动态装配（Q1 预备 §3.2 口径）**：`baseGenerationTools = [...(toolLoop ? [toolLoop.asTool()] : []), ...fileTools]`，其余 Q1 装配原样；语义：`combineTools` 首名优先，fileTools 在 base 集内优先于随后拼接的 task/MCP 源（定向 ④ 实测序 `[execute, 六文件工具, 四task工具]` 锁此序）。**禁**把 fileTools 拼到装配结果尾部或保留静态数组两套并存 |
| 同文件 hunk-3（return 对象） | `get generationTools()` getter + `getGenerationTools` | `generationTools` 静态字段 + `fileTools` + `vfs/vfsKind/vfsReadOnly/releaseVfsLease` 展开 | **双侧并存**：getter 与 `getGenerationTools` 照 main，继加 `fileTools` 与三组展开（`effectiveVfs/vfsKind/vfsLease`），两面字段无一丢失 |
| 同文件其余 hunk（Q3 的 import/`enableFileTools` 选项/VFS 三档接线块/`effectiveVfs` 交 ToolLoop/`proposedChanges` 本地数组/发送点 approval `skipTool`/只读横幅/DiffPreview 真落盘/unmount 释放） | main 同区为 Q1 发送点 `turnTools/getTools`、subagent 记账等相邻但不重叠 hunk | — | **自动合并且语义并存**：发送点实测为 `tools: turnTools`（含 base 内 fileTools）+ `getTools: () => services.getGenerationTools(...)` + Q3 `beforeToolCall(..., { skipTool })` 三者同在，无双重审批 |
| 其余 Q3 文件（`fileTools.ts`、`Approval.tsx`、`DiffPreview.tsx`、测试/harness/证据） | main 侧零改动 | Q3 新增/新增 | 无交集（blob 与源一致，§1.2） |
| main 侧其余改动（`generationTools.ts`、`turn.ts`、`subagentUsage.ts`、`src/index.js`、dark/Q1/vault 测试与报告等，共 70 文件） | — | Q3 零改动（`worker/`、`src/index.js`、`wrangler.toml` 对 main 侧 diff 仍 0 行） | 无交集 |

### 1.4 交叉面（与在飞分支，本刀不处置、登记给合入顺序）

以候选 HEAD（`588b121` 时点，含 `cc15983` 祖先）与下列在飞分支做 `merge-tree` 预演（显式 `--merge-base=cc15983` 口径）。首要项 Q2 另做以 Q2 合并提交为基的文本重放预演（下表第 1 行后段）。

| 在飞分支 | tip（登记时点回读） | 与候选预演 | 登记 |
|---|---|---|---|
| `merge/oa-gapq2-20261206`（Q2 合入刀；**本刀串行排其后**） | `e23947b`（期间 `f43815e`→`36c32b1`→`e23947b` 前进，均 docs；代码面 = 合并提交 `2ce71ce670ce9f5b5788601b523c0c84600b88a5`） | **rc=1，`src/app/wave3-app.tsx` 内容冲突**（`40d32731…`）。文本重放预演（实测）：以 `2ce71ce` 为基 cherry-pick 本预备五提交，仅 `546fae3` 一步冲突、**恰 1 hunk**（`mcpSources` 行后：Q2 侧已删旧静态 `runCommand` 定义、incoming 侧为 Q3 VFS 块 + 旧静态 `runCommand` 四行）；处置 = 保留 VFS 块、**删除 incoming 旧静态 `runCommand` 定义**、保留 Q2 路由版 `runCommand`（backends 注册后、`routeTerminalCommand` 分派、含未接入零执行语义）。处置后预演树 `8a7ad6ed0763f038ab1f8e57610f9ccbe021d0b1`（wave3 blob `bf98b275…`，两端独立复算一致），对 `2ce71ce` 的 diff 恰 Q3 的 11 文件（+2520/−16），`const runCommand` 计数 =1（仅路由版）、`baseGenerationTools` 含 `...fileTools`。预演为文本级（未在该树跑测试：其锁含 Q2 的 `quickjs-wasi`），合入刀须在含 Q2 新 main 上重跑全部门禁（§3.3）。**顺序铁律：Q2 先合进 main，本刀再以含 Q2 的新 main 为基合并/重放处置此锚点，禁先合、禁整文件取舍** |
| `feat/oa-gap-q4-20261206` | `d6abab6` | **rc=1，`src/app/wave3-app.tsx` 内容冲突** | Q4 后合：`prepareNextTurn` 单例复合（Q1 工具刷新 + Q4 上下文手术，Q1 预备 §3.2-3 口径不变）+ wave3 发送点 hunk 并存；与 Q3 的同文件交叠由 Q4 合入刀在当时的含 Q3 main 上实测处置 |
| `fix/oa-gapq5-eviction-20261206`（Q5 现行候选） | `f77a5e7` | **rc=0**（显式基口径） | 顺序任意；合入前仍以当时 main 重跑 `merge-tree`。Q5 原 feat `2af23f2` 对本候选 rc=1（旧基所致，以 fix 支为准） |
| `prep/oa-gapq6-mergeprep-20261206`（Q6 现行预备支） | `efb9fcc` | **rc=0**（显式基口径） | 顺序任意。Q6 原 feat `c0d3a27` 对本候选 rc=1（旧基所致，以 prep 支为准） |

## seg2 · 双侧对账（锚 `cc15983` 时点实测）

| 项 | main `cc15983…` | 候选（rebased，代码面 = `588b121` + 测试适配 `5a56ecc`，HEAD 含本报告/证据 docs） |
|---|---|---|
| `npm run typecheck:app` | **rc=0**（0 诊断） | **rc=0**（0 诊断） |
| 定向 `tests/run_oa_gap_q3_filetools.sh`（候选侧） | —（Q3 新增，main 无此面） | **13/13 PASS，rc=0**（含适配后 ④ 服务级装配序） |
| 定向 `tests/run_oa_wave1d_backtest.sh`（候选侧） | — | **40/40 PASS，rc=0**（含 `OA-GAPQ3-R1` 同引用数组用例） |
| 全量 `tests/run_oa_wave3_full_suite.sh` | **652 / 651 / 0 / 1**（rc=0，727s） | **666 / 665 / 0 / 1**（rc=0，1158s） |

### 2.1 双侧全量计数与失败集对账（逐名）

- 方法：同跑器（两侧 blob `89f1d5e7…` 同一）、同 Node v22.23.4、同锁依赖（候选侧 `npm ci --ignore-scripts` rc=0，主侧 detached worktree 共用其 `node_modules` 软链——三侧锁 blob 一致，§Gate0）、双侧隔离 OUT 顺序实跑；执行机 2 核、运行期 load ≈9–10。日志 sha256：main `099994fd…`（155636 B）、cand `1f56fee8…`（159718 B）；逐名摘要入仓 `reports/oa-gapq3-mergeprep-20261206-evidence/full-suite-summary.txt`（终稿已按 §3.1 新锚更新）。
- 计数：main **652/651/0/1**，cand **666/665/0/1**；差 +14 tests/+14 pass 恰为 Q3 新增 14 例（定向 13 + DiffPreview R1 回归 1）；自洽性 tests=pass+fail+skipped 双侧成立。
- 测试名集（ok+not-ok 并集）对账：`only_cand` = Q3 十四例逐名；`only_main` = **∅**。
- 失败集：双侧原始失败均为 **∅**，对称差 ∅。
- skip 集：双侧同名同 1 项 `A4 R-c [BLOCKED-CODEKNIFE]`（`# SKIP`），对称差 ∅。
- 范围负断言：cand vs `cc15983` 的 `worker/`、`src/index.js`、`wrangler.toml` diff = **0 行**；cand vs `c0b5e22` 的 `src/ui/GlobalSearch.tsx`、`src/app/globalSearch.ts` diff = **0 行**，裁决③保持。

### 2.2 构建入口回读（未部署、产物不入仓）

| 侧 | `npm run build:wave3` | 入口 | 字节 | sha256 前缀 |
|---|---|---|---|---|
| main `cc15983` | rc=0 | `wave3-app-C2Qllj32.js` | 1059567 | `2890fe238d2b863a` |
| cand（rebased） | rc=0 | `wave3-app-_bSY1fIy.js` | 1079336 | `7901c6b72b09011e` |

- main 入口 `C2Qllj32` 与 Q1/Q2 合入刀登记值逐字节一致。
- cand bundle 机读命中：六工具声明、`Search file contents by regex pattern`、`工作区 VFS 已接入 OPFS`、`create_task`、`recordSubagentUsage`、`全局搜索`；OPFS 独立 chunk `wave3-app-opfs-D-lNPTl7.js` 存在。
- 双侧构建产物已清理、双工作树干净；未构建/未推送任何 Docker 镜像，未部署，未写 `main`。

## seg3 · 重锚、漂移面登记、合入顺序与合入刀任务书

### 3.0 续跑 Gate0 与 main 漂移重锚（2026-12-07，gptload / baidu/ernie-5.5-flash-preview:free）

- Gate0（显式远端，ls-remote rc=0）：`HEAD`=`refs/heads/main`=`076c8088c6cad397765dc84ccf5278830e62de8c`（监督 2026-12-07 08:12 实测同值）；`prep/oa-gapq3-merge-20261206`=`97cb60639b243939466fe40e2d30b1634cf77653`（seg1+适配+证据在位）；`feat/oa-gap-q3-20261206`=`ec6fe00…`、`verify/oa-gapq3-20261206`=`dfc396d…` 未动。凭据元信息 mode=600 size=397 sha256 前缀 `c543bdee`、helper=store；git 2.43.0 / Node v22.23.4 / npm 10.8.2；2 核 load ≈4–9。
- **漂移**：`cc15983 → 076c8088`（20 步）＝ Q2 合入（`2ce71ce` 合并 + seg1–seg3 docs）+ Q2 预备/报告 + `/lab` DV1 修复（`57360ac`/`a4f4084` 合并 `076c808`）+ Q2 报告。Q2 已落地，`merge/oa-gapq2-20261206` 在飞头 `e23947b` 仅为 docs 尾巴；**串行位：Q3 排在 Q2 之后已满足，Q2 无剩余合入动作**。
- **漂移面（20 文件）**：`package.json`/`package-lock.json`（锁 blob 变 Q2 侧 `6361ad60…`/`4d56e4b6…`，新增 `quickjs-wasi`）、`public/index.html`、`src/app/main.tsx`、`src/app/wave3-app.tsx`、`src/execution/backends.ts`、`src/execution/terminalRoute.ts`、`src/index.js`、`src/vite-env.d.ts`、Q2/DV1 测试与运行器、Q2/DV1 报告。与 Q3 文件面（11 文件）**交叠仍仅 `src/app/wave3-app.tsx`**；跑器 blob `89f1d5e7…` 三侧一致。
- **重锚 merge-tree（实测）**：`merge-tree(076c8088, prep HEAD)` rc=1，唯一冲突 `src/app/wave3-app.tsx`，结果树 `47b6152e…`；`merge-tree(076c8088, ec6fe00)` rc=1 同面，结果树 `e629e9f0…`。
- **新 main 文本重放预演（实测）**：以 `076c8088` 为基 cherry-pick 本预备五提交 + 适配，仅 `546fae3` 一步冲突、**仍恰 1 hunk**（`mcpSources` 行后，与 `2ce71ce` 预演同位：删 incoming 旧静态 `runCommand`、保留 VFS 块 + Q2 路由版）。预演树 `dddcf3321ecd37a24d5388620f9114e23908a286`（wave3 blob `bf98b275…` 与 `2ce71ce` 预演一致），对 `076c8088` 的 Q3 代码面恰 11 文件 +2520/−16；`const runCommand` 计数=1、`baseGenerationTools` 含 `...fileTools`。**即：对新 main 的处置与旧锚 `2ce71ce` 预演逐字节同解，合入刀可直接复用。**

### 3.1 终稿双侧对账（新锚 076c8088，重跑确认）

| 项 | main `076c8088` | 候选 prep@`97cb606` |
|---|---|---|
| `npm run typecheck:app` | rc=0 | rc=0 |
| 定向 Q3 filetools（候选侧） | — | 13/13 rc=0 |
| 定向 wave1d（候选侧） | — | 40/40 rc=0 |
| 全量 `run_oa_wave3_full_suite.sh` | **667/666/0/1** rc=0（169s，sha256 `4972cd18…`） | **666/665/0/1** rc=0（171s，sha256 `559b1864…`） |

- 双侧同跑器/同 Node/隔离 OUT 实跑；逐名机算（`reports/…-evidence/full-suite-summary.txt` 已更新）：**fail 对称差 ∅、skip 对称差 ∅**（同 1 项 `A4 R-c [BLOCKED-CODEKNIFE]`）。
- `only_cand` = 14 例 Q3 新增（13 定向 + R1 DiffPreview）。
- `only_main` = 15 例 Q2/DV1 漂移新增（terminalRoute R1–R6、DV1 D1–D5、pyodide toolface R4），系锁漂移（cand 基线无 `quickjs-wasi`）导致的可解释差异，**非冲突面**；合入刀以含 Q2 新 main 为基重放后此 15 例即在册，届时对账口径为「双侧均含 Q2/DV1 面」。
- 构建回读：main 入口 `wave3-app-BsEuSD5D.js` 1,055.83 kB；cand 入口 `wave3-app-_bSY1fIy.js` 1,079336 B sha256 `7901c6b7…`，含六工具声明、OPFS 横幅、`create_task`、`recordSubagentUsage`、`全局搜索`，OPFS 独立 chunk `wave3-app-opfs-D-lNPTl7.js`。产物已清理、双树干净、未部署。
- 范围负断言：cand vs `076c8088` 的 `worker/`、`wrangler.toml` diff=0 行（`src/index.js` 的 −35/+8 为 Q2 漂移负向面，非 Q3 新增）；`GlobalSearch.tsx`/`globalSearch.ts` vs `c0b5e22` diff=0 行。

### 3.2 合入顺序（串行）

1. **Q1** 已合（`cc15983`）。2. **Q2** 已合（`076c8088`）。3. **Q3（本刀）**：以含 Q2 的最新 main 为基，合并预备分支终稿 HEAD（或按 §3.0 配方重放），处置 wave3 唯一锚点后合入。4. Q4（`d6abab6`）→ Q5（`f77a5e7`）→ Q6（`efb9fcc`）依次在其时 main 上重演 merge-tree。交叉面（对 `076c8088` 重算）：Q4 rc=0 仅 wave3（合入刀处置 `prepareNextTurn` 单例复合 + 发送点并存）；Q5 fix rc=0 仅 wave3；Q6 prep rc=0 仅 wave3；均登记给各自合入刀。

### 3.3 合入刀任务书（OA-GAPQ3-MERGE）

- **分支**：预备 `prep/oa-gapq3-merge-20261206`（终稿 HEAD，含 seg1 重放五提交 + 测试适配 + 报告/证据 docs）；合入刀产物走 `merge/oa-gapq3-20261206`（自其时 main 切出，**禁写 main 直至终判**）。
- **Gate0**：显式远端 `https://github.com/stickland1101/one-agent.git` `ls-remote` rc=0；回读 main 现值（若较 `076c8088` 再漂移，登记漂移面并重跑 §3.1）；凭据只报元信息。
- **文件面**：Q3 净增/改 11 文件（`src/tools/fileTools.ts`、`src/ui/Approval.tsx`、`src/ui/DiffPreview.tsx`、`src/app/wave3-app.tsx`、Q3 测试/运行器、`diff_preview.test.tsx`、浏览器 harness/证据/报告）+ 预备报告/证据。零新增 worker/网关面。
- **冲突处置（唯一锚点）**：`wave3-app.tsx` 若按 §3.0 预演同 1 hunk（`mcpSources` 行后），删 incoming 旧静态 `runCommand`、保留 Q3 VFS 块与 Q2 路由版；若基线已含 Q2 且 merge-tree 为 rc=0（自动合入），直接采纳并复核 `const runCommand`=1、`baseGenerationTools` 含 `...fileTools`、发送点 `turnTools`+`getTools`+`skipTool` 并存。禁 ours/theirs、禁整文件取舍；逐 hunk 登记。
- **双侧全量对称差配方**：合入后以合并头与其第一父（合入前 main）各跑 `OUT=<隔离> bash tests/run_oa_wave3_full_suite.sh`（同跑器 blob、同 Node、同 `npm ci` 锁），逐名机算 `only_*`/`fail_*`/`skip_*` 对称差；预期 fail/skip 对称差 ∅、`only_cand` = Q3 14 例。typecheck:app 双侧 rc=0；构建回读入口 sha256 落账（main `BsEuSD5D`、cand `_bSY1fIy` 为参考值）。
- **agent-browser 真机面清单**（沿用 Q3 复验，不得缩减）：`eval/e2e/oa-gap-q3-browser.e2e.mjs` 20/20 —— ① OPFS 哨兵逐字、② 审批门内/外字节一致、③ 只读 EROFS、④ 生成面读审批-free/写单次审批、DiffPreview 同引用数组 R1、R2 网关负例；宿主注入 `__piPyodideWorkerFactory` 与 MCP 源同链。
- **串行位**：Q2 之后、Q4 之前；合入后 main 回读三值（HEAD/main/目标分支），确认本刀未污染他 lane。
- **回滚**：`git cherry-pick --abort` / 合入刀 revert 单提交；预备分支废弃仅删远端目标分支，对 main 零影响。

## 终判

- 预备分支 `prep/oa-gapq3-merge-20261206` 终稿就绪（重锚 `076c8088` 后 merge-tree/预演/双侧对账均实测闭环），合入刀任务书见 §3.3。
- 候选重放失败处置：`git cherry-pick --abort` 回 seg0；预备分支废弃时删远端目标分支即可，对 main 零影响。

OA-GAPQ3-MERGEPREP-DONE