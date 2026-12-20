# colab-lab 未合并分支全面检查（首次全扫盘点）

Marker: `BRANCH-AUDIT-COLAB-DONE`

- 仓库：`stickland1101/colab-lab`
- 任务：`fix/branch-audit-colab-20261219`（用户 2026-12-19 令：只盘点分类，不合并、不删支）
- Lane：`keeper0048-colabaudit`
- 隔离目录：`/tmp/lane-keeper0048-colabaudit/`（唯一后缀 `keeper0048-colabaudit`，未使用共享 checkout 做审计）
- 审计 clone：`/tmp/lane-keeper0048-colabaudit/colab-lab-audit.git`（mirror）
- 报告 worktree：`/tmp/lane-keeper0048-colabaudit/repo`（从审计 clone 建，分支 `fix/branch-audit-colab-20261219`）
- 性质：**纯盘点报告，只读判定**。未改生产代码、未合并、未删除分支、未部署/重启。祖先与冲突判定仅用 `ls-remote` + clone 内本地对象 + `merge-tree`。
- 头来源：`git ls-remote --heads` 实测（2026-12-19 本 lane 执行时）。`main=d61da98f3642e8a68e3d2792d5f79684a6e7a601`、`beta=bb2dd012d1391dd273deaa06afab97085e2f3bfa`，与任务给定 `main=d61da98` 一致。
- 头缩写说明：正文用 ls-remote 40 位 SHA 的前 12 位；完整 40 位原文见附录 A。

## 0. 结论摘要

1. **远端分支总数 65**（含 `main`、`beta`）。
2. **未合入 main 的 36 支**（`main` 非祖先）；其中**既未合 main 也未合 beta 的 21 支**。若按更严口径，未合数是 21。
3. `main` 是 `beta` 的祖先：`rev-list --left-right --count main...beta` = `0 36`（main-only=0，beta-only=36）。因此当前提升方向只有 beta → main。
4. 非保护分支中：**已合未删 41 支**（其中 26 支有代码/测试实质、15 支为报告已入账），**未合 19 支**（未合冲突疑似 1、被取代废弃疑似 5、未合有价值 13）。
5. **保护在飞/供 PR 5 支**：`main`、`beta`、两个备份支、`fix/colab-beta-main-align2-20261219`（PR #6237 align2）。
6. 最高价值未合项：`fix/provision-auth403-20261218`（代码修复 + 测试，clean）与 `fix/kaggle-shaping-sim-backtest-20261218`（代码修复 + 72h 回测脚本 + 测试/报告，clean）。
7. 唯一未合且冲突的普通支：`fix/cred-lane-bridge-version-20261215`（对 main/beta 各 1 处冲突，2026-12-15 旧支，需人工 rebase）。
8. 未发现阻断性新问题；主要风险是分支堆积与多头报告，详见第 5 节。

## 1. Gate0、隔离与授权实证

| 检查 | 实测 |
|---|---|
| hostname | `6c94e8600c86`（12 位 hex，非控制面 `hcss-ecs-47d5`） |
| `/work` | 存在（overlay，108G 总量，约 106G 可用）→ 未因“无 /work”BLOCKED |
| 共享 checkout | `/work/colab-lab` 为有效 git 仓，`HEAD=d61da98`（main），`git status --porcelain` 为空；本 lane **只读未改** |
| 现有 remote.origin.url 原文 | `https://github.com/stickland1101/colab-lab.git` |
| insteadOf 原文 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；同前缀另覆盖 `git@github.com:`；cnb 另有两条 |
| credential helper | `credential.helper=!cred-git-helper` |
| 隔离 clone | `git clone --mirror https://github.com/stickland1101/colab-lab.git colab-lab-audit.git` → rc=0，6.2M |
| clone 内解析 URL | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker rewrite 生效） |
| 未匿名直连 | 是。沿用现有 broker rewrite + cred helper；本次无需手工补 insteadOf |
| refs 一致性 | `ls-remote` 65 支与 clone 内 `refs/heads` 65 支逐行 `diff` 为空（REFS-MATCH） |

结论：Gate0 通过，未 BLOCKED，未零写退出。

## 2. 分支总数与未合数（口径写清）

| 指标 | 数量 | 判定 |
|---|---:|---|
| 远端分支总数 | **65** | 含 main/beta，ls-remote 实测 |
| main 祖先（含 main） | 29 | `merge-base --is-ancestor <br> main` rc=0 |
| 已合入 main（不含 main） | 28 | 已合未删候选 |
| 仅合入 beta（含 beta） | 15 | main 非祖先、beta 是祖先 |
| 仅合入 beta（不含 beta） | 14 | 已合未删候选 |
| **未合入 main** | **36** | 65 − 29；含 beta 与 21 支双边未合 |
| **main/beta 均未合** | **21** | `is-ancestor` 对两者都 rc=1 |
| 保护在飞/供 PR | 5 | main、beta、2 备份、align2 |
| 非保护·已合未删 | 41 | 26 代码实质 + 15 报告已入账 |
| 非保护·未合 | 19 | 1 冲突 + 5 被取代 + 13 有价值 |

补充：`main` 是 `beta` 祖先（`merge-base main beta = d61da98`）；`beta` 不是 `main` 祖先。`beta` 领先 36 个提交。

## 3. 分类清单（支@头）

### 3.1 保护在飞供 PR（5）

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `main` | `d61da98f3642` | 2026-12-18 | 0/0 | 0/36 |
| `beta` | `bb2dd012d139` | 2026-12-18 | 36/0 | 0/0 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/536 | 0/572 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/983 | 3/1019 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 2026-12-18 | 38/0 | 2/0 |

说明：`main`/`beta` 为目标基线，不动；两个备份支不自动合并（`backup-local` 对 main/beta 各 19 处冲突）；`align2` 是任务点名的 PR #6237 供 PR 支，`beta+2`、0 behind beta，保护。本次未发现 `live/*` 或其它 live 命名的远端分支。

### 3.2 报告已入账（已合，15）

定义：分支已合入 main 或 beta，且 tip 为报告/文档提交，其报告 blob 已在 main/beta 中。

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `fix/colab-beta-promote-preflight-20261218` | `70bcbdff8c56` | 2026-12-18 | 1/0 | 0/35 |
| `fix/colab-okx-sweep-ws404-recheck-20261218` | `129360bba71d` | 2026-12-18 | 30/0 | 0/6 |
| `fix/cred-resign-refresh-main-20261218` | `1f8e49cd7657` | 2026-12-18 | 1/0 | 0/35 |
| `fix/dash-colab-provider-status-20261216` | `2ed32aa2bec4` | 2026-12-15 | 0/44 | 0/80 |
| `fix/executor-telemetry-colab-20261218` | `36efb81e9237` | 2026-12-18 | 8/0 | 0/28 |
| `fix/gitcred-dead-lease-20261218` | `ef6ad3c644f0` | 2026-12-17 | 0/38 | 0/74 |
| `fix/kaggle-proactive-reclaim-20261218` | `a9e2b51dec1a` | 2026-12-18 | 30/0 | 0/6 |
| `fix/kaggle-shaping-backtest-20261218` | `59a720a0f23d` | 2026-12-18 | 25/0 | 0/11 |
| `fix/kaggle-shaping-conflict-20261218` | `1234619fed8e` | 2026-12-17 | 4/22 | 0/54 |
| `fix/kaggle-shaping-pushgap-20261218` | `1ae337862a64` | 2026-12-18 | 28/0 | 0/8 |
| `fix/kaggle-stagger-verify-20261216` | `27267fdf256e` | 2026-12-15 | 0/71 | 0/107 |
| `fix/merge-colab-shaping-20261218` | `cf83b6dde5ea` | 2026-12-18 | 20/0 | 0/16 |
| `fix/migration-preserve-work-20261215` | `ee84a3da7c47` | 2026-12-15 | 0/75 | 0/111 |
| `fix/workspace-sync-newapi-outage-20261215` | `22d3a7678cff` | 2026-12-15 | 0/75 | 0/111 |
| `fix/workspace-sync-source-missing-20261218` | `3c48de8731db` | 2026-12-18 | 16/0 | 0/20 |

小计：3.2 的 15 支 + 3.3 的 26 支 = 第 2 节“非保护·已合未删”41 支（广义）。

### 3.3 已合未删（代码/测试实质，26）

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `feat/executor-telemetry-colab-20261218` | `f9b261637088` | 2026-12-17 | 0/39 | 0/75 |
| `fix/canary-0fbf895-colab-lab-20261218` | `d61da98f3642` | 2026-12-18 | 0/0 | 0/36 |
| `fix/canary-51995efb-colab-lab-20261218` | `51995efa60c1` | 2026-12-18 | 0/4 | 0/40 |
| `fix/canary-f4a77cb-colab-lab-20261218` | `f4a77cb67ed1` | 2026-12-18 | 0/6 | 0/42 |
| `fix/colab-harness-cred-entry-20261218` | `3e04b0cb24bd` | 2026-12-18 | 29/0 | 0/7 |
| `fix/colab-harness-cred-module-20261218` | `a1fbc8e9e267` | 2026-12-17 | 1/12 | 0/47 |
| `fix/colab-integration3-20261215` | `65a67f0503e7` | 2026-12-15 | 0/61 | 0/97 |
| `fix/colab-integration4-20261215` | `1016ea914ec8` | 2026-12-15 | 0/59 | 0/95 |
| `fix/colab-migration-cooldown-20261218` | `2482e6c4a4d1` | 2026-12-17 | 0/39 | 0/75 |
| `fix/colab-provider-status-20261216` | `f1e517e96e4b` | 2026-12-15 | 0/57 | 0/93 |
| `fix/colab-test-admin-skip-20261215` | `214d0f4a70a3` | 2026-12-15 | 0/72 | 0/108 |
| `fix/cred-refresh-resign-20261217` | `0f1696bdd0f9` | 2026-12-17 | 0/38 | 0/74 |
| `fix/evidence-line-warn-20261215` | `f12fb4b49bda` | 2026-12-15 | 0/72 | 0/108 |
| `fix/evidence-line-warning-20261218` | `98bddb1d909f` | 2026-12-17 | 0/39 | 0/75 |
| `fix/executor-chromium-deps-20261215` | `8ae7bc7a4c72` | 2026-12-15 | 0/72 | 0/108 |
| `fix/executor-go-toolchain-20261215` | `ab7e55a54304` | 2026-12-15 | 0/72 | 0/108 |
| `fix/executor-go-toolchain-20261216` | `ab34e0f1d6d0` | 2026-12-15 | 0/58 | 0/94 |
| `fix/executor-telemetry-colab-producer-20261218` | `2b5f17a5901b` | 2026-12-17 | 1/12 | 0/47 |
| `fix/executor-unitsline-deploy-sync-20261216` | `6a4ddd75fa22` | 2026-12-15 | 0/45 | 0/81 |
| `fix/integrate-okx-sweep-20261217` | `6f1da6e4872a` | 2026-12-17 | 0/39 | 0/75 |
| `fix/kaggle-controller-autostart-20261217` | `d4248bcc1886` | 2026-12-17 | 0/39 | 0/75 |
| `fix/kaggle-stagger-backtest-20261218` | `a3afa50b58f3` | 2026-12-17 | 0/38 | 0/74 |
| `fix/kaggle-stagger-phase-20261215` | `c3d262363e59` | 2026-12-15 | 0/71 | 0/107 |
| `fix/merge-colab-after-fork-20261218` | `8a28058c0498` | 2026-12-17 | 0/22 | 0/58 |
| `fix/provisioning-4repo-20261217` | `af5361dcd6f4` | 2026-12-17 | 0/38 | 0/74 |
| `fix/okx-sweep-dead-lease-20261217` | `801d50841083` | 2026-12-17 | 1/46 | 0/81 |

### 3.4 未合冲突疑似（1）

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/73 | 2/109 |

`merge-tree --write-tree` 对 `main` 与 `beta` 均 rc=1（各 1 处 CONFLICT）。旧支（12-15），需人工 rebase/解冲突后再判。

### 3.5 被取代废弃疑似（5）

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `fix/colab-beta-main-align-20261218` | `4bd50ccc4faa` | 2026-12-18 | 28/0 | 2/10 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 12/0 | 1/25 |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/71 | 2/107 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/70 | 3/106 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/68 | 4/104 |

依据：
- `align`/`audit` 的目标是把 beta 提升/审计到 main；`align2`（保护支）已基于当前 `beta=bb2dd01` 完成 0 behind 的对齐并供 PR #6237，二者目的被覆盖。`align` 的独有文件多为旧版快照，仍需人工确认没有独有修复后再废弃。
- `integration` → `integration2` → `integration2-probe` 为同一集成链，前者是后者祖先；其组成提交（go-toolchain、test-admin-skip、evidence-line-warn、kaggle-stagger-phase 等）已分别合入 main/beta。链本身是历史合并结构，无新增内容证据。

### 3.6 未合有价值（13）

| 分支 | 头 | tip 日期 | main 前/后 | beta 前/后 |
|---|---|---|---|---|
| `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/1 | 1/37 |
| `fix/kaggle-shaping-sim-backtest-20261218` | `b396178dfcb1` | 2026-12-18 | 29/0 | 3/10 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/73 | 1/109 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/54 | 1/90 |
| `fix/merge-colab-batch-d-20261218` | `2b75d76a3d2e` | 2026-12-18 | 37/0 | 1/0 |
| `fix/merge-colab-batch-f-20261218` | `88d4f61239d0` | 2026-12-18 | 37/0 | 1/0 |
| `fix/merge-colab-batch-g-20261219` | `9d9ef1cea527` | 2026-12-18 | 38/0 | 2/0 |
| `fix/merge-colab-batch-c-20261218` | `f9159fb88b6c` | 2026-12-18 | 32/0 | 1/5 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/77 | 1/113 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/91 | 1/127 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/81 | 1/117 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/75 | 1/111 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/46 | 4/82 |

说明：`batch-c/d/f/g` 是 merge 结算报告支；其记录的合并动作已在 beta，残留的主要是报告提交（`batch-d/f/g` 对 beta 为 1/0、1/0、2/0，可直接 FF；`batch-c` 为 1/5，但 merge-tree clean）。

## 4. 价值排序与 merge 批建议（仅建议，本任务不执行）

排序综合考虑：是否代码/测试、是否 clean、是否近期、是否与 beta 重复。`+` 为相对 beta 的非等价提交数（`git cherry`）。

| 排名 | 分支@头 | 内容 | 价值 | 风险/可合性 | 建议 |
|---:|---|---|---|---|---|
| 1 | `fix/provision-auth403-20261218@35aed7770be7` | executor_lease/gitcred 修复 + 测试 + 报告 | 高 | clean（main/beta）；1 提交 | 先跑相关测试，合 beta |
| 2 | `fix/kaggle-shaping-sim-backtest-20261218@b396178dfcb1` | kaggle shaping 代码修复 + 72h 双槽回测脚本 + 测试/报告 | 高 | clean；3 提交 | 合 beta，跑 kaggle 回归 |
| 3 | `fix/cred-lane-bridge-version-20261215@c80f2ce07cb2` | cred bridge 版本/updater + 测试 + 报告 | 中高 | **CONFLICT**（main/beta 各 1）；旧支 | 单独 rebase 解冲突后再合 |
| 4 | `fix/executor-units-backtest-20261215@17a592ef0b96` | executor units 回测报告 + 262 行测试 | 中 | clean；1 提交 | 合 beta（测试证据） |
| 5 | `fix/executor-install-backtest-20261216@5d03e13f121b` | executor install 回测报告 + 测试增量 | 中 | clean；1 提交 | 合 beta（测试证据） |
| 6 | `fix/merge-colab-batch-d-20261218@2b75d76a3d2e` | 批 D merge 报告 | 中低 | clean；对 beta 可 FF | 报告入账批 |
| 7 | `fix/merge-colab-batch-f-20261218@88d4f61239d0` | 批 F no-op 报告 | 中低 | clean；对 beta 可 FF | 报告入账批 |
| 8 | `fix/merge-colab-batch-g-20261219@9d9ef1cea527` | 批 G ancestry no-op 报告（2 提交） | 中低 | clean；对 beta 可 FF | 报告入账批 |
| 9 | `fix/merge-colab-batch-c-20261218@f9159fb88b6c` | 批 C merge 报告 | 低中 | clean；beta+1/5 | 报告入账批（需 merge） |
| 10 | `investigate/colab-deploy-backtest-a336453-20261215@59c381031972` | 部署回测调查报告 | 低中 | clean；历史 | 归档或人工判后合 |
| 11 | `investigate/executor-units-verify-20261215@a56194f28f7a` | executor units 验证报告 | 低中 | clean；历史 | 归档或人工判后合 |
| 12 | `investigate/colab-beta-ready-d29ca34-20261215@5d11eb1c21ad` | beta readiness 调查 | 低 | clean；历史 | 归档或人工判后合 |
| 13 | `investigate/colab-beta-ready-dab7ddf-20261215@dd7169da6a49` | beta readiness 调查 | 低 | clean；历史 | 归档或人工判后合 |
| 14 | `fix/cred-beta-push-retest-20261216@98bc14208c81` | cred beta push 探针 dotfile | 低 | clean；旧支 | 先确认无保留价值，倾向废弃 |

### 建议批次

- **M1 报告入账批（目标 beta，零/低代码）**：`batch-d` → `batch-f` → `batch-g`（可 FF）→ `batch-c`（merge）。四支两两 `merge-tree` 均 CLEAN；建议逐支合，不合 main。
- **M2 代码/测试批（目标 beta）**：`provision-auth403` + `kaggle-shaping-sim-backtest`（两支互合 CLEAN）。合并前跑各自相关 pytest。
- **M3 冲突单支**：`cred-lane-bridge-version` 单独 rebase 到 beta、解 1 处冲突、跑测试后再合。
- **M4 测试证据批（目标 beta）**：`executor-units-backtest` + `executor-install-backtest`（两支互合 CLEAN）。
- **M5 归档/不合并**：`investigate/*` 4 支 + `cred-beta-push-retest`；先归档报告，不占 beta 历史。
- **待确认清理（需另行批准，本任务不删）**：`align`、`audit`、`integration`、`integration2`、`integration2-probe`。
- **保护不动**：`main`、`beta`、两个备份支；`align2` 走 PR #6237（合 main 时本质是 beta→main FF，不直推 main）。

## 5. 新问题

1. **分支堆积**：65 支中 36 支未合入 main，21 支 main/beta 均未合；`main` 落后 beta 36 个提交，长期靠 beta 承担集成。
2. **多头报告**：同一主题（kaggle shaping/stagger、cred、executor telemetry）散落在多个报告分支；15 支已合报告只是 tip 入账，另有 4 支 batch 结算报告仍未入 beta。
3. **未合冲突**：`fix/cred-lane-bridge-version-20261215` 对 main/beta 均冲突，且为 12-15 旧支，越晚处理越易腐化。
4. **历史集成链残留**：`integration`/`integration2`/`integration2-probe` 三支的组成提交已分别合入，链本身成冗余。
5. **对齐支重叠**：`align`/`audit` 与 protected `align2` 目的重叠，`align2` 已 0 behind beta；旧支若含独有修复需先人工确认。
6. **备份支危险**：`backup-20261207-local` 与 main/beta 各 19 处冲突且极旧，只可保护，不可自动合并。
7. **在飞状态不可判**：无实时 lane 注册表可核。除任务点名的 `align2` 外，其余近期 lane 支（如 batch-g）的“在飞”状态标 **UNKNOWN**，本报告不猜；它们有 DONE marker 但未被当作保护依据。
8. **无删除动作**：以上清理建议均未执行；按任务要求不合并、不删支。

## 6. 冒烟

**无冒烟。** 本任务为纯盘点报告：未改代码、未部署、未重启、未跑测试；祖先/冲突判定只用只读的 `merge-base`、`rev-list`、`cherry`、`merge-tree`。因此不能把“merge-tree CLEAN”当作运行测试通过。

## 7. 权限与清理

- 仅推送本支 `fix/branch-audit-colab-20261219`；未直推 `main`/`beta`，未 force，未删除任何远端分支。
- 未触碰共享 checkout `/work/colab-lab`；审计与报告均在 `/tmp/lane-keeper0048-colabaudit/` 唯一后缀目录内。
- 隔离 clone/worktree 保留作证据，不清理。

## 附录 A：ls-remote 原文（65 支，实测）

命令：`git ls-remote --heads https://github.com/stickland1101/colab-lab.git`，计数原文：

```text
$ git ls-remote --heads https://github.com/stickland1101/colab-lab.git | wc -l
65
```

完整输出（`<sha>\trefs/heads/<branch>`）：

```text
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
3b04c7892fa32fd0f43a424e48cd3705eec23afd	refs/heads/colab-lab-backup-20261207
e8c3c395f1bc22b0d21f0edf84960437314b9cc6	refs/heads/colab-lab-backup-20261207-local
f9b2616370884f1d910c66a646702e64de54801e	refs/heads/feat/executor-telemetry-colab-20261218
d61da98f3642e8a68e3d2792d5f79684a6e7a601	refs/heads/fix/canary-0fbf895-colab-lab-20261218
51995efa60c17fb5ce639f8f4103a3baac6b5a30	refs/heads/fix/canary-51995efb-colab-lab-20261218
f4a77cb67ed1276961dc966430389ec5e8b3e564	refs/heads/fix/canary-f4a77cb-colab-lab-20261218
4bd50ccc4faa8dc1a5daac0cb2c320cda90e0c79	refs/heads/fix/colab-beta-main-align-20261218
2ce4126d10666ab1c53f4ca53d27bb4410fd2f90	refs/heads/fix/colab-beta-main-align2-20261219
c458650bb058b8749a2f081e286258f6ab4d84e9	refs/heads/fix/colab-beta-main-audit-20261218
70bcbdff8c56e412263b13569baffbd90d3099e0	refs/heads/fix/colab-beta-promote-preflight-20261218
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
a1fbc8e9e267fb67a582d70929deb194ff1bdfcf	refs/heads/fix/colab-harness-cred-module-20261218
fe0f1034f42a93c4017e761e962409a204967636	refs/heads/fix/colab-integration-20261215
174af7ac688a7d010145455dbe65601096d66625	refs/heads/fix/colab-integration2-20261215
48ab97f736cd1c3fd3c93f8618573e833087e2c0	refs/heads/fix/colab-integration2-20261215-probe-b55e33c9
65a67f0503e75fd2073de18eb6d0bc5dbb6fe9f3	refs/heads/fix/colab-integration3-20261215
1016ea914ec8d69f2fad1c7ba751259a60be9916	refs/heads/fix/colab-integration4-20261215
2482e6c4a4d1ed2a6e6b4fad174dc9d2a6fe9037	refs/heads/fix/colab-migration-cooldown-20261218
129360bba71db9bf9ecd795e8c52c8fbb5ed5061	refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218
f1e517e96e4bc579942b19c7dc595eba27289fd2	refs/heads/fix/colab-provider-status-20261216
214d0f4a70a32d09e21d6ab10588b1776a3a3131	refs/heads/fix/colab-test-admin-skip-20261215
98bc14208c8137dc4aaee47fd8369b48191882fa	refs/heads/fix/cred-beta-push-retest-20261216
c80f2ce07cb28958a1622345f62bb05b492a7d7d	refs/heads/fix/cred-lane-bridge-version-20261215
0f1696bdd0f92b1941dec74d7622683962848cbb	refs/heads/fix/cred-refresh-resign-20261217
1f8e49cd76571c337a42b4850741eeb199e9bfb8	refs/heads/fix/cred-resign-refresh-main-20261218
2ed32aa2bec4610fab3500a3c553f2079abf7963	refs/heads/fix/dash-colab-provider-status-20261216
f12fb4b49bda1df78a2979ab6b2b713d831df543	refs/heads/fix/evidence-line-warn-20261215
98bddb1d909f2cabfdf0c0f6ee51e207ad5642f1	refs/heads/fix/evidence-line-warning-20261218
8ae7bc7a4c723ccb008a79446e84cb1db904782f	refs/heads/fix/executor-chromium-deps-20261215
ab7e55a543049b355ea0908c284416257d3341cf	refs/heads/fix/executor-go-toolchain-20261215
ab34e0f1d6d0268aa296bbff21e41f229b9547fb	refs/heads/fix/executor-go-toolchain-20261216
5d03e13f121b77bab1db1fda802308d85df8dba2	refs/heads/fix/executor-install-backtest-20261216
36efb81e9237f8e5a716f48c3f7b1415d98729d8	refs/heads/fix/executor-telemetry-colab-20261218
2b5f17a5901b24e0b8676eef7efcd2b47a1b65a6	refs/heads/fix/executor-telemetry-colab-producer-20261218
17a592ef0b96cc7beb725db1330529bed7b685a3	refs/heads/fix/executor-units-backtest-20261215
6a4ddd75fa220272afbe3220bdffa8edf4c28ff8	refs/heads/fix/executor-unitsline-deploy-sync-20261216
ef6ad3c644f053e0a0c8f290935beeeacb9be8da	refs/heads/fix/gitcred-dead-lease-20261218
6f1da6e4872af24aa7657507694988aa5929d351	refs/heads/fix/integrate-okx-sweep-20261217
d4248bcc188663957278241601d5f13212548a87	refs/heads/fix/kaggle-controller-autostart-20261217
a9e2b51dec1ab98f602b4c3530eb9af1359cd756	refs/heads/fix/kaggle-proactive-reclaim-20261218
59a720a0f23db16b1c7ce03cb5ab56c06d0bef00	refs/heads/fix/kaggle-shaping-backtest-20261218
1234619fed8e63be41e74de9b91cb4c39f7cb051	refs/heads/fix/kaggle-shaping-conflict-20261218
1ae337862a64108bb282da2c39ca3ea0101c7847	refs/heads/fix/kaggle-shaping-pushgap-20261218
b396178dfcb1b872ac8f371493a15f06180bbda2	refs/heads/fix/kaggle-shaping-sim-backtest-20261218
a3afa50b58f3e6b61aec25350568b7deef575969	refs/heads/fix/kaggle-stagger-backtest-20261218
c3d262363e5923d3f53efa7f58ca2dcff112c002	refs/heads/fix/kaggle-stagger-phase-20261215
27267fdf256e389a3e16ffe302ab5020a787b658	refs/heads/fix/kaggle-stagger-verify-20261216
8a28058c0498b930d145dd715154d7aacba40f40	refs/heads/fix/merge-colab-after-fork-20261218
f9159fb88b6c3c3b598f71dbbb7db92a4c18bf3e	refs/heads/fix/merge-colab-batch-c-20261218
2b75d76a3d2e392ca5fc8bb6fe924f27f8802b59	refs/heads/fix/merge-colab-batch-d-20261218
88d4f61239d015b913c3b25af24a1e04eade4402	refs/heads/fix/merge-colab-batch-f-20261218
9d9ef1cea527ca8155efaf2db52a00c306b6086b	refs/heads/fix/merge-colab-batch-g-20261219
cf83b6dde5eacf5783f9133bad40534e26b2f42f	refs/heads/fix/merge-colab-shaping-20261218
ee84a3da7c476a9db1b036ed96c746a6e04b5a88	refs/heads/fix/migration-preserve-work-20261215
801d50841083593427e0baaa22681e3d09e49085	refs/heads/fix/okx-sweep-dead-lease-20261217
35aed7770be7be7a513b8b4746b4ec8ed83e57be	refs/heads/fix/provision-auth403-20261218
af5361dcd6f423dab78cf85f2751be7278c17ba6	refs/heads/fix/provisioning-4repo-20261217
22d3a7678cff736edb1c1de7bf59a8ef0dd12319	refs/heads/fix/workspace-sync-newapi-outage-20261215
3c48de8731dbd8ce7960b99320d4b6074471e851	refs/heads/fix/workspace-sync-source-missing-20261218
5d11eb1c21ade2ce02d30af204303a57603752c4	refs/heads/investigate/colab-beta-ready-d29ca34-20261215
dd7169da6a49a46e7660468185364819d9faed4b	refs/heads/investigate/colab-beta-ready-dab7ddf-20261215
59c381031972324f0ab3ec4c66280c3abc507005	refs/heads/investigate/colab-deploy-backtest-a336453-20261215
a56194f28f7a70b4d3e9795180e751b65c65a3f9	refs/heads/investigate/executor-units-verify-20261215
d61da98f3642e8a68e3d2792d5f79684a6e7a601	refs/heads/main
```

## 附录 B：判定命令样本（均在隔离 clone 内只读执行）

```bash
# 0) 隔离与授权
git clone --mirror https://github.com/stickland1101/colab-lab.git colab-lab-audit.git
git -C colab-lab-audit.git ls-remote --get-url origin
# -> https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
git config --show-origin --get-regexp 'url\..*insteadof|credential\.helper'

# 1) 全量头与一致性
git ls-remote --heads https://github.com/stickland1101/colab-lab.git > ls-remote-heads.txt
wc -l ls-remote-heads.txt            # 65
git -C colab-lab-audit.git for-each-ref --format='%(objectname) %(refname:short)' refs/heads | sort -k2 > local-heads.txt
awk '{print $1" "$2}' ls-remote-heads.txt | sed 's#refs/heads/##' | sort -k2 > remote-heads.txt
diff remote-heads.txt local-heads.txt   # 空 -> REFS-MATCH

# 2) 祖先关系（rc=0 才是祖先）
git -C colab-lab-audit.git merge-base --is-ancestor <branch> refs/heads/main; echo rc=$?
git -C colab-lab-audit.git merge-base --is-ancestor <branch> refs/heads/beta; echo rc=$?
git -C colab-lab-audit.git rev-list --left-right --count refs/heads/main...<branch>
# 输出 left=main-only, right=branch-only；本报告换算为 ahead/behind

# 3) 独有提交/等价性
git -C colab-lab-audit.git log --reverse --format='%h %ci %an %s' refs/heads/main..<branch>
git -C colab-lab-audit.git cherry refs/heads/beta <branch>   # + 非等价，- 已有等价

# 4) 文件面与报告是否已入账
git -C colab-lab-audit.git diff --stat refs/heads/main...<branch>
git -C colab-lab-audit.git diff --name-status refs/heads/main...<branch>
git -C colab-lab-audit.git rev-parse <branch>:<path>
git -C colab-lab-audit.git rev-parse main:<path> beta:<path>
# 同 blob = 该文件已在目标分支入账

# 5) 冲突预判（git 2.43.0）
git -C colab-lab-audit.git merge-tree --write-tree refs/heads/main <branch>; echo rc=$?
git -C colab-lab-audit.git merge-tree --write-tree refs/heads/beta <branch>; echo rc=$?
# rc=0 CLEAN；rc=1 CONFLICT（输出含 CONFLICT 行）
```

判定纪律：`ls-remote` 为准；`is-ancestor` rc=0 才算已合；`merge-tree` rc=0 只代表可合，不代表测试通过；无法判定的“在飞”状态标 UNKNOWN，不猜。
