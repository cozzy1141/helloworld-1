# colab-lab 分支清理增量报告

Marker: `BRANCH-CLEANUP-COLAB-DONE`

- 仓库：`stickland1101/colab-lab`
- Dispatch：`dsp-20261219-ff5d9ed9126c:08754f4044fd767f`
- 任务支：`fix/branch-cleanup-colab-20261219`
- 日期：2026-12-19
- 隔离目录：`/tmp/dsp-20261219-ff5d9ed9126c-08754f4044fd767f/repo`（唯一后缀 `08754f4044fd767f`，会话专属 `/tmp` 子目录；未在共享 checkout 做清理判定）
- 性质：**纯报告 + 分支盘点**。未改生产代码，未合并 main/beta，**未删除任何远端分支**（可删候选为 0）。
- 基线：`main=33305706178acea72886f67eda303481e00bd067`、`beta=1205839bc1f861fb47e6a9cda7ac6baac0d05f20`（与任务给定 `main=3330570`、`beta=1205839` 一致）。

## 0. 结论摘要

1. `ls-remote --heads` 当前 **26 支**（含 `main`、`beta`）。
2. `main` 是 `beta` 的祖先，`beta` 领先 `main` **23** 个提交（`main=3330570`、`beta=1205839`）。当前提升方向只有 beta → main。
3. 前次审计（`fix/branch-audit-colab-20261219` 报告）为 **65 支**；本次 **26 支**。已消失 **43 支**，**43/43** 的旧 tip 均为当前 `main` 与 `beta` 的祖先，即其提交都已在 main/beta 内，删除未丢提交。
4. 当前“祖先证实已合、未删、且非保护”的分支 = **0**。唯一已合未删的是备份支 `colab-lab-backup-20261207`（tip 已合 main/beta），属保护对象，**不删**。
5. **本轮未执行任何远端删除**：删除候选 0，删除真跑 `rc = N/A`（未运行）。复核 `ls-remote` 仍为 26 支，无变化。
6. 保护 **6 支**：`main`、`beta`、两个备份支、`fix/colab-beta-promote-integrate2-20261219`（6529 集成/供 PR，tip=beta）、`fix/colab-beta-main-align2-20261219`（前次审计标注 PR #6237 供 PR）。
7. 其余 **19 支**均未合入 main/beta，全部保留并列入人工清单，**不盲删**。
8. 未发现阻断性新问题。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| hostname | `328d41eaae2a`（12 位 hex；非控制面 `hcss-ecs-47d5`。12 位 hex **不单独**作为沙箱证据） |
| `/work` | 存在（`/work`，overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab`，确为 git 仓 |
| 磁盘 | 可用约 **105G**，`df < 20G` 拒绝条件未触发 |
| 现有 remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | 已存在 4 条：GitHub `https://github.com/`、`git@github.com:` → broker；cnb 2 条。**无需手工补** |
| credential helper | `!cred-git-helper`（`file:/tmp/.gitconfig`） |
| 隔离 clone | `git clone --no-checkout <broker URL> repo` → `rc=0`，**6.4M**，非 shallow（`--is-shallow-repository=false`） |
| refs 一致性 | `ls-remote` 26 支与 clone 内 `origin/*` 26 支逐行 diff 为空（**REFS-MATCH-26**） |
| 匿名/密钥 | 未匿名 clone 私仓，未读取真实密钥；仅走已注入的 broker rewrite + cred helper |

结论：**Gate0 PASS**，未 BLOCKED，未零写退出。

## 2. 增量对比（前次审计 → 本次）

| 项 | 数量 | 证据 |
|---|---:|---|
| 前次审计分支清单 | 65 | `reports/branch-audit-colab-20261219.md`（`041767715af9`） |
| 其中本次仍存在 | 22 | 与当前 `ls-remote` 逐名比对 |
| 其中已消失 | **43** | 43/43 旧 tip `merge-base --is-ancestor` 对当前 main 与 beta 均 rc=0 |
| 本次新增（前次清单外） | 4 | `fix/branch-audit-colab-20261219`、`fix/colab-beta-promote-integrate2-20261219`、`fix/merge-colab-batch-i-20261219`、`fix/merge-colab-batch-n-20261219` |
| 本次当前总数 | **26** | 22 + 4；`ls-remote --heads` 实测 |

前次审计基线 `main=d61da98f3642`、`beta=bb2dd012d139` 仍为当前 `main`/`beta` 的祖先（历史只前进未重写）。43 支已消失分支的逐支 tip 与祖先证明见附录 B；其 tip 全部已并入当前 main/beta。

## 3. 当前 26 支清单与判定

“前/后” = `rev-list --count` 的 ahead/behind（相对 `origin/main` 或 `origin/beta`）；`main 祖先`/`beta 祖先` 为 `merge-base --is-ancestor` 结果。

| 分支 | tip | tip 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定/动作 |
|---|---|---|---|---|---|---|---|
| `beta` | `1205839bc1f8` | 2026-12-19 | 23/0 | 0/0 | no | YES | 目标基线 · 保护 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/611 | 0/634 | YES | YES | 备份 · 保护（已合 main/beta） |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/1058 | 3/1081 | no | no | 备份 · 保护 |
| `fix/branch-audit-colab-20261219` | `041767715af9` | 2026-12-18 | 1/75 | 1/98 | no | no | 前次审计报告支 · 保留待入账 |
| `fix/colab-beta-main-align-20261218` | `4bd50ccc4faa` | 2026-12-18 | 2/49 | 2/72 | no | no | 未合 · 保留人工判 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 2026-12-18 | 2/39 | 2/62 | no | no | 供 PR · 保护（前次审计 PR #6237） |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 1/64 | 1/87 | no | no | 未合 · 保留人工判 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 2026-12-19 | 23/0 | 0/0 | no | YES | 供 PR · 保护（6529；tip=beta） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/146 | 2/169 | no | no | 未合 · 保留（集成链，不盲删） |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/145 | 3/168 | no | no | 未合 · 保留（集成链，不盲删） |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/143 | 4/166 | no | no | 未合 · 保留（集成链，不盲删） |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/121 | 4/144 | no | no | 未合 · 保留人工判 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/148 | 2/171 | no | no | 未合 · 保留人工判 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/129 | 1/152 | no | no | 未合 · 保留人工判 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/148 | 1/171 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-c-20261218` | `f9159fb88b6c` | 2026-12-18 | 1/44 | 1/67 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-d-20261218` | `2b75d76a3d2e` | 2026-12-18 | 1/39 | 1/62 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-f-20261218` | `88d4f61239d0` | 2026-12-18 | 1/39 | 1/62 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-i-20261219` | `f0c107a98eb9` | 2026-12-18 | 1/30 | 1/53 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-n-20261219` | `b9f72af81fd9` | 2026-12-19 | 1/15 | 1/38 | no | no | 未合 · 保留人工判 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/76 | 1/99 | no | no | 未合 · 保留人工判 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/156 | 1/179 | no | no | 未合 · 保留人工判 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/150 | 1/173 | no | no | 未合 · 保留人工判 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/152 | 1/175 | no | no | 未合 · 保留人工判 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/166 | 1/189 | no | no | 未合 · 保留人工判 |
| `main` | `33305706178a` | 2026-12-19 | 0/0 | 0/23 | YES | YES | 目标基线 · 保护 |

计数核对：保护 6（main、beta、2 备份、2 供 PR）；前次审计报告支 1；未合待人工 19。6+1+19=26。

### 3.1 不明不盲删清单（19 支，全部保留）

- 集成链 3：`fix/colab-integration-20261215` → `fix/colab-integration2-20261215` → `...-probe-b55e33c9`（链内祖先已证实，但**均未合 main/beta**，后代未合，故不删祖先）
- merge 报告支 5：`fix/merge-colab-batch-c/d/f/i/n-*`
- 测试/回测/修复 5：`fix/executor-install-backtest-20261216`、`fix/executor-units-backtest-20261215`、`fix/provision-auth403-20261218`、`fix/cred-lane-bridge-version-20261215`、`fix/cred-beta-push-retest-20261216`
- align/audit 2：`fix/colab-beta-main-align-20261218`、`fix/colab-beta-main-audit-20261218`
- investigate 4：`investigate/*`

以上均有独有提交（对 main/beta `ahead > 0`），无祖先合并证明；需 owner 决定合并、归档或另行批准删除。

## 4. 可删判定与删除执行

判定式：`(tip 是 main 或 beta 的祖先) AND 非保护 AND 仍在 ls-remote 中`。

| 项 | 结果 |
|---|---|
| 祖先已合且非保护 | **0** |
| 其中本轮删除 | **0** |
| 删除命令 | 未执行 |
| 删除真跑 rc | **N/A**（无候选，未运行） |
| 删除后复核 | 未删除；复核 `ls-remote --heads` 仍 26 支，与清理前一致 |
| 已合但保护未删 | `colab-lab-backup-20261207`（备份） |

## 5. 冒烟 / 删除真跑

- **纯报告**：未修改任何模块或生产代码，**无模块冒烟**；未用 unit/build 冒充冒烟。
- **删除真跑**：可删候选 0，未执行远端删除，`rc = N/A`。
- 前端：无前端改动（不涉及副标题/说明/辅助标签规则）。

## 6. 新问题

- **无阻断性新问题。**
- 观察（非问题）：`fix/colab-beta-promote-integrate2-20261219` 与 `beta` 同 tip（`1205839`）；PR 合入应按 beta→main 处理，不直推 main。
- 观察（非问题）：19 支长期未合分支继续堆积，建议 owner 排期归档/合并；集成链只保留最新 probe 需人工确认后再做。

## 7. 结算

- 本报告已提交到 `fix/branch-cleanup-colab-20261219` 并推送；**待合**。
- 本结算只代表本轮增量盘点已结算，**不代表整体分支清理完成**。
- 本轮耗时 < 30 分钟，未触发 30 分钟 checkpoint。
- Marker：`BRANCH-CLEANUP-COLAB-DONE`

## 附录 A：当前 26 支完整 40 位 SHA

```
`beta`  `1205839bc1f861fb47e6a9cda7ac6baac0d05f20`
`colab-lab-backup-20261207`  `3b04c7892fa32fd0f43a424e48cd3705eec23afd`
`colab-lab-backup-20261207-local`  `e8c3c395f1bc22b0d21f0edf84960437314b9cc6`
`fix/branch-audit-colab-20261219`  `041767715af9c00ee4d611b8c78cc5a00076fa5f`
`fix/colab-beta-main-align-20261218`  `4bd50ccc4faa8dc1a5daac0cb2c320cda90e0c79`
`fix/colab-beta-main-align2-20261219`  `2ce4126d10666ab1c53f4ca53d27bb4410fd2f90`
`fix/colab-beta-main-audit-20261218`  `c458650bb058b8749a2f081e286258f6ab4d84e9`
`fix/colab-beta-promote-integrate2-20261219`  `1205839bc1f861fb47e6a9cda7ac6baac0d05f20`
`fix/colab-integration-20261215`  `fe0f1034f42a93c4017e761e962409a204967636`
`fix/colab-integration2-20261215`  `174af7ac688a7d010145455dbe65601096d66625`
`fix/colab-integration2-20261215-probe-b55e33c9`  `48ab97f736cd1c3fd3c93f8618573e833087e2c0`
`fix/cred-beta-push-retest-20261216`  `98bc14208c8137dc4aaee47fd8369b48191882fa`
`fix/cred-lane-bridge-version-20261215`  `c80f2ce07cb28958a1622345f62bb05b492a7d7d`
`fix/executor-install-backtest-20261216`  `5d03e13f121b77bab1db1fda802308d85df8dba2`
`fix/executor-units-backtest-20261215`  `17a592ef0b96cc7beb725db1330529bed7b685a3`
`fix/merge-colab-batch-c-20261218`  `f9159fb88b6c3c3b598f71dbbb7db92a4c18bf3e`
`fix/merge-colab-batch-d-20261218`  `2b75d76a3d2e392ca5fc8bb6fe924f27f8802b59`
`fix/merge-colab-batch-f-20261218`  `88d4f61239d015b913c3b25af24a1e04eade4402`
`fix/merge-colab-batch-i-20261219`  `f0c107a98eb93976c7d622a71f20e322f3939b28`
`fix/merge-colab-batch-n-20261219`  `b9f72af81fd9051a22b45df99054a37d9dbe5b91`
`fix/provision-auth403-20261218`  `35aed7770be7be7a513b8b4746b4ec8ed83e57be`
`investigate/colab-beta-ready-d29ca34-20261215`  `5d11eb1c21ade2ce02d30af204303a57603752c4`
`investigate/colab-beta-ready-dab7ddf-20261215`  `dd7169da6a49a46e7660468185364819d9faed4b`
`investigate/colab-deploy-backtest-a336453-20261215`  `59c381031972324f0ab3ec4c66280c3abc507005`
`investigate/executor-units-verify-20261215`  `a56194f28f7a70b4d3e9795180e751b65c65a3f9`
`main`  `377ac3007e835fd51efd2cf6f08d2038e7a1d01c`
```

## 附录 B：前次审计后已消失的 43 支（逐支祖先证明）

```
`fix/colab-beta-promote-preflight-20261218`  `70bcbdff8c56`  main=YES beta=YES
`fix/colab-okx-sweep-ws404-recheck-20261218`  `129360bba71d`  main=YES beta=YES
`fix/cred-resign-refresh-main-20261218`  `1f8e49cd7657`  main=YES beta=YES
`fix/dash-colab-provider-status-20261216`  `2ed32aa2bec4`  main=YES beta=YES
`fix/executor-telemetry-colab-20261218`  `36efb81e9237`  main=YES beta=YES
`fix/gitcred-dead-lease-20261218`  `ef6ad3c644f0`  main=YES beta=YES
`fix/kaggle-proactive-reclaim-20261218`  `a9e2b51dec1a`  main=YES beta=YES
`fix/kaggle-shaping-backtest-20261218`  `59a720a0f23d`  main=YES beta=YES
`fix/kaggle-shaping-conflict-20261218`  `1234619fed8e`  main=YES beta=YES
`fix/kaggle-shaping-pushgap-20261218`  `1ae337862a64`  main=YES beta=YES
`fix/kaggle-stagger-verify-20261216`  `27267fdf256e`  main=YES beta=YES
`fix/merge-colab-shaping-20261218`  `cf83b6dde5ea`  main=YES beta=YES
`fix/migration-preserve-work-20261215`  `ee84a3da7c47`  main=YES beta=YES
`fix/workspace-sync-newapi-outage-20261215`  `22d3a7678cff`  main=YES beta=YES
`fix/workspace-sync-source-missing-20261218`  `3c48de8731db`  main=YES beta=YES
`feat/executor-telemetry-colab-20261218`  `f9b261637088`  main=YES beta=YES
`fix/canary-0fbf895-colab-lab-20261218`  `d61da98f3642`  main=YES beta=YES
`fix/canary-51995efb-colab-lab-20261218`  `51995efa60c1`  main=YES beta=YES
`fix/canary-f4a77cb-colab-lab-20261218`  `f4a77cb67ed1`  main=YES beta=YES
`fix/colab-harness-cred-entry-20261218`  `3e04b0cb24bd`  main=YES beta=YES
`fix/colab-harness-cred-module-20261218`  `a1fbc8e9e267`  main=YES beta=YES
`fix/colab-integration3-20261215`  `65a67f0503e7`  main=YES beta=YES
`fix/colab-integration4-20261215`  `1016ea914ec8`  main=YES beta=YES
`fix/colab-migration-cooldown-20261218`  `2482e6c4a4d1`  main=YES beta=YES
`fix/colab-provider-status-20261216`  `f1e517e96e4b`  main=YES beta=YES
`fix/colab-test-admin-skip-20261215`  `214d0f4a70a3`  main=YES beta=YES
`fix/cred-refresh-resign-20261217`  `0f1696bdd0f9`  main=YES beta=YES
`fix/evidence-line-warn-20261215`  `f12fb4b49bda`  main=YES beta=YES
`fix/evidence-line-warning-20261218`  `98bddb1d909f`  main=YES beta=YES
`fix/executor-chromium-deps-20261215`  `8ae7bc7a4c72`  main=YES beta=YES
`fix/executor-go-toolchain-20261215`  `ab7e55a54304`  main=YES beta=YES
`fix/executor-go-toolchain-20261216`  `ab34e0f1d6d0`  main=YES beta=YES
`fix/executor-telemetry-colab-producer-20261218`  `2b5f17a5901b`  main=YES beta=YES
`fix/executor-unitsline-deploy-sync-20261216`  `6a4ddd75fa22`  main=YES beta=YES
`fix/integrate-okx-sweep-20261217`  `6f1da6e4872a`  main=YES beta=YES
`fix/kaggle-controller-autostart-20261217`  `d4248bcc1886`  main=YES beta=YES
`fix/kaggle-stagger-backtest-20261218`  `a3afa50b58f3`  main=YES beta=YES
`fix/kaggle-stagger-phase-20261215`  `c3d262363e59`  main=YES beta=YES
`fix/merge-colab-after-fork-20261218`  `8a28058c0498`  main=YES beta=YES
`fix/provisioning-4repo-20261217`  `af5361dcd6f4`  main=YES beta=YES
`fix/okx-sweep-dead-lease-20261217`  `801d50841083`  main=YES beta=YES
`fix/kaggle-shaping-sim-backtest-20261218`  `b396178dfcb1`  main=YES beta=YES
`fix/merge-colab-batch-g-20261219`  `9d9ef1cea527`  main=YES beta=YES
```
