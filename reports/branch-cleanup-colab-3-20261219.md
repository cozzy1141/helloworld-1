# BRANCH-CLEANUP-COLAB-3-20261219：分支清理批 3 增量盘点

- Marker：`BRANCH-CLEANUP-COLAB-3-DONE`
- Dispatch：`dsp-20261219-3c69e9b63053:cbea7f7716a71a4a`
- 任务支（本报告支）：`fix/branch-cleanup-colab-3-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离目录：`/work/brcleanup-colab-c3-8da13885`（唯一后缀 `c3-8da13885`）
- 会话临时目录：`/tmp/lane-brc3-8da13885`
- 性质：**纯报告 + 分支盘点**。未改生产代码/模块，未合并 main/beta，未直推 main。本轮可删候选为 **0**，未执行任何远端删除。

## 0. 结论摘要

1. `ls-remote --heads` 盘点时 **27 支**（含 `main`、`beta`）。
2. `main=377ac3007e835fd51efd2cf6f08d2038e7a1d01c`，`beta=1205839bc1f861fb47e6a9cda7ac6baac0d05f20`。
3. 当前 `beta` 是 `main` 的祖先（`main` 领先 1 个提交：`Merge pull request #11 from stickland1101/beta`，正文 `promote beta to main (6529)`）；即 `git rev-list --left-right --count main...beta` = `1 0`。
4. **保护 6 支**：`main`、`beta`、两个 `colab-lab-backup-*`、`fix/colab-beta-promote-integrate2-20261219`（供 PR 6529，tip=beta）、`fix/colab-beta-main-align2-20261219`（在飞/供 PR，前次审计记为 PR #6237；与 6544 的映射未获证实，保守保护）。
5. **非保护且已合（可删候选）= 0**；因此本轮删除真跑 `rc = N/A`（未运行）。唯一的已合未删支均属保护对象。
6. **冲突 1 支**：`fix/cred-lane-bridge-version-20261215`（`merge-tree --write-tree` 对 main `rc=1`，`CONFLICT (content): harness/colab_templates.py`）。
7. **被取代 2 支**：`fix/colab-integration-20261215`、`fix/colab-integration2-20261215`（均为 `...-probe-b55e33c9` 的祖先，链内祖先已证实；但均未合 main/beta，**不删**）。
8. 其余 **18 支**为未合有价值/待人工判，全部保留列清单，**不盲删**。
9. `live/*` 远端分支：**无**。`6544` 无法从仓库 refs/提交信息映射到具体分支：对全部未合支一律不删，等价于默认保护，避免误删在飞支。
10. 未发现阻断性新问题。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| hostname | `dca96ee289c7`（12 位 hex；非控制面 `hcss-ecs-47d5`，12 位 hex **不单独**作为沙箱证据） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab`，确为 git 仓 |
| 控制面映射 | `workspace_info`：control_host `hcss-ecs-47d5`，remote_root `/work/colab-lab` |
| 磁盘 | `df -h /work`：可用 **104G**（≥20G，未触发拒绝） |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker。**无需手工补** |
| credential helper | `!cred-git-helper`（capability 注入；本报告不含任何凭据值） |
| 隔离 clone | `git clone --filter=blob:none --single-branch --branch main https://github.com/stickland1101/colab-lab.git /work/brcleanup-colab-c3-8da13885` → `rc=0` |
| 取回方式 | 未 `--unshallow`、未 `--no-filter`、未全量取 blob；逐支显式 `git fetch --filter=blob:none origin refs/heads/<br>:refs/remotes/origin/<br>`（仅 commit/tree），仅在 5 个路径重叠候选上跑 `merge-tree` |
| 匿名/密钥 | 未匿名 clone 私仓，未读取真实密钥；仅走已注入的 broker rewrite + cred helper |

结论：**Gate0 PASS**，未 BLOCKED，未零写退出。

## 2. main / beta 头与总体

```text
$ git ls-remote --heads origin | wc -l
27
$ git rev-parse origin/main origin/beta
377ac3007e835fd51efd2cf6f08d2038e7a1d01c
1205839bc1f861fb47e6a9cda7ac6baac0d05f20
$ git rev-list --left-right --count origin/main...origin/beta
1       0
```

- `beta` 是 `main` 祖先；`main` 独有 1（PR #11 合并提交），`beta` 独有 0。
- 与上一份清理报告（main=`3330570`、beta=`1205839`、beta 领先 main 23）相比，历史只前进未重写：beta 头未变，main 头已包含 beta。

## 3. 27 支全清单与分类

“前/后” = 相对 `origin/main` 的 `rev-list --count` ahead/behind；祖先列由 `merge-base --is-ancestor` 判定（rc=0 才算）。

| # | 分支 | tip | tip 日期 | main 前/后 | main 祖先 | 分类/动作 |
|---:|---|---|---|---:|---|---|
| 1 | `main` | `377ac3007e` | 2026-12-19 | 0/0 | YES | **保护**：目标基线 |
| 2 | `beta` | `1205839bc1` | 2026-12-19 | 0/1 | YES | **保护**：目标基线 |
| 3 | `colab-lab-backup-20261207` | `3b04c7892f` | 2026-12-06 | 0/635 | YES | **保护**：备份（已合 main/beta，不删） |
| 4 | `colab-lab-backup-20261207-local` | `e8c3c395f1` | 2026-12-07 | 3/1082 | no | **保护**：备份（未合，40 文件，36 处与 main 改动路径重叠） |
| 5 | `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1` | 2026-12-19 | 0/1 | YES | **保护**：供 PR 6529（tip=beta，已合也不删） |
| 6 | `fix/colab-beta-main-align2-20261219` | `2ce4126d10` | 2026-12-18 | 2/63 | no | **保护**：在飞/供 PR（6544 映射未证实，保守保护） |
| 7 | `fix/cred-lane-bridge-version-20261215` | `c80f2ce07c` | 2026-12-15 | 2/172 | no | **冲突**：merge-tree 对 main rc=1 |
| 8 | `fix/colab-integration-20261215` | `fe0f1034f4` | 2026-12-15 | 2/170 | no | **被取代**：`...probe` 祖先；未合 main/beta，不删 |
| 9 | `fix/colab-integration2-20261215` | `174af7ac68` | 2026-12-15 | 3/169 | no | **被取代**：`...probe` 祖先；未合 main/beta，不删 |
| 10 | `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736` | 2026-12-15 | 4/167 | no | **未合有价值**：集成链最新；merge-tree 对 main rc=0 |
| 11 | `fix/merge-colab-batch-c-20261218` | `f9159fb88b` | 2026-12-18 | 1/68 | no | **未合有价值**：报告支 |
| 12 | `fix/merge-colab-batch-d-20261218` | `2b75d76a3d` | 2026-12-18 | 1/63 | no | **未合有价值**：报告支 |
| 13 | `fix/merge-colab-batch-f-20261218` | `88d4f61239` | 2026-12-18 | 1/63 | no | **未合有价值**：报告支 |
| 14 | `fix/merge-colab-batch-i-20261219` | `f0c107a98e` | 2026-12-18 | 1/54 | no | **未合有价值**：报告支 |
| 15 | `fix/merge-colab-batch-n-20261219` | `b9f72af81f` | 2026-12-19 | 1/39 | no | **未合有价值**：报告支 |
| 16 | `fix/branch-audit-colab-20261219` | `041767715a` | 2026-12-18 | 1/99 | no | **未合有价值**：前次审计报告支（待入账） |
| 17 | `fix/branch-cleanup-colab-20261219` | `77eb207f0f` | 2026-12-19 | 1/24 | no | **未合有价值**：前次清理报告支（待入账） |
| 18 | `fix/colab-beta-main-align-20261218` | `4bd50ccc4f` | 2026-12-18 | 2/73 | no | **未合有价值**：报告支；目的疑似被 align2 覆盖，待人工确认 |
| 19 | `fix/colab-beta-main-audit-20261218` | `c458650bb0` | 2026-12-18 | 1/88 | no | **未合有价值**：报告支；目的疑似被 align2 覆盖，待人工确认 |
| 20 | `fix/provision-auth403-20261218` | `35aed7770b` | 2026-12-18 | 1/100 | no | **未合有价值**：代码/测试/报告；merge-tree 对 main rc=0 |
| 21 | `fix/executor-install-backtest-20261216` | `5d03e13f12` | 2026-12-15 | 1/153 | no | **未合有价值**：报告 + 测试 |
| 22 | `fix/executor-units-backtest-20261215` | `17a592ef0b` | 2026-12-15 | 1/172 | no | **未合有价值**：报告 + 测试 |
| 23 | `fix/cred-beta-push-retest-20261216` | `98bc14208c` | 2026-12-15 | 4/145 | no | **未合有价值**：2 个 cred 重测 md |
| 24 | `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21` | 2026-12-15 | 1/180 | no | **未合有价值**：调查报告 |
| 25 | `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a` | 2026-12-15 | 1/174 | no | **未合有价值**：调查报告 |
| 26 | `investigate/colab-deploy-backtest-a336453-20261215` | `59c3810319` | 2026-12-15 | 1/176 | no | **未合有价值**：调查报告 |
| 27 | `investigate/executor-units-verify-20261215` | `a56194f28f` | 2026-12-15 | 1/190 | no | **未合有价值**：调查报告 |

计数核对：保护 6 + 冲突 1 + 被取代 2 + 未合有价值 18 = **27**。

### 3.1 已合未删

| 项 | 数量 | 说明 |
|---|---:|---|
| 非保护 · 已合 · 未删 | **0** | 无可删候选 |
| 已合但保护未删 | 2 | `colab-lab-backup-20261207`（备份）、`fix/colab-beta-promote-integrate2-20261219`（PR 6529，tip=beta） |

### 3.2 报告已入账

定义沿用前次审计：已合入 main/beta，且 tip 为报告/文档提交、报告 blob 已在 main/beta 中。

| 项 | 数量 | 说明 |
|---|---:|---|
| 非保护 · 报告已入账 | **0** | 前次审计的 15 支报告已入账支已在上一轮清理中消失（旧 tip 均为当前 main/beta 祖先） |
| 保护 · 报告类已合 | 1 | `colab-lab-backup-20261207`（tip 为 docs 提交，已合；备份不删） |

### 3.3 未合有价值（18 支，全部保留）

- 报告/文档支 13：`fix/branch-audit-colab-20261219`、`fix/branch-cleanup-colab-20261219`、`fix/colab-beta-main-align-20261218`、`fix/colab-beta-main-audit-20261218`、`fix/merge-colab-batch-{c,d,f,i,n}-*`、`investigate/*` 4 支。
- 代码/测试/集成支 5：`fix/colab-integration2-20261215-probe-b55e33c9`、`fix/provision-auth403-20261218`、`fix/executor-install-backtest-20261216`、`fix/executor-units-backtest-20261215`、`fix/cred-beta-push-retest-20261216`。

以上均有独有提交（对 main/beta `ahead > 0`），无祖先合并证明；需 owner 决定合并、归档或另行批准删除。

### 3.4 冲突（1 支）

`fix/cred-lane-bridge-version-20261215 @ c80f2ce07c`：

```text
$ git merge-tree --write-tree origin/main refs/remotes/origin/fix/cred-lane-bridge-version-20261215
c86ee646f20ee343b5b135cb3b6b68c6c29dd078
100644 554f49766a1bef7fb14446bbe7fec262d677c84d 1	harness/colab_templates.py
100644 1932b3dc6326e74c14369bc4bdd39aa5792ea66f 2	harness/colab_templates.py
100644 d828c0a4e4e6e9f85e410d1bc179d422074a1a6f 3	harness/colab_templates.py

Auto-merging harness/admin_app.py
Auto-merging harness/colab_templates.py
CONFLICT (content): Merge conflict in harness/colab_templates.py
MERGE_TREE_RC=1
```

判定：需人工 rebase/解冲突后再判；本轮不删。

### 3.5 被取代（2 支，链内祖先已证实）

```text
fix/colab-integration-20261215            < fix/colab-integration2-20261215
fix/colab-integration2-20261215           < fix/colab-integration2-20261215-probe-b55e33c9
```

- 证明命令：`git merge-base --is-ancestor A B` → rc=0。
- 三者对 main 的 `merge-tree` 均为 `rc=0`，合并树同为 `e1353e9cb2d42b769200d20ae5379dde9c4950b6`。
- **但三者均未合 main/beta**：后代未合，不删祖先；等 owner 决定集成链去留。

### 3.6 保护（6 支）

| 分支 | tip | 保护理由 |
|---|---|---|
| `main` | `377ac3007e` | 目标基线 |
| `beta` | `1205839bc1` | 目标基线 |
| `colab-lab-backup-20261207` | `3b04c7892f` | 备份 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1` | 备份 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1` | 供 PR 6529（tip=beta） |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d10` | 在飞/供 PR（6544 映射未证实，保守保护） |

`live/*`：`ls-remote --heads` 中不存在任何 `live/*` 分支。

### 3.7 在飞 6544 / PR 6529 映射说明

- `6529`：`main` 合并提交正文 `promote beta to main (6529)`；前次清理报告亦把 `fix/colab-beta-promote-integrate2-20261219` 标为“6529 集成/供 PR（tip=beta）”。→ 已映射并保护。
- `6544`：远端 refs 无 `refs/pull/6544/*`，全历史提交信息 `--grep=6544` 无命中，分支名无 `6544`。→ **映射 UNKNOWN**。处理：所有未合分支一律不删（默认保护），本报告不猜。

## 4. 可删判定与删除执行

判定式：`(tip 是 main 或 beta 的祖先) AND 非保护 AND 仍在 ls-remote 中`。

| 项 | 结果 |
|---|---|
| 祖先已合且非保护 | **0** |
| 其中本轮删除 | **0** |
| 删除命令 | 未执行 |
| 删除真跑 rc | **N/A**（无候选，未运行） |
| 删除后复核 | 未删除；`ls-remote --heads` 与盘点一致（推支前 27 支） |
| 已合但保护未删 | `colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |

## 5. 冒烟

- **纯报告**：仅新增本报告 `reports/branch-cleanup-colab-3-20261219.md`，未修改任何生产模块/代码，**无模块冒烟**；未用 unit/build 冒充冒烟。
- **删除真跑**：可删候选 0，未执行远端删除，`rc = N/A`。
- **前端**：无前端改动（不涉及副标题/说明/辅助标签规则）。

## 6. 新问题

- **无阻断性新问题。**
- 观察（非阻断）：`6544` 无法从仓库证据映射到分支；已用“未合支全不删”兜底，不盲删。
- 观察（非阻断）：`main`/`beta` 已由分叉变为 FF 关系（beta 是 main 祖先，main 领先 1），`main` 未被本批触碰。
- 观察（非阻断）：21 支非保护未合支继续堆积（18 有价值 + 2 被取代 + 1 冲突），建议 owner 排期归档/合并；集成链只保留最新 probe 需人工确认后再做。

## 7. 结算

- 本报告已提交到 `fix/branch-cleanup-colab-3-20261219` 并推送（仅推自己的 fix 分支，未推 main/beta）。
- 本结算只代表本轮增量盘点已结算，**不代表整体分支清理完成**；**已结算待合**。
- Marker：`BRANCH-CLEANUP-COLAB-3-DONE`

## 8. 推支后复核（实际 ls-remote 原文）

```text
$ git ls-remote --heads origin | wc -l
28
$ git ls-remote --heads origin refs/heads/main refs/heads/beta refs/heads/fix/branch-cleanup-colab-3-20261219
1205839bc1f861fb47e6a9cda7ac6baac0d05f20\trefs/heads/beta
b0465416ee3c621e899ac00c4b1dac5a50ed249a\trefs/heads/fix/branch-cleanup-colab-3-20261219
377ac3007e835fd51efd2cf6f08d2038e7a1d01c\trefs/heads/main
LSREMOTE_RC=0
```

- `main`/`beta` 头未变（与第 2 节一致）。
- 远端支总数：盘点时 **27**，推本报告支后 **28**。
- 本报告支在本次回读时 tip：`b0465416ee3c621e899ac00c4b1dac5a50ed249a`；本节的追加提交会使其再前进 1 个提交，最终 tip 以 done 事件的 commit 字段为准。

## 附录 A：27 支完整 40 位 SHA（盘点时）

```text
beta                                                  1205839bc1f861fb47e6a9cda7ac6baac0d05f20
colab-lab-backup-20261207                            3b04c7892fa32fd0f43a424e48cd3705eec23afd
colab-lab-backup-20261207-local                       e8c3c395f1bc22b0d21f0edf84960437314b9cc6
fix/branch-audit-colab-20261219                      041767715af9c00ee4d611b8c78cc5a00076fa5f
fix/branch-cleanup-colab-20261219                    77eb207f0f543620cdd41f6d4991a11185a81777
fix/colab-beta-main-align-20261218                   4bd50ccc4faa8dc1a5daac0cb2c320cda90e0c79
fix/colab-beta-main-align2-20261219                  2ce4126d10666ab1c53f4ca53d27bb4410fd2f90
fix/colab-beta-main-audit-20261218                   c458650bb058b8749a2f081e286258f6ab4d84e9
fix/colab-beta-promote-integrate2-20261219           1205839bc1f861fb47e6a9cda7ac6baac0d05f20
fix/colab-integration-20261215                       fe0f1034f42a93c4017e761e962409a204967636
fix/colab-integration2-20261215                      174af7ac688a7d010145455dbe65601096d66625
fix/colab-integration2-20261215-probe-b55e33c9       48ab97f736cd1c3fd3c93f8618573e833087e2c0
fix/cred-beta-push-retest-20261216                   98bc14208c8137dc4aaee47fd8369b48191882fa
fix/cred-lane-bridge-version-20261215                c80f2ce07cb28958a1622345f62bb05b492a7d7d
fix/executor-install-backtest-20261216               5d03e13f121b77bab1db1fda802308d85df8dba2
fix/executor-units-backtest-20261215                 17a592ef0b96cc7beb725db1330529bed7b685a3
fix/merge-colab-batch-c-20261218                     f9159fb88b6c3c3b598f71dbbb7db92a4c18bf3e
fix/merge-colab-batch-d-20261218                     2b75d76a3d2e392ca5fc8bb6fe924f27f8802b59
fix/merge-colab-batch-f-20261218                     88d4f61239d015b913c3b25af24a1e04eade4402
fix/merge-colab-batch-i-20261219                     f0c107a98eb93976c7d622a71f20e322f3939b28
fix/merge-colab-batch-n-20261219                     b9f72af81fd9051a22b45df99054a37d9dbe5b91
fix/provision-auth403-20261218                       35aed7770be7be7a513b8b4746b4ec8ed83e57be
investigate/colab-beta-ready-d29ca34-20261215        5d11eb1c21ade2ce02d30af204303a57603752c4
investigate/colab-beta-ready-dab7ddf-20261215        dd7169da6a49a46e7660468185364819d9faed4b
investigate/colab-deploy-backtest-a336453-20261215   59c381031972324f0ab3ec4c66280c3abc507005
investigate/executor-units-verify-20261215           a56194f28f7a70b4d3e9795180e751b65c65a3f9
main                                                 377ac3007e835fd51efd2cf6f08d2038e7a1d01c
```
