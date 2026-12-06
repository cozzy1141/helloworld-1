# OA-GAP-Q1 合入刀（串行 main 写者，只合入不部署）· seg0 骨架

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）
- 工作分支（本报告分块 push 于此）：`merge/oa-gapq1-20261206`（自 `main` 起，upstream 已解除，push 一律显式 refspec）
- 合入对象：`mergeprep/oa-gapq1-20261206` 终稿 HEAD（内含 Q1 五个有效提交重放到 `cbf8b43` 之上 + mergeprep 报告/证据）；源 `feat/oa-gap-q1-20261206@5e406bfe036166de5557df0b0e0c4ac2f3304693`（`OA-GAP-Q1-DONE`）；复验锚 `verify/oa-gap-q1-20261206@bcbc5f2bd30919a7bb6207404c869f9cb5d3f7a4`（`OA-GAPQ1-VERIFY-PASS`，任务书口径 `OA-GAPQ1-PASS`，以 3743 报告为准——定向 9/9、全局搜索 12/12 且零改动、双侧 641/640/0/1 vs `c0b5e22` 634/633/0/1 对称差 0、浏览器真回合 PASS）
- 实际后端与主机名：`PI_PROVIDER=gptload` / `PI_MODEL=stealth/tinsel-alpha`（env 回读）；主机名 `bfc9cc765b0e`
- 约束：本仓唯一 main 写者；只合入、不部署；不本地打包 Docker 镜像（构建只走执行端/GitHub Actions 产物口径，本刀仅本地 `build:wave3` 回读且产物不入仓）；纯前端约束不变。

## Gate0（失败即停，seg0 实测）

| 项 | 实测 |
|---|---|
| 凭据（只报元信息，不输出值） | `mkdir -p ~/.config/git` 后自 `/work/credstage/.git-credentials` 复制至 `~/.config/git/credentials`，mode=600、size=397，sha256 前缀 `c543bdee`（与 3743 指纹同）；`credential.helper=store` |
| `git ls-remote` 显式远端 | rc=0：`HEAD=main=36fbfbff9fd19f65ad533ed28902da3ddf14bb00`；`feat/oa-gap-q1-20261206=5e406bfe036166de5557df0b0e0c4ac2f3304693`；`verify/oa-gap-q1-20261206=bcbc5f2bd30919a7bb6207404c869f9cb5d3f7a4`；`mergeprep/oa-gapq1-20261206=474945ca941419235b6f37e44f9aaf695e393a83`；目标 `merge/oa-gapq1-20261206` 无回读行（不存在，seg0 起） |
| main 漂移（对 3743 时点） | 3743 终稿时 main 已由 vault 刀推进至 `36fbfbf`；本刀回读同为 `36fbfbf` → **无新漂移** |
| 独占克隆 | `--filter=tree:0 --no-checkout` 克隆至 `/work/gapq1-merge-20261206`（本 lane 独占，不用共享脏树）；工具链 git 2.43.0 / Node v22.23.4 / npm 10.8.2 |
| 树（冻结） | main `36fbfbf` 树 `a8587321b48bb7aa49b1f13be0c27b97feb0120f`；prep 基 `cbf8b43` 树 `e23278c73938dd8240b94e4479e7c1062867a1fc`；feat `5e406bf` 树 `51a844dc88ef01999f8944dc1fbb051a1fd90e44`；verify `bcbc5f2` 树 `7660c7636c135bbd5a530b5967704b2fd890469a`；prep `474945c` 树 `45daf4e48d058729de366e56de65c81ac84fd233` |
| merge-tree 初演 | `merge-tree(main36 × prep474)` rc=0 树 `7a3cbe81dacbcf8fec6f8830b6e20d889f465b10`；`merge-tree(main36 × prep@d06d404)` rc=0 复现 3743 树 `842aac73b1f2e46cee5f8855595e3d2771a88f73`，两者 diff 仅 `reports/oa-gapq1-mergeprep-20261206.md` +8 行（seg-final 附记）；`merge-tree(main36 × feat5e406bf)` rc=0 树 `2424f2aee076a811d6ce605bebb51a1a737385d3`，与前者 diff 仅 mergeprep 报告+证据 2 文件 |

## 漂移与文件面交叉（seg0 预核，seg1 展开）

- main 自 prep 基 `cbf8b43` 漂移：19 文件 +641 行，全部 `reports/**`（vault closeout/mergeprep/截图），`src/tests/scripts/public/worker` 代码面 0 文件；与 Q1 文件面（`generationTools.ts` 新增、`turn.ts`、`wave3-app.tsx`、Q1 测试/i1/运行器、Q1 报告、mergeprep 报告/证据共 9 文件）交集 ∅。
- 并行在飞（均分支-only，本刀不合）：Q6 接力 3771 `feat/oa-gap-q6-20261206@2a8eeeaa1f0f9df2c39600b84a0444f2f2563bde`（基 `36fbfbf`）；DV-1 修复 3773 `fix/oa-lab-dv1-20261206@a4f408495c57aa221f82831d74a8f49f6282822d`（基 `36fbfbf`，面 `src/index.js`+DV1 测试）；Q5 第6步在飞 `feat/oa-gap-q5-20261206@2af23f2db9e1205065c77d1e0fe5c69d1d5e7d47`（基 `5508d80`）。
- `turn.ts` 三方语义口径按 3765 终稿登记：Q5 无入参 ≡ `off`（`thinkingLevel` 无入参恒 `off`，与 Q4 无入参口径兼容）；本刀只合 Q1 的 `getTools?` 面，Q5/Q4 后合时按字段并集+单例 `prepareNextTurn` 复合处置，不在本刀预支。

## 执行计划与硬门（按 mergeprep §3.3）

1. seg1：本地合入演练（工作分支上 `--no-ff` 合 prep 终稿 HEAD）、合入树核对（对 `7a3cbe81` 的 diff 只能是本报告一文件）、并行交叉 merge-tree 复核。
2. seg2：合入树与 main 侧双侧对账——同跑器 `tests/run_oa_wave3_full_suite.sh`、同 Node v22.23.4、独立 OUT；`typecheck:app` 双 rc=0；定向 9/9；全量失败/skip 逐名对称差须 0（唯一例外 OBS-1 时序 flake 先隔离复跑定性）；`build:wave3` rc=0 且入口与 prep 候选 `wave3-app-C2Qllj32.js` 同源核对（不一致先查 Node/锁）；构建产物不入仓。
3. seg3：任一硬门不符即停手 `-PARTIAL`（未推 main 则不推 / 已推则 `revert -m 1`）；全过则普通 push（禁 force）合入头至 `main` → `ls-remote` 回读新 main 值 → 本报告终段记录回读值并分块 push 工作分支。禁 `--squash`、禁 `-X ours/theirs`、禁整文件取舍、禁部署。
4. 合入后第6步由独立 lane 复验（本刀不做线上真机）。

## 回滚点（预冻结）

| 点 | 值 |
|---|---|
| main（合入前） | `36fbfbff9fd19f65ad533ed28902da3ddf14bb00`，树 `a8587321b48bb7aa49b1f13be0c27b97feb0120f` |
| prep 终稿 HEAD | `474945ca941419235b6f37e44f9aaf695e393a83` |
| feat 源尖 | `5e406bfe036166de5557df0b0e0c4ac2f3304693` |
| merge-tree 预测树 | `7a3cbe81dacbcf8fec6f8830b6e20d889f465b10`（main36 × prep474） |
| 回滚路径 | 未推 main：本地弃合入分支即可，对 main 零影响；已推 main：`git revert -m 1 <merge-commit>` 保历史 |

（seg0 骨架检查点；seg1 合入演练、seg2 双侧对账、seg3 推送回读见下段续写。）
