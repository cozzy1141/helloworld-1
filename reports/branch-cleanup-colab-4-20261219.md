# BRANCH-CLEANUP-COLAB-4-20261219：分支清理批 4 增量盘点

- Marker：`BRANCH-CLEANUP-COLAB-4-DONE`
- Dispatch：`dsp-20261219-b175d0890f69:0d0963868260d5e0`
- 任务支（本报告支）：`fix/branch-cleanup-colab-4-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/brcleanup-colab-b4-20261219090123-11654`（唯一后缀 `b4-20261219090123-11654`）
- 会话临时目录：`/tmp/lane-brc4-b4-20261219090123-11654`；分析用裸仓：`/tmp/branch-cleanup-b4-20261219085913-10055/repo.git`
- 性质：**纯报告 + 分支盘点**。未改生产代码/模块，未合并 main/beta，未直推 main。本轮可删候选为 **0**，未执行任何远端删除。

## 0. 结论摘要

1. 接批 3 清单（`reports/branch-cleanup-colab-3-20261219.md`）盘点，当前 `ls-remote --heads` 为 **28 支**（含 `main`、`beta`）。
2. `main=377ac3007e835fd51efd2cf6f08d2038e7a1d01c`，`beta=1205839bc1f861fb47e6a9cda7ac6baac0d05f20`；`beta` 是 `main` 的祖先，`main` 领先 1 个提交（`rev-list --left-right --count main...beta` = `1 0`）。
3. 与批 3 的 27 支清单逐行比对：**唯一变化**是新增批 3 自己的报告支 `fix/branch-cleanup-colab-3-20261219 @ b5f89e71c904`；其余 27 支名字与 tip 全部未变。28 = 27 + 1。
4. **保护 6 支**：`main`、`beta`、两个 `colab-lab-backup-*`、`fix/colab-beta-promote-integrate2-20261219`（供 PR 6529，tip=beta）、`fix/colab-beta-main-align2-20261219`（在飞/供 PR；6544 映射仍未证实，保守保护）。
5. **非保护且已合（可删候选）= 0**，因此本轮删除真跑 `rc = N/A`（未运行）。已合未删的只有保护对象。
6. **冲突 1 支**：`fix/cred-lane-bridge-version-20261215`；`merge-tree --write-tree` 对 `main`、`beta` 均 `rc=1`，均为 `CONFLICT (content): harness/colab_templates.py`。
7. **被取代 2 支**：`fix/colab-integration-20261215`、`fix/colab-integration2-20261215`（链内祖先已证实）；但均未合 main/beta，**不删**。
8. **未合有价值 19 支**（含批 3 报告支）：全部保留列清单，**不盲删**。
9. `live/*` 远端分支：**无**。`6544` 仍无法从仓库 refs/提交信息映射到具体分支：全部未合支一律不删，等价默认保护。
10. 未发现阻断性新问题。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| hostname | `9087d0d07a55`（12 位 hex；非控制面 `hcss-ecs-47d5`。12 位 hex **不单独**作为沙箱证据） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true`；`rev-parse --show-toplevel` → `/work/colab-lab`，确为 git 仓 |
| 磁盘 | `df -h /work`：可用 **107G**（≥20G，未触发 `<20G` 拒绝） |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker。**无需手工补** |
| credential helper | `!cred-git-helper`（capability 注入；本报告不含任何凭据值） |
| 隔离分析 clone | `git clone --bare --filter=blob:none <broker URL> /tmp/branch-cleanup-b4-20261219085913-10055/repo.git` → `rc=0`，**868K** |
| 隔离工作 clone | `git clone --filter=blob:none --single-branch --branch main https://github.com/stickland1101/colab-lab.git /work/brcleanup-colab-b4-20261219090123-11654` → `rc=0`，checkout `377ac3007e83` |
| 取回方式 | 未 `--unshallow`、未 `--no-filter`、未全量取 blob；祖先判定只用 blobless 裸仓的 commit 图，冲突判定仅在 1 个候选上跑 `merge-tree` |
| 匿名/密钥 | 未匿名 clone 私仓，未读取真实密钥；仅走已注入的 broker rewrite + cred helper |

结论：**Gate0 PASS**，未 BLOCKED，未零写退出。

## 2. main / beta 头与远端支总数

```text
$ git ls-remote --heads origin | wc -l
28
$ git ls-remote --heads origin refs/heads/main refs/heads/beta
1205839bc1f861fb47e6a9cda7ac6baac0d05f20	refs/heads/beta
377ac3007e835fd51efd2cf6f08d2038e7a1d01c	refs/heads/main
$ git rev-list --left-right --count refs/heads/main...refs/heads/beta   # 裸仓内
1	0
```

- `beta` 是 `main` 祖先；`main` 独有 1（PR #11 合并提交），`beta` 独有 0。
- 与批 3 报告（main=`377ac3007e`、beta=`1205839bc1`、28 支回读）一致，头未变。

## 3. 与批 3 清单的增量对比

批 3 附录 A 的 27 支与本轮 28 支逐行 diff：

```text
$ diff <批3附录A排序清单> <本轮28支排序清单>
19a20
> b5f89e71c904feb32778379edef1e56399b1e128 fix/branch-cleanup-colab-3-20261219
DIFF_RC=1
```

- 新增 **1**：`fix/branch-cleanup-colab-3-20261219 @ b5f89e71c904`（批 3 自己推的报告支；其报告内回读 tip 为 `b0465416`，之后又追加了 1 个提交）。
- 消失 **0**；其余 27 支 tip 全部未变。
- 无重写：批 3 报告中 `main`/`beta` 头仍是本轮头。

## 4. 28 支全清单与分类

“前/后” = 相对 `main` 的 `rev-list --count` ahead/behind；祖先列由 `merge-base --is-ancestor` 判定（rc=0 才算）。

| # | 分支 | tip | main 前/后 | main 祖先 | 分类/动作 |
|---:|---|---|---:|---|---|
| 1 | `main` | `377ac3007e` | 0/0 | YES | **保护**：目标基线 |
| 2 | `beta` | `1205839bc1` | 0/1 | YES | **保护**：目标基线（已合） |
| 3 | `colab-lab-backup-20261207` | `3b04c7892f` | 0/635 | YES | **保护**：备份（已合，不删） |
| 4 | `colab-lab-backup-20261207-local` | `e8c3c395f1` | 3/1082 | no | **保护**：备份（未合） |
| 5 | `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1` | 0/1 | YES | **保护**：供 PR 6529（tip=beta，已合也不删） |
| 6 | `fix/colab-beta-main-align2-20261219` | `2ce4126d10` | 2/63 | no | **保护**：在飞/供 PR（6544 映射未证实，保守保护） |
| 7 | `fix/cred-lane-bridge-version-20261215` | `c80f2ce07c` | 2/172 | no | **冲突**：merge-tree 对 main/beta 均 rc=1 |
| 8 | `fix/colab-integration-20261215` | `fe0f1034f4` | 2/170 | no | **被取代**：`...integration2` 祖先；未合，不删 |
| 9 | `fix/colab-integration2-20261215` | `174af7ac68` | 3/169 | no | **被取代**：`...probe` 祖先；未合，不删 |
| 10 | `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736` | 4/167 | no | **未合有价值**：集成链最新 |
| 11 | `fix/merge-colab-batch-c-20261218` | `f9159fb88b` | 1/68 | no | **未合有价值**：报告支 |
| 12 | `fix/merge-colab-batch-d-20261218` | `2b75d76a3d` | 1/63 | no | **未合有价值**：报告支 |
| 13 | `fix/merge-colab-batch-f-20261218` | `88d4f61239` | 1/63 | no | **未合有价值**：报告支 |
| 14 | `fix/merge-colab-batch-i-20261219` | `f0c107a98e` | 1/54 | no | **未合有价值**：报告支 |
| 15 | `fix/merge-colab-batch-n-20261219` | `b9f72af81f` | 1/39 | no | **未合有价值**：报告支 |
| 16 | `fix/branch-audit-colab-20261219` | `041767715a` | 1/99 | no | **未合有价值**：审计报告支（待入账） |
| 17 | `fix/branch-cleanup-colab-20261219` | `77eb207f0f` | 1/24 | no | **未合有价值**：批 1 清理报告支（待入账） |
| 18 | `fix/branch-cleanup-colab-3-20261219` | `b5f89e71c9` | 2/0 | no | **未合有价值**：批 3 清理报告支（本轮新增，待入账） |
| 19 | `fix/colab-beta-main-align-20261218` | `4bd50ccc4f` | 2/73 | no | **未合有价值**：报告支；目的疑似被 align2 覆盖，待人工确认 |
| 20 | `fix/colab-beta-main-audit-20261218` | `c458650bb0` | 1/88 | no | **未合有价值**：报告支；目的疑似被 align2 覆盖，待人工确认 |
| 21 | `fix/provision-auth403-20261218` | `35aed7770b` | 1/100 | no | **未合有价值**：代码/测试/报告；merge-tree 对 main rc=0 |
| 22 | `fix/executor-install-backtest-20261216` | `5d03e13f12` | 1/153 | no | **未合有价值**：报告 + 测试 |
| 23 | `fix/executor-units-backtest-20261215` | `17a592ef0b` | 1/172 | no | **未合有价值**：报告 + 测试 |
| 24 | `fix/cred-beta-push-retest-20261216` | `98bc14208c` | 4/145 | no | **未合有价值**：2 个 cred 重测 md |
| 25 | `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21` | 1/180 | no | **未合有价值**：调查报告 |
| 26 | `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a` | 1/174 | no | **未合有价值**：调查报告 |
| 27 | `investigate/colab-deploy-backtest-a336453-20261215` | `59c3810319` | 1/176 | no | **未合有价值**：调查报告 |
| 28 | `investigate/executor-units-verify-20261215` | `a56194f28f` | 1/190 | no | **未合有价值**：调查报告 |

计数核对：保护 6 + 冲突 1 + 被取代 2 + 未合有价值 19 = **28**。

### 4.1 已合未删

| 项 | 数量 | 说明 |
|---|---:|---|
| 非保护 · 已合 · 未删 | **0** | 无可删候选 |
| 保护 · 已合 | 3 | `beta`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219`（另 `main` 为基线） |

### 4.2 报告已入账

定义沿用前次审计：已合入 main/beta，且 tip 为报告/文档提交、报告 blob 已在 main/beta 中。

| 项 | 数量 | 说明 |
|---|---:|---|
| 非保护 · 报告已入账 | **0** | 已合的非保护支为 0 |
| 保护 · 报告类已合 | 1 | `colab-lab-backup-20261207`（tip 为 docs 提交；备份不删） |

### 4.3 未合有价值（19 支，全部保留）

- 报告/文档支 **14**：`fix/branch-audit-colab-20261219`、`fix/branch-cleanup-colab-20261219`、`fix/branch-cleanup-colab-3-20261219`、`fix/colab-beta-main-align-20261218`、`fix/colab-beta-main-audit-20261218`、`fix/merge-colab-batch-{c,d,f,i,n}-*`、`investigate/*` 4 支。
- 代码/测试/集成支 **5**：`fix/colab-integration2-20261215-probe-b55e33c9`、`fix/provision-auth403-20261218`、`fix/executor-install-backtest-20261216`、`fix/executor-units-backtest-20261215`、`fix/cred-beta-push-retest-20261216`。

以上均有独有提交（对 `main` `ahead > 0`），无祖先合并证明；需 owner 决定合并、归档或另行批准删除。

### 4.4 冲突（1 支）

`fix/cred-lane-bridge-version-20261215 @ c80f2ce07c`：

```text
$ git merge-tree --write-tree refs/heads/main refs/heads/fix/cred-lane-bridge-version-20261215
ac961d09eca2b6e4480731ceb91f54e1ba8bdb05
100644 554f49766a1bef7fb14446bbe7fec262d677c84d 1	harness/colab_templates.py
100644 1932b3dc6326e74c14369bc4bdd39aa5792ea66f 2	harness/colab_templates.py
100644 d828c0a4e4e6e9f85e410d1bc179d422074a1a6f 3	harness/colab_templates.py

Auto-merging harness/admin_app.py
Auto-merging harness/colab_templates.py
CONFLICT (content): Merge conflict in harness/colab_templates.py
MERGE_TREE_MAIN_RC=1

$ git merge-tree --write-tree refs/heads/beta refs/heads/fix/cred-lane-bridge-version-20261215
49269b1fa2446a0253f3300232e899ca1f7030bb
100644 554f49766a1bef7fb14446bbe7fec262d677c84d 1	harness/colab_templates.py
100644 1932b3dc6326e74c14369bc4bdd39aa5792ea66f 2	harness/colab_templates.py
100644 d828c0a4e4e6e9f85e410d1bc179d422074a1a6f 3	harness/colab_templates.py

Auto-merging harness/admin_app.py
Auto-merging harness/colab_templates.py
CONFLICT (content): Merge conflict in harness/colab_templates.py
MERGE_TREE_BETA_RC=1
```

判定：需人工 rebase/解冲突后再判；本轮不删。

### 4.5 被取代（2 支，链内祖先已证实）

```text
$ git merge-base --is-ancestor refs/heads/fix/colab-integration-20261215 refs/heads/fix/colab-integration2-20261215
rc=0
$ git merge-base --is-ancestor refs/heads/fix/colab-integration2-20261215 refs/heads/fix/colab-integration2-20261215-probe-b55e33c9
rc=0
```

- 三者均未合 `main`/`beta`：后代未合，不删祖先；等 owner 决定集成链去留。

### 4.6 保护（6 支）

| 分支 | tip | 保护理由 |
|---|---|---|
| `main` | `377ac3007e` | 目标基线 |
| `beta` | `1205839bc1` | 目标基线 |
| `colab-lab-backup-20261207` | `3b04c7892f` | 备份 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1` | 备份 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1` | 供 PR 6529（tip=beta） |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d10` | 在飞/供 PR（6544 映射未证实，保守保护） |

`live/*`：`ls-remote --heads` 中不存在任何 `live/*` 分支。

### 4.7 在飞 6544 / PR 6529 映射说明

- `6529`：`main` 合并提交正文 `promote beta to main (6529)`；批 1/3 报告亦把 `fix/colab-beta-promote-integrate2-20261219` 标为“6529 集成/供 PR（tip=beta）”。→ 已映射并保护。
- `6544`：远端 refs 无 `refs/pull/6544/*`，全历史提交信息 `--grep=6544` 无命中，分支名无 `6544`。→ **映射 UNKNOWN**。处理：所有未合分支一律不删（默认保护），本报告不猜。

## 5. 可删判定与删除执行

判定式：`(tip 是 main 或 beta 的祖先) AND 非保护 AND 仍在 ls-remote 中`。

| 项 | 结果 |
|---|---|
| 祖先已合且非保护 | **0** |
| 其中本轮删除 | **0** |
| 删除命令 | 未执行 |
| 删除真跑 rc | **N/A**（无候选，未运行；原文 `DELETE_RC=N/A`） |
| 删除后复核 | 未删除；`ls-remote --heads` 仍 28 支（推本报告支前） |
| 已合但保护未删 | `beta`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |

## 6. 冒烟

- **纯报告**：仅新增本报告 `reports/branch-cleanup-colab-4-20261219.md`，未修改任何生产模块/代码，**无模块冒烟**；未用 unit/build 冒充冒烟。
- **删除真跑**：可删候选 0，未执行远端删除，`rc = N/A`。
- **前端**：无前端改动（不涉及副标题/说明/辅助标签规则）。

## 7. 新问题

- **无阻断性新问题。**
- 观察（非阻断）：`6544` 仍无法从仓库证据映射到分支；已用“未合支全不删”兜底。
- 观察（非阻断）：未合支继续堆积：非保护未合 22（19 有价值 + 2 被取代 + 1 冲突），另保护未合 2（`backup-local`、`align2`）。建议 owner 排期合并/归档。
- 观察（非阻断）：`fix/cred-lane-bridge-version-20261215` 对 main/beta 仍冲突，越晚处理越易腐化。
- 观察（非阻断）：推支回读时 `beta` 被并发 lane 从 `1205839bc1` 前进到 `9da80742e5`（合入 `fix/branch-cleanup-colab-20261219`）；只前进未重写。该支因此已合，但因 6544 在飞映射 UNKNOWN，本轮仍不删，详见第 9 节。

## 8. 结算

- 本报告提交到 `fix/branch-cleanup-colab-4-20261219` 并推送（仅推自己的 fix 分支，未推 main/beta）。
- 本结算只代表本轮增量盘点已结算，**不代表整体分支清理完成**；**已结算待合**。
- 本轮耗时 < 30 分钟，未触发 30 分钟 checkpoint。
- Marker：`BRANCH-CLEANUP-COLAB-4-DONE`

## 9. 推支后复核（含并发 beta 前进）

首次推本报告支（`7a70bc7`）后回读：

```text
$ git ls-remote --heads origin | wc -l
29
$ git ls-remote --heads origin refs/heads/main refs/heads/beta refs/heads/fix/branch-cleanup-colab-4-20261219
9da80742e521367c8f23e019a9cb87aa86d243a8	refs/heads/beta
7a70bc7be584eccef12310762548f750027419b2	refs/heads/fix/branch-cleanup-colab-4-20261219
377ac3007e835fd51efd2cf6f08d2038e7a1d01c	refs/heads/main
LSREMOTE_RC=0
```

- `main` 未变；`beta` 由 `1205839bc1` 前进到 `9da80742e5`（并发 lane 合入 `fix/branch-cleanup-colab-20261219`）。
- `git merge-base --is-ancestor 1205839bc1 9da80742e5` → `rc=0`（只前进，未重写）。
- `git rev-list --left-right --count 1205839bc1...9da80742e5` = `0 2`（新 beta 多 2 提交：`77eb207` 报告 tip + `9da8074` 合并提交）。

并发前进后的增量修正（以本节为准）：

| 分支 | 变化 | 复核 |
|---|---|---|
| `fix/branch-cleanup-colab-20261219 @ 77eb207` | 原“未合有价值/报告待入账” → 已成为 `beta` 祖先 | `git merge-base --is-ancestor refs/heads/fix/branch-cleanup-colab-20261219 refs/tmp/beta-new` → `rc=0` |

- 其余 27 支分类不变（逐支对 `refs/tmp/beta-new` 重跑 `is-ancestor`，只有上述 1 支新命中）。
- **未删除该已合支**：`beta` 在本轮执行期间并发前进，且 `6544` 在飞映射仍 UNKNOWN，不能证明它非在飞；按“不明不盲删列清单”保留。删除真跑仍为 `rc = N/A`。
- 远端支总数：盘点 **28** → 推本报告支后 **29**。
- 本节追加提交会使本支 tip 再前进 1；最终 tip 以 done 事件 commit 字段为准。

## 附录 A：28 支完整 40 位 SHA（盘点时）

```text
beta                                                  1205839bc1f861fb47e6a9cda7ac6baac0d05f20
colab-lab-backup-20261207                            3b04c7892fa32fd0f43a424e48cd3705eec23afd
colab-lab-backup-20261207-local                       e8c3c395f1bc22b0d21f0edf84960437314b9cc6
fix/branch-audit-colab-20261219                      041767715af9c00ee4d611b8c78cc5a00076fa5f
fix/branch-cleanup-colab-20261219                    77eb207f0f543620cdd41f6d4991a11185a81777
fix/branch-cleanup-colab-3-20261219                  b5f89e71c904feb32778379edef1e56399b1e128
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
