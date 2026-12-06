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
