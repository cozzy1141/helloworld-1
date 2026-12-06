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
