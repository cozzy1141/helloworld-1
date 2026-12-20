# CLEANUP-COLAB13-DONE：colab-lab 远端分支清理批 13

- Marker：`CLEANUP-COLAB13-DONE`
- 任务支（本报告支）：`fix/cleanup-colab13-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/colab-cleanup13-2248`（唯一后缀 `2248`）
- 会话临时目录：`/tmp/cleanup13-2248`
- 性质：**纯报告 + 分支盘点/删除通路探测**。未改生产代码或模块，未合并 main/beta，未直推 main/beta。
- 衔接：批 12（`reports/cleanup-colab12-20261219.md`，6701）= 21 支、可删候选 0、已删 0。本批以当前 `ls-remote` 实测快照为唯一基线，不沿用旧清单做删除判定。

## 0. 结论摘要

- 远端 head 实数（本 lane 分支已推送后）：**22** = 外部 21 + 本 lane 报告支 1（`git ls-remote --heads origin`，rc=0）。
- `main` = `2f16d16886bf9765b53e27245c3e960fae5a104a`；`beta` = `f66b090e9bf8dd8c1e326008d638e7bf474e1e56`。
- `main` 是 `beta` 的祖先（rc=0），`beta` 领先 `main` **34** 个提交，`main` 领先 `beta` **0**。
- 外部已合（main 或 beta 祖先）的非基线分支共 **2** 支：`colab-lab-backup-20261207`（备份保护）、`fix/colab-beta-promote-integrate2-20261219`（供 PR 保护，`refs/pull/11/head` 同 tip）。
- 本 lane 报告支在报告提交前也指向 main（故是 main 祖先），但属于**本 lane 在飞支**，不是清理对象；本报告提交后其 tip 前进。
- **可删候选 = 0**；本轮真实删除 = **0**。删除通路以自有分支 dry-run 探测：`rc=0`，随后 `ls-remote` 复核该支仍在。
- 新问题：**无**。并发观察：工作期间 `beta` 从 `f13431b` 前进到 `f66b090`，前序 `fix/cleanup-colab12-20261219` 被合入并删除；推送前又出现在飞 `fix/merge-colab-batch-aq-20261219`。本报告采用刷新后的 v3 快照。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；lane/task/trace = `0074978e`；`hostname` = `04c373a504aa`（12 位 hex，**不单独**作为沙箱证据，与租约环境、`/work` 租约目录合并判断） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true` |
| 磁盘 | `df -h /work`：可用 **107G**（≥20G，未触发容量拒绝） |
| remote | `/work/colab-lab` 的 `origin` = `https://code.stickland.top/<cred>/v1/git/git/github/stickland1101/colab-lab.git`（capability broker，非匿名直连 GitHub） |
| insteadOf | 已注入 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker。**无需手工补** |
| 凭据 | 走 capability broker；本报告不含任何凭据值 |
| 隔离 clone | `git clone <broker URL> /work/colab-cleanup13-2248` → rc=0；`git rev-parse --is-shallow-repository` = `false`；与 `/work/colab-lab` 不共享 checkout |
| refs 一致性 | 刷新后 `ls-remote --heads` 22 行与 clone 内 `refs/remotes/origin/*`（去掉 `origin/HEAD`）规范化后逐行 diff 为空：**REFS-MATCH-22-V3** |
| 取回方式 | 未 `--unshallow`、未 `--no-filter`、未 `--find-object`；祖先判定只用完整 commit 图 |

## 2. 远端快照（v3，本报告唯一基线）

- 时间：2026-12-19（UTC，约 15:03）
- `git ls-remote --heads origin`：`rc=0`，**22** 个 head（外部 21 + 本 lane 报告支）。
- `main` = `2f16d16886bf9765b53e27245c3e960fae5a104a`
- `beta` = `f66b090e9bf8dd8c1e326008d638e7bf474e1e56`
- 关系：`git merge-base --is-ancestor origin/main origin/beta` → rc=0；`git rev-list --left-right --count main...beta` → `0 34`。

并发快照变化（说明为何重新盘点）：

| 时点 | beta | head 差异 |
|---|---|---|
| v1（约 14:58） | `f13431b` | 21 支；含 `fix/cleanup-colab12-20261219`，不含本 lane 支 |
| v2（约 15:00） | `f66b090`（合入 cleanup12） | 21 支；`fix/cleanup-colab12-20261219` 已删；本 lane 支已建 |
| v3（约 15:03，推送前复核） | `f66b090` | 22 支；新增在飞 `fix/merge-colab-batch-aq-20261219`（`deecd008de3d`） |

### 2.1 PR refs 旁证

`git ls-remote origin 'refs/pull/*/head'`（rc=0）共 **13** 个 pull head。与当前分支 tip 逐一对上的只有：

- `refs/pull/11/head` = `1205839bc1f861fb47e6a9cda7ac6baac0d05f20` = `fix/colab-beta-promote-integrate2-20261219`

因此该支按“供 PR”保护，即使已是 main/beta 祖先也**永不删**。其余 pull head 当前没有同名远端分支。

## 3. 22 支全清单与判定（v3）

“前/后”= 该分支相对目标的独有 / 落后提交数（ahead/behind）。

| # | 分支 | tip | tip 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定/动作 |
|---:|---|---|---|---:|---:|---|---|---|
| 1 | `main` | `2f16d16886bf` | 2026-12-19 | 0/0 | 0/34 | YES | YES | **保护**：基线 |
| 2 | `beta` | `f66b090e9bf8` | 2026-12-19 | 34/0 | 0/0 | no | YES | **保护**：基线 |
| 3 | `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/667 | 0/701 | YES | YES | **保护**：备份（已合也不删） |
| 4 | `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/1114 | 3/1148 | no | no | **保护**：备份 |
| 5 | `fix/cleanup-colab13-20261219` | `2f16d16886bf` | 2026-12-19 | 0/0 | 0/34 | YES | YES | **保护**：本 lane 报告支（报告提交前 tip=main；非清理对象） |
| 6 | `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | 2026-12-19 | 1/17 | 1/51 | no | no | 保留：独有提交，无合并证明 |
| 7 | `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 2026-12-18 | 2/95 | 2/129 | no | no | **保护**：在飞/供 PR（映射未证实） |
| 8 | `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 1/120 | 1/154 | no | no | 保留：独有提交，无合并证明 |
| 9 | `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 2026-12-19 | 0/33 | 0/67 | YES | YES | **保护**：供 PR（`refs/pull/11/head`；已合也不删） |
| 10 | `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/202 | 2/236 | no | no | 保留：独有提交，无合并证明 |
| 11 | `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/201 | 3/235 | no | no | 保留：独有提交，无合并证明 |
| 12 | `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/199 | 4/233 | no | no | 保留：独有提交，无合并证明 |
| 13 | `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/177 | 4/211 | no | no | 保留：独有提交，无合并证明 |
| 14 | `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/204 | 2/238 | no | no | 保留：独有提交，无合并证明 |
| 15 | `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/185 | 1/219 | no | no | 保留：独有提交，无合并证明 |
| 16 | `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/204 | 1/238 | no | no | 保留：独有提交，无合并证明 |
| 17 | `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/132 | 1/166 | no | no | 保留：独有提交，无合并证明 |
| 18 | `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/212 | 1/246 | no | no | **保护**：investigate |
| 19 | `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/206 | 1/240 | no | no | **保护**：investigate |
| 20 | `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/208 | 1/242 | no | no | **保护**：investigate |
| 21 | `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/222 | 1/256 | no | no | **保护**：investigate |
| 22 | `fix/merge-colab-batch-aq-20261219` | `deecd008de3d` | 2026-12-19 | 35/0 | 1/0 | no | no | **保护**：merge 系在飞（推送前新增） |

计数核对：22 = 保护 12 + 保留/待 owner 决定 10。全部祖先判定均成功（无缺对象，无 UNKNOWN 祖先结果）。

## 4. 保护清单（12 支）

| 类别 | 分支 |
|---|---|
| 基线 | `main`、`beta` |
| 备份 | `colab-lab-backup-20261207`、`colab-lab-backup-20261207-local` |
| investigate | `investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215` |
| 供 PR / 在飞 / 本 lane | `fix/colab-beta-promote-integrate2-20261219`（供 PR）、`fix/colab-beta-main-align2-20261219`（在飞/映射未证实）、`fix/merge-colab-batch-aq-20261219`（merge 系在飞）、`fix/cleanup-colab13-20261219`（本 lane 报告支） |

## 5. 已合未删分支核实（外部支）

| 分支 | tip | 祖先证明 | 保护原因 | 删除 |
|---|---|---|---|---|
| `colab-lab-backup-20261207` | `3b04c7892fa3` | main YES / beta YES | 备份 | 否 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | main YES / beta YES | 供 PR（`refs/pull/11/head`） | 否 |

外部已合非基线 = 2，全部受保护，非保护可删候选 = 0。本 lane 报告支自身在报告提交前也是 main 祖先，但按“本 lane 在飞”保护并排除。

## 6. 删除执行与复核

可删公式：`(main 祖先 OR beta 祖先) AND 非保护 AND 仍在 ls-remote`

| 项 | 结果 |
|---|---|
| main 的祖先（非基线、外部） | `colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |
| beta 的祖先（非基线、外部） | `colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |
| 祖先已合且非保护（删除候选） | **0** |
| 本轮已删 | **0** |
| 真实分支删除真跑 rc | **N/A**（无候选，未对任何真实分支执行删除） |
| 删除通路 dry-run 探针 | 自有报告支 `rc=0`（见第 7 节；dry-run 无删除效果） |
| 删后 `ls-remote` 复核 | 外部支仍为快照中的 21 支；加本 lane 支共 **22**，无分支被删 |

说明：本批没有“已合、非保护”的外部支，因此不执行真实删除；删除通路只用自有报告支做 dry-run 验证，避免误删受保护分支。

## 7. 冒烟节

纯报告批，未改生产模块。真跑相关 CLI（分支盘点与删除通路），结果如下（已脱敏，无凭据）。

模块/入口：`git ls-remote`（盘点/复核）、`git push --dry-run --delete`（删除通路，无实际删除）。

```text
$ cd /work/colab-cleanup13-2248 && git ls-remote --heads origin | wc -l
22
lsremote_rc=0
```

（22 = 外部 21 + 本 lane 报告支 1。）

以下在本 lane 分支已推送到远端后执行；探针时该支 tip 为 `2f16d16`（本报告提交前）。

```text
$ cd /work/colab-cleanup13-2248 && git push --dry-run origin --delete fix/cleanup-colab13-20261219
To https://code.stickland.top/<cred>/...
 - [deleted]         fix/cleanup-colab13-20261219
dryrun_rc=0
```

```text
$ cd /work/colab-cleanup13-2248 && git ls-remote origin refs/heads/fix/cleanup-colab13-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a	refs/heads/fix/cleanup-colab13-20261219
readback_rc=0
```

dry-run 后复核该支仍在，确认探针没有删除效果。

## 8. 新问题节

无新增阻断问题。并发观察：远端并发合并/删除会使 head 清单在批次之间变化（本批 v1→v2：beta 前进、cleanup12 支被删；v2→v3：新增在飞 merge 支 `fix/merge-colab-batch-aq-20261219`）。新增支未合入 main/beta，按在飞保护，不改变可删候选 0 的结论。本批每次判定都以当次 `ls-remote` 快照为准，不盲删。

## 9. 推送与自核

- 本报告支：`fix/cleanup-colab13-20261219`（只推此支；未推 main/beta）。
- 推送后以 `git ls-remote origin refs/heads/fix/cleanup-colab13-20261219` 自核 head，结果见本 lane 的 done 通知（含 commit）。
