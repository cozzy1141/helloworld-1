# OA-GAP-Q2 合入预演（mergeprep，分支-only）· seg0 骨架

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 预备分支（仅此一支，禁写 `main`）：`mergeprep/oa-gapq2-20261206`（自最新 `main@cc15983` 切出，不设 upstream，push 一律显式 refspec）
- 对象：Q2 实施 `feat/oa-gap-q2-20261206@0215c670a1c9bb5d61a7fc6de4d60d6e61252389`（源终判 `OA-GAP-Q2-DONE`，报告 `reports/oa-gap-q2-20261206.md`；vs 基底 13 文件 +652/−19）
- 复验锚：`verify/oa-gapq2-20261206@803915a5ef9a9315e923df2cf648bed3daae9944`（终判 `OA-GAPQ2-PASS`，任务书口径 3742）——定向 10/10、候选全量 644/643/0/1 vs 基线 `94be2cf` 634/633/0/1 失败集对称差 0、浏览器三连真执行（`node -v`→`v24.22.2`、`ls`、codemode `console.log`）PASS、双侧 typecheck rc=0、`build:wave3` 入口 `wave3-app-Dg1UIxj4.js` PASS；全局搜索面与 `worker/` 对基线 diff=0。本预演不重做复验，只做合入前变基与双侧对账。
- 约束：Gate0 后把源有效提交重放到最新 `main@cc15983`；`merge-tree` 预演；冲突清单；双侧对账（同跑器、同 Node、两侧隔离 OUT）；合入刀提示词成稿（供后续合入刀直接执行，本刀不合入、不部署）；终判 marker 只在终稿按实测落位。

## Gate0（失败即停）

| 项 | 实测 |
|---|---|
| `git ls-remote https://github.com/stickland1101/one-agent.git HEAD refs/heads/main refs/heads/feat/oa-gap-q2-20261206 refs/heads/verify/oa-gapq2-20261206 refs/heads/verify/oa-gap-q2-20261206 refs/heads/mergeprep/oa-gapq2-20261206` | rc=0；`HEAD`=`refs/heads/main`=`cc15983664ff16bc881718d12402bb057d8e3e81`；源=`0215c670a1c9bb5d61a7fc6de4d60d6e61252389`；复验=`803915a5ef9a9315e923df2cf648bed3daae9944`（`verify/oa-gap-q2-20261206=c9d3335…` 为 seg0 骨架支，非终判支）；目标 `mergeprep/oa-gapq2-20261206` 无回读行（不存在） |
| 凭据（只报元信息，不输出值） | `~/.config/git/credentials` mode=600、size=397，sha256 前缀 `c543bdee`（与既往 lane 指纹同）；`credential.helper=store` |
| 工具链 | git 2.43.0 / Node v22.23.4 / npm 10.8.2 |
| 远端口径 | `origin` fetch([tree:0])/push 均 = `https://github.com/stickland1101/one-agent.git`，与任务书显式远端一致；未从租约文件推断 |
| 源与 main 关系 | `merge-base(main, feat) = 94be2cfe2e13695772e28451a13b750d9e086628`（Q2 基底兼基线侧）；`rev-list --left-right --count main...feat = 58 / 4`（main 已前进 58 步含 GAP-Q1 合入面 `cc15983`；feat 4 提交线性，无同步合并提交） |
| 依赖面 | 全量跑器 blob `89f1d5e7…` 三侧逐字节一致；但 `package.json` main=`16f0a6f4…` vs feat=`6361ad60…`（Q2 新增 `quickjs-wasi 3.6.2` 一行）、`package-lock.json` main=`7571b61f…` vs feat=`4d56e4b6…` → 候选侧须以自身锁 `npm ci`，主侧对账共用候选 `node_modules` 软链（超集依赖，主侧多余包不入仓、位于仓外软链面），seg2 登记口径 |
| 树（基线冻结） | main `cc15983…` 树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2`；feat `0215c67…` 树 `b3d0a9bfa407f5896b37f99a87b0e32c9db033ce`；基点 `94be2cf…` 树 `f6d47931ebe6a0b0c8f7475703ccb479ec227a95` |
| merge-tree 初演 | `git merge-tree --write-tree --name-only cc15983 0215c670` → **rc=0**，结果树 `d212b3c848834fe872278c2e85844b90472abf15`，无冲突文件行（正式清单与逐提交变基在 seg1 登记） |
| 取仓落点 | 独立 worktree `/work/oa-gapq2-mp-20261206/cand`（本分支，自 `cc15983` 切出）+ 对账时 main 侧 detached worktree；`/work/one-agent` 原 Q6 脏工作树未触碰 |

## 执行计划与硬门

1. seg0 骨架提交并 push 目标分支（自证起点）。
2. 变基预演：以 `main@cc15983` 为新基，逐提交重放 Q2 有效提交 `a8db925b 483a2253 679eb714 0215c670`（等价 `rebase --onto cc15983 94be2cf`）；任一冲突即停、逐 hunk 人工处置登记，不静默 ours/theirs、不整文件取舍。
3. 等价性：重放后候选树与 merge-tree 结果树 `d212b3c8…` 对比，除本预备报告外应逐字节一致；不一致即停。
4. 冲突清单：main 侧（基点后）× Q2 侧改动文件交集（预期 `src/app/wave3-app.tsx`、`src/index.js` 两文件）、逐提交冲突实测、与在飞分支（Q3/Q4/Q5/Q6）的交叉面（显式 `--merge-base=cc15983` 预演）。
5. 双侧对账：两侧 `npm run typecheck:app` rc=0；候选侧定向 `tests/run_oa_gap_q2_terminal_route.sh`（10/10 口径）；双侧全量 `tests/run_oa_wave3_full_suite.sh` 同跑器同 Node、隔离 OUT，逐名对账失败集/skip 集/测试名集对称差；双侧 `build:wave3` 入口回读（产物不入仓）。
6. 终稿：合入刀提示词成稿（Gate0 → merge-tree 复核 → 合入 → 合入后门禁/回读 → 回滚路径）、回滚点冻结；按实测落 `OA-GAPQ2-MERGEPREP-DONE` 或 `-PARTIAL`，并回读远端三值（main 未被本刀写入）。

## 回滚点（预冻结）

| 点 | 值 |
|---|---|
| main（基线，禁写） | `cc15983664ff16bc881718d12402bb057d8e3e81`，树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2` |
| 源尖（feat） | `0215c670a1c9bb5d61a7fc6de4d60d6e61252389`，树 `b3d0a9bfa407f5896b37f99a87b0e32c9db033ce` |
| merge-tree 预演树 | `d212b3c848834fe872278c2e85844b90472abf15` |
| 候选重放失败处置 | `git cherry-pick --abort` / `git rebase --abort` 回 seg0；预备分支废弃时删远端目标分支即可，对 main 零影响 |

（seg0 骨架；seg1 变基预演与冲突清单见下段。）

## seg1 · 变基预演（逐提交重放）+ 冲突清单

### 1.1 重放方法与结果（实测，零冲突）

以最新 `main@cc15983…` 为新基（seg0 提交 `e94a572` 之上），逐提交 cherry-pick Q2 四个有效提交（等价于 `git rebase --onto cc15983 94be2cf` 的线性重放；源链无合并提交，无跳过项）：

| # | 源提交 | 重放后 | rc | 冲突 |
|---|---|---|---|---|
| 1 | `a8db925b` seg0 骨架（仅 Q2 报告） | `8e4c363c` | 0 | ∅ |
| 2 | `483a2253` seg1-3 feat（代码+测试 12 文件，+577/−19） | `29567e79` | 0 | ∅（`src/app/wave3-app.tsx`、`src/index.js` Auto-merging 自动合入，无冲突标记） |
| 3 | `679eb714` seg4 test fix（2 文件，+50/−2） | `5cd86c4b` | 0 | ∅ |
| 4 | `0215c670` seg-final 文档（仅 Q2 报告） | `b21f37f2` | 0 | ∅ |

- 全程无 `--abort`、无手工改码、无 ours/theirs 取舍；每步 `git status` 干净。

### 1.2 等价性（逐 blob 复核）

| 对照 | 实测 |
|---|---|
| 重放后 HEAD 树（`b21f37f2`，树 `a0516a8d444a0040469101e55260284daef7602d`） vs merge-tree 结果树 `d212b3c8…` | `git diff d212b3c8 HEAD` = **仅** `reports/oa-gapq2-mergeprep-20261206.md`（本预备 seg0 报告 42 行）；其余逐字节一致。合入刀口径（终稿定版）：合并对象为本预备分支终稿 HEAD，预测树由合入时 `merge-tree(当时main, 终稿HEAD)` 实测登记，且该结果树与 `d212b3c8…` 的差**只能是本预备报告（+证据摘要若入仓）**（不写终稿静态树 hash，避免文档提交自指） |
| Q2 的 13 个文件 | HEAD / merge-tree 两侧 blob 逐一相同；其中 11 个非交叠文件 HEAD blob = feat blob（如 `terminalRoute.ts=00178a63…`、`main.tsx=0b1dad9c…`、Q2 测试 `f5dbc4ba…`） |
| `src/app/wave3-app.tsx` | HEAD blob `e512317b…` = merge-tree blob `e512317b…`；vs feat 仅差 main 侧（Q1 等）hunk，vs main 仅差 Q2 5 hunk（§1.3），双侧改动完整并存 |
| `src/index.js` | HEAD blob `d9c332c1…` = merge-tree blob `d9c332c1…`；vs main 仅差 Q2 的 ASSET_CSP 四指令 + handleAsset Referrer 共 5 hunk |
| HEAD vs `origin/main@cc15983` 总 diff | 14 文件 +694/−19 = Q2 原 13 文件（+652/−19）+ 本预备报告 42 行；文件集/增删行与 feat vs `94be2cf` 完全吻合 |
| 合并后符号并存（结果树） | wave3：Q2 侧 `routeTerminalCommand`×2、`EBACKEND`×1 与 main/Q1 侧 `getGenerationTools`×6、`recordSubagentUsage`×5、`attachSubagentUsageRecorder`×2、`__piSub`×5 同在册；index.js：Q2 `esm.sh` 扩展与 main 侧 `CONTAINER_CSP`/`LAB_CSP` 面并存，Q2 diff 内无 `unsafe-eval`/`unsafe-inline` 新增行（复验 ① 段全文回读同口径） |

### 1.3 冲突清单（main × Q2，本刀合入面）

**结论：冲突文件 0、冲突 hunk 0。** `git merge-tree --write-tree --name-only cc15983 0215c670` rc=0、结果树 `d212b3c8…`；结果树冲突标记（`^<<<<<<<`/`^>>>>>>>`）扫描 0 命中；逐提交重放同样全程 rc=0。

文件交集（基点 `94be2cf` 后双侧改动集）仅 2 文件：

| 文件 | main 侧（基点后，共 58 步含 Q1 合入） | Q2 侧 | 判定 |
|---|---|---|---|
| `src/app/wave3-app.tsx` | 15 hunk：Q1 `generationTools` import/接口/services getter/create 装配/`runGenerationTurn` 调用点、subagentUsage import/接口/字段/`recordSubagentUsage` 记账、发送点等（基点行 28–931） | 5 hunk：`terminalRoute` import（基点 25 行后）、SYSTEM_PROMPT 文案（169–170）、shell ready 文案（209）、删旧静态 `runCommand` 定义（217–221）、在 backends 注册后新增路由版 `runCommand`（238 后插入） | **hunk 不相交**：最近邻为 main 在基点 206 行后插入 create 装配块与 Q2 改 209 行文案/删 217 行起旧定义相邻，及基点 267 行后 main hunk 与 Q2 238 行后插入相隔约 29 行；文本自动合并且语义并存（结果树已核：路由版 `runCommand` 与 Q1 `getGenerationTools` 同在，见 §1.2 计数） |
| `src/index.js` | 19 hunk：全部在 `CONTAINER_HTML`/`LAB_HTML` 内联页与 server 行（基点行 999–1572），Q2 触点零覆盖 | 5 hunk：`ASSET_CSP` 的 script/connect/worker/frame 四指令（基点 617–632）+ `handleAsset` 的 HTML Referrer（基点 1976 后） | **hunk 不相交**：两侧区域相隔 360+ 行；自动合并且 CSP 两面（ASSET 扩展集与 CONTAINER/LAB 同信任集）并存 |
| 其余 Q2 文件（`main.tsx`、`terminalRoute.ts`、`backends.ts`、`vite-env.d.ts`、`public/index.html`、`package{,-lock}.json`、Q2 测试/运行器/报告） | main 侧零改动（`package.json` 仅 Q2 新增 `quickjs-wasi` 一行） | Q2 新增/修改 | 无交集 |
| main 侧其余改动（`generationTools.ts`、`turn.ts`、`subagentUsage.ts`、dark/Q1/vault 测试与报告证据等） | — | Q2 零改动 | 无交集 |

### 1.4 交叉面（与在飞分支，本刀不处置、登记给合入顺序）

以候选 HEAD（`b21f37f2`，含 seg0 报告提交在祖先链）与下列在飞分支做 `merge-tree` 预演（朴素三方及 `--merge-base=cc15983` 显式基两口径；显式基口径仅作「以新 main 为基重放后是否新增冲突」的登记信号，真正的合入顺序处置以各刀自身 rebase 实测为准）：

| 在飞分支 | tip | 与候选预演 | 登记 |
|---|---|---|---|
| `feat/oa-gap-q3-20261206` | `ec6fe00` | **rc=1，`src/app/wave3-app.tsx` 内容冲突**（两口径同，结果树冲突在 `mcpSources` 行后、backends 注释前锚点） | 真实语义交叠：Q3 在同一锚点插入 VFS/fileTools 块并保留旧静态 `runCommand` 定义（旧基形态），Q2 删除该旧定义并在 backends 注册后新增路由版。处置：**Q2 先合（本刀）**；Q3 后合刀须先 rebase 到含 Q2 的新 main，保留 Q3 的 VFS 块、删除其旧静态 `runCommand` 行、保留 Q2 路由版 `runCommand`（含缺席「未接入」零执行语义），禁整文件 ours/theirs；fileTools 与动态装配（Q1）的既有并存口径（Q1 预备 §1.4）不变 |
| `feat/oa-gap-q4-20261206` | `d6abab6` | 朴素三方 rc=1（`turn.ts`+`wave3-app.tsx`，旧基所致，Q1 预备已登记同面）；`--merge-base=cc15983` 口径 **rc=0** | Q2 未新增冲突面；Q4 后合仍须先 rebase 并复合 `prepareNextTurn` 单例（Q1 刷新 + Q4 上下文手术），见 Q1 预备 §1.4/§3.2 |
| `feat/oa-gap-q5-20261206` | `2af23f2` | 朴素三方 rc=1（`turn.ts`+`wave3-app.tsx`，旧基所致）；`--merge-base=cc15983` 口径 **rc=0** | Q2 未新增冲突面；Q5 后合仍须先 rebase 到当时 main 实测 |
| `feat/oa-gap-q6-20261206` | `c0d3a27` | rc=0（两口径同） | 顺序任意；合入前仍以当时 main 重跑 merge-tree |
| `merge/oa-stopretry-mergeprep-20261206` | `d452394` | 朴素三方 rc=1（`wave3-app.tsx`，旧基 `274d9e0` 所致）；`--merge-base=cc15983` 口径 wave3 自动合并、仅 `src/index.js` ASSET_CSP script-src sha 行 rc=1 | 非 Q2 引入：stopretry 对 `src/index.js` 代码面零改动，其冲突行是旧基 sha 与新基 sha 在同一行的人工基假象；其 rebase 到含 Q2 的新 main 后须保留 Q2 的 `https://esm.sh` 脚本信任扩展与新基 sha 行，禁回退旧行。顺序上 stopretry 在 Q2 之后合入亦可，仍须先 rebase 实测 |

（seg1 完成；seg2 双侧对账见下段。）

## seg2 · 双侧对账（进行中检查点）

- 方法：候选 HEAD `96e78fe5`（代码面 = 重放后 `b21f37f2`，其上仅本预备报告 docs 提交）与 main `cc15983` detached worktree 同跑器（blob `89f1d5e7…` 三侧一致）、同 Node v22.23.4；候选侧以自身锁 `npm ci --ignore-scripts` rc=0（仓外 `node_modules`），主侧共用该 `node_modules` 软链（超集含 `quickjs-wasi`，不入仓）；双侧隔离 OUT 顺序实跑。
- `npm run typecheck:app`：候选 **rc=0**（0 诊断）/ main **rc=0**（0 诊断）。
- 定向 `tests/run_oa_gap_q2_terminal_route.sh`（候选侧）：**10/10 PASS，rc=0**（R1 路由三例、R2 三后端分派、R3 缺席零执行+回退、R5 字符串 chunk、R6 CSP 面、R4 双工厂源码钉，与复验定向逐名一致）。
- 双侧全量 `tests/run_oa_wave3_full_suite.sh`：实跑中（计数与逐名对账见终段）。

（seg2 检查点；终段回填完整对账。）

## seg2 · 双侧对账（终段实测）

| 项 | main `cc15983…` | 候选（rebased，HEAD 含本报告 docs 提交，代码面 = `b21f37f2`） |
|---|---|---|
| `npm run typecheck:app` | **rc=0**（0 诊断） | **rc=0**（0 诊断） |
| 定向 `tests/run_oa_gap_q2_terminal_route.sh` | —（该文件为 Q2 新增，main 侧无此面） | **10/10 PASS，rc=0**（R1×3/R2/R3×2/R5/R6/R4×2，与复验逐名一致） |
| 全量 `tests/run_oa_wave3_full_suite.sh` | **652 / 651 / 0 / 1**（rc=0，duration 579317ms） | **662 / 660 / 1 / 1**（原始 rc=1，duration 568365ms；唯一红见下 flake 处置） |

### 2.1 双侧全量计数与失败集对账（逐名）

- 方法：同跑器（两侧 blob `89f1d5e7…` 同一）、同 Node v22.23.4、候选锁 `npm ci --ignore-scripts` rc=0 后主侧共用其 `node_modules` 软链（超集含 `quickjs-wasi`）、双侧隔离 OUT（`/tmp/oa-gapq2-mp-full-{main,cand}`）顺序实跑；执行机 2 核、load 一度 ≈10。日志 sha256：main `18e23b3f…`（155918 B）、cand `f6944942…`（158225 B）；逐名摘要入仓 `reports/oa-gapq2-mergeprep-20261206-evidence/full-suite-summary.txt`。
- 计数：main **652/651/0/1**，cand **662/660/1/1**；差 +10 tests 恰为 Q2 新增 10 例（全量内编号 160–169 连续命中且 ok）；pass 差 +9 = +10 Q2 例 − T2 的 flake 红（见下）。自洽性 tests=pass+fail+skipped 双侧成立。
- 测试名集（ok+not-ok 并集）对账：`only_cand` = Q2 十例逐名（R1 路由三例、R2 三后端分派、R3 缺席未接入+R3 单后端回退、R5 字符串 chunk、R6 CSP、R4 双工厂×2）；`only_main` = **∅**。
- 原始失败集对称差 = {`T2: one unlock through the 14C2 UI opens the snapshot leg (locked -> ready)`}（仅候选侧红：`phase 'loading' !== 'ready'`，duration 5978ms；main 侧同名 ok，duration 4505ms）。**flake 处置（实测）**：以双侧已编译 OUT 隔离重跑 `oa_s3_wiring.test.js`（含 T2）：main 侧 **7/7 PASS**（36258ms）、cand 侧 **7/7 PASS**（30386ms），双侧 rc=0。Q2 diff 文件集不含 vault wiring/snapshot 面（13 文件无一相关），且复验基线（`94be2cf→0215c67`）全量 644/0 fail 同名 PASS。→ 定性为高负载（load≈10/2 核、单例自身即多秒级）时序 flake，**有效失败集对称差 = ∅，无 Q2 引入回归**；合入刀合入树全量若 T2 再红，先隔离重跑 `oa_s3_wiring.test.js` 定性（隔离 PASS 记 flake 放行、隔离 FAIL 才判门禁失败），不得直接判合入失败、亦不得无据放行。
- skip 集：双侧同名同 1 项 `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`（`# SKIP`），对称差 ∅。
- 全局搜索面：cand vs `94be2cf` 的 `GlobalSearch.tsx`/`globalSearch.ts`/`global_search.test.ts` diff = **0 行**（复核于本段），裁决③保持；`worker/` diff 同为 0 行，无新增服务端执行面/端点。

### 2.2 构建入口回读（未部署、产物不入仓）

| 侧 | `npm run build:wave3` | 入口 | 字节 | sha256 前缀 |
|---|---|---|---|---|
| main `cc15983` | rc=0 | `wave3-app-C2Qllj32.js` | 1059567 | `2890fe238d2b863a` |
| cand（rebased） | rc=0 | `wave3-app-BsEuSD5D.js` | 1062937 | `d346ddb270644a07` |

- main 入口 `C2Qllj32` 与 Q1 合入刀登记值逐字节一致（Q1 代码面已在 main 树内，构建确定性复证）。
- cand bundle grep 命中（occurrences 计）：`__piWebContainerFactory`×6、`__piQuickJsFactory`×6、`esm.sh/@webcontainer/api@1.6.4`×1、`crossOriginIsolated`×3、`credentialless`×3、`EBACKEND`×4、`route →`×1、`create_task`×3（Q1 动态面在同产物并存）、`全局搜索`×3；懒资产 `wave3-app-portable-BmMaWIJD.js` 73017 B 与 `wave3-app-quickjs-DxHHhBGO.wasm` 637405 B 与复验同名同尺寸（首次取用才拉取）。
- 双侧构建产物（untracked `public/assets/wave3-app-*`）已清理、双工作树 `git status` 干净（候选仓 `node_modules` 为 ignored 面）；未构建/未推送任何 Docker 镜像，未部署，未写 `main`。

## seg3 · 合入顺序、冲突处理口径与合入刀提示词成稿（终稿）

### 3.1 预演结论（全部为实测）

| 门 | 结果 |
|---|---|
| 变基预演（源 4 有效提交 → main `cc15983`） | **DONE**：4/4 rc=0，零冲突、零手工改码（seg1） |
| `merge-tree(main × feat)` | **rc=0**，结果树 `d212b3c848834fe872278c2e85844b90472abf15`，冲突文件 0 |
| 等价性 | 重放 HEAD 与 `d212b3c8` 仅差本预备报告；13 个 Q2 文件 HEAD/merge-tree blob 一致，非交叠 11 文件 = feat blob |
| 冲突清单（main × Q2） | **0 文件 / 0 hunk**：交叠仅 `wave3-app.tsx`、`src/index.js` 两文件，双侧 hunk 不相交（index.js 两侧相隔 360+ 行；wave3 最近邻相邻但自动合并且语义并存） |
| 双侧 typecheck | main rc=0 / cand rc=0（各 0 诊断） |
| 定向（cand） | Q2 10/10 PASS（本段复跑，与复验逐名一致） |
| 双侧全量 | main 652/651/0/1 vs cand 662/660/1/1；原始失败对称差 {T2 候选侧高负载时序 flake}，双侧隔离重跑 `oa_s3_wiring` 均 7/7 PASS → 有效对称差 ∅；skip 同名同 1；测试名集 `only_main=∅`、`only_cand`=Q2 十例 |
| 构建入口 | main `C2Qllj32`(2890fe23…) / cand `BsEuSD5D`(d346ddb2…)，双 rc=0，产物未入仓；cand 双工厂/CSP/boot 标志与复验同计数 |
| 源复验锚 | `OA-GAPQ2-PASS`（3742）：定向/全量/浏览器三连/typecheck/build 全 PASS，本预演未推翻其结论；全局搜索面与 `worker/` 对基线零 diff 复核保持 |

合入预测（main 仍 `cc15983` 时）：以本预备分支终稿 HEAD 为合并对象，则结果树对 `d212b3c848834fe872278c2e85844b90472abf15` 的 diff 只能是 `reports/oa-gapq2-mergeprep-20261206.md` 与 `reports/oa-gapq2-mergeprep-20261206-evidence/full-suite-summary.txt` 两文件，不得出现第三文件；合入刀执行时以实时 `merge-tree` 复核登记，不依赖本文静态终稿树 hash（避免文档提交自指）。

### 3.2 合入顺序（建议，Q2 先合）

1. **Q2 先合**（本刀对象，零冲突）：合入刀全文见 §3.3。
2. **Q3 后合**（`feat/oa-gap-q3-20261206@ec6fe00`）：必须先 rebase 到含 Q2 的新 main，再按 hunk 语义合并——保留 Q3 在 `mcpSources` 行后锚点插入的 VFS/fileTools 块，删除其同锚点保留的旧静态 `runCommand` 定义行，保留 Q2 路由版 `runCommand`（backends 注册后定义，含「未接入」零执行语义）；fileTools 与 Q1 动态装配的并存口径（Q1 预备 §3.2 第 2 条）不变。与 Q2 预演冲突仅此一锚点（§1.4）。
3. **Q4 后合**（`feat/oa-gap-q4-20261206@d6abab6`）：必须先 rebase；`prepareNextTurn` 单例复合口径见 Q1 预备 §3.2 第 3 条。与 Q2 以 `cc15983` 为显式基预演 rc=0（Q2 未新增冲突面），仍须以当时 main 实测。
4. **Q5 后合**（`feat/oa-gap-q5-20261206@2af23f2`）：必须先 rebase 到当时 main 实测；与 Q2 显式基预演 rc=0。
5. **Q6**（`feat/oa-gap-q6-20261206@c0d3a27`）：与 Q2 两口径预演均 rc=0，顺序任意。
6. **stopretry-mergeprep 后合**（`merge/oa-stopretry-mergeprep-20261206@d452394`）：必须先 rebase 到当时 main；保留 Q2 的 ASSET_CSP `https://esm.sh` 扩展与新基 sha 行，禁回退旧基 sha 行（§1.4）。

### 3.3 合入刀提示词（成稿，下一刀可直接委派执行）

```text
one-agent GAP Q2 合入刀。显式远端 https://github.com/stickland1101/one-agent.git（不要从租约文件推断远端）。对象：mergeprep/oa-gapq2-20261206 终稿 HEAD（内含 Q2 四个有效提交重放到 main cc15983 之上 + mergeprep 报告/证据摘要；源 feat/oa-gap-q2-20261206@0215c670a1c9bb5d61a7fc6de4d60d6e61252389，终判 OA-GAP-Q2-DONE；复验 verify/oa-gapq2-20261206@803915a5ef9a9315e923df2cf648bed3daae9944，OA-GAPQ2-PASS / 3742 OA-GAPQ2-PASS）。禁编造：每步先实测再行动，任一硬门不符即停手并落 -PARTIAL，禁带病推送。

Gate0：~/.config/git/credentials 只报元信息（mode/size/sha256 前缀，值不输出）→ git ls-remote 显式远端 HEAD/main/mergeprep/feat 四值 rc=0 并实测回读。main 当前值以本步回读为准，不得沿用任务书旧 sha。若 main 已前进到 cc15983 之后：先跑 git merge-tree --write-tree --name-only <新main> <mergeprep终稿HEAD>，必须 rc=0，且结果树与终稿 HEAD 的 diff 只能是新 main 自 cc15983 后的新增文件（逐名向用户解释）；有冲突即停，按 hunk 双侧并存处置并登记，禁 -X ours/theirs、禁整文件取舍、禁静默 squash。特别登记：若新 main 已含 Q3 的 VFS 锚点面，wave3 同锚点处置口径见预备报告 §1.4/§3.2（保留 VFS 块、删旧静态 runCommand 行、留 Q2 路由版 runCommand）。

合入（独立工作树执行，禁在他人脏工作树上操作；本刀分支 mergeprep 本身不得再改代码面）：从回读 main 切本地合入分支，git merge --no-ff <mergeprep终稿HEAD> -m "Merge branch 'mergeprep/oa-gapq2-20261206' into main (OA-GAPQ2-MERGE, GAP Q2 terminal dispatch + WC/QuickJS lazy factories)"。合入树核对：若 main 仍为 cc15983664ff16bc881718d12402bb057d8e3e81，结果树对 d212b3c848834fe872278c2e85844b90472abf15 的 diff 只能是 reports/oa-gapq2-mergeprep-20261206.md 与 reports/oa-gapq2-mergeprep-20261206-evidence/full-suite-summary.txt，出现第三文件即停手回滚排查。禁止 --squash（会丢重放提交边界与证据链）。

合入后门禁（合入树上实跑）：npm ci --ignore-scripts → npm run typecheck:app 须 rc=0 → bash tests/run_oa_gap_q2_terminal_route.sh 须 10/10 → OUT=<隔离目录> bash tests/run_oa_wave3_full_suite.sh 须 662 tests、有效失败集 ∅、skip 为 A4 R-c [BLOCKED-CODEKNIFE] 同名 1 项（预备候选侧原始计数 662/660/1/1，唯一红为 T2 高负载时序 flake；合入树复跑期望 662/661/0/1）；唯一例外处置：若 T2（one unlock through the 14C2 UI，vault 时序用例）单点红，先以该侧编译产物隔离重跑 oa_s3_wiring.test.js 定性，隔离 7/7 PASS 则记 flake 放行、隔离 FAIL 才判门禁失败 → npm run build:wave3 入口须为 wave3-app-BsEuSD5D.js（1062937 B，sha256 前缀 d346ddb270644a07；不一致先查 Node/锁再议），grep 回读 __piWebContainerFactory/__piQuickJsFactory 双工厂在册、EBACKEND/route → 在册、create_task（Q1 面）与 recordSubagentUsage 在册、懒资产 portable-BmMaWIJD 与 quickjs-DxHHhBGO.wasm 同名；构建产物不入仓，清理 untracked 后 git status 干净。任一硬门不符：未推送则 reset --hard 回合入前 main，已推送则 git revert -m 1 <merge-commit>，并写清根因。

推送与收尾：普通 push（禁 force）→ ls-remote 三值回读（main=合入新头，mergeprep/feat 两源头未被改写）→ 在 main 上追加一条合入收尾 docs 提交（记录 merge commit、结果树、新 main 头、上述门禁计数含 T2 处置口径、回滚点）→ 再 push 并 ls-remote 回读终值。禁部署；部署与线上回读另刀（授权后按第 6 步清单执行）。工具调用走结构化通道，凭据值全程不输出、不落盘、未入报告。
```

### 3.4 合入后第 6 步复验清单（发布门；本 lane 未执行）

1. 远端回读：`refs/heads/main` = 合入新头；树与合入树一致（见 §3.3 核对口径）。
2. 类型/定向/全量：typecheck rc=0；定向 10/10；全量 662 tests、有效失败集 ∅（T2 flake 处置同 §3.3）、期望计数 662/661/0/1；skip 同名 1 项；Q2 十例在列。
3. 构建同源：入口 `wave3-app-BsEuSD5D.js`（1062937 B，sha256 前缀 `d346ddb270644a07`），双工厂/EBACKEND/`route →`/Q1 `create_task` 面同在册，懒资产 portable/wasm 同名；与部署面不一致先查锁/Node 再谈部署。
4. 线上真机（需部署授权，本 lane 不做）：部署后回读线上入口切换 + 响应头（HTML 文档 `Referrer-Policy: strict-origin-when-cross-origin`、ASSET_CSP 含 esm.sh）；agent-browser 真任务经 ask 审批门跑 `node -v`（→ webcontainer/node、stdout 版本号、exit 0）、`ls`（→ webcontainer/shell、exit 0）、`console.log(...)`（→ codemode、真实 stdout、exit 0），COI `crossOriginIsolated=true`、console/errors 0、network 无 4xx/5xx；全局搜索面对基线 `94be2cf` 仍零 diff（裁决③）。

### 3.5 回滚点

| 点 | 值 |
|---|---|
| main（基线，本刀未写） | `cc15983664ff16bc881718d12402bb057d8e3e81`，树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2` |
| feat 源尖 | `0215c670a1c9bb5d61a7fc6de4d60d6e61252389`，树 `b3d0a9bfa407f5896b37f99a87b0e32c9db033ce` |
| merge-tree 预演树 | `d212b3c848834fe872278c2e85844b90472abf15` |
| 预备分支终稿 HEAD | 以合入刀 Gate0 的 `ls-remote` 实测为准（本文不写静态 hash，避免自指） |
| 合入后回滚 | `git revert -m 1 <merge-commit>`（保历史）；未推送时 `git reset --hard <回合入前main>`；删除预备分支对 main 零影响 |

### 3.6 结论

| 项 | 判定 | 依据 |
|---|---|---|
| Gate0（显式远端、禁写 main） | **PASS** | ls-remote rc=0 三值回读一致（main `cc15983` / feat `0215c670` / verify `803915a`）；main 全程未被本刀写入，终值回读见提交后自证 |
| 变基预演到最新 main | **DONE** | 4/4 rc=0 零冲突；等价性逐 blob 闭环（seg1） |
| 冲突清单 | **DONE** | main×Q2：0 文件/0 hunk；交叉面 Q3 真冲突（处置口径已定）、Q4/Q5/Q6/stopretry 登记于 §1.4 |
| 双侧对账 | **PASS** | typecheck 0/0；定向 10/10；全量 652/651/0/1 vs 662/660/1/1（原始），有效失败对称差 ∅（T2 高负载时序 flake，隔离重跑双侧 7/7 PASS 已定性，证据摘要入仓） |
| 构建回读 | **PASS** | 双 rc=0；cand 入口 `BsEuSD5D`(d346ddb2…) 双工厂与 Q1 面并存、懒资产同名、产物未入仓 |
| 合入刀提示词成稿 | **DONE** | §3.3 可直接委派执行，含 Gate0/合入树核对/门禁（含 T2 flake 条款）/回滚/推送回读闭环 |
| 合入、部署、线上真机 | **未执行（本刀禁做）** | 按任务书只做合入准备；留合入刀与第 6 步 |

- 本 lane 只推 `mergeprep/oa-gapq2-20261206`；**未写 main、未部署**、未本地打包 Docker 镜像（构建仅本地 `build:wave3` 回读且产物已清理）；凭据值全程未输出、未落盘、未入报告。
- 落点：后端 `PI_PROVIDER=gptload` / `PI_MODEL=stealth/tinsel-alpha`（env 回读）；主机 `bfc9cc765b0e`；原 `/work/one-agent` Q6 脏工作树未触碰。
- 终判：**OA-GAPQ2-MERGEPREP-DONE**

OA-GAPQ2-MERGEPREP-DONE

## 终稿后续回读附记（seg-final push 后实测）

- 终稿提交 `cfd6dcff` 推送后 `ls-remote` 回读：`mergeprep/oa-gapq2-20261206=cfd6dcffbcf961887d982e6f7620b7689e6bf29c`、`feat/oa-gap-q2-20261206=0215c670…` 未变、`verify/oa-gapq2-20261206=803915a…` 未变；`main=cc15983664ff16bc881718d12402bb057d8e3e81` **无漂移**——本刀对 main 零写、零 force。
- 预测树复核（实测）：`git merge-tree --write-tree --name-only cc15983 cfd6dcff` → **rc=0**，结果树 `7d63eced43f11486415109de7304d54dd6e6d263`；结果树对 `d212b3c8…` 的 diff 恰为本预备报告与证据摘要两文件（§3.1 预测成立）。本附记提交仅改本报告一文件，其后合并预测树对 `7d63eced…` 的 diff 只能是本报告；合入刀仍须以其实测终稿 HEAD 与当时 main 重算 `merge-tree` 登记。
- 本文对 `cc15983` 的全部结论（变基、冲突清单、双侧计数、构建入口）在回读时点原样成立。

终判：**OA-GAPQ2-MERGEPREP-DONE**

OA-GAPQ2-MERGEPREP-DONE
