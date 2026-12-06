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
