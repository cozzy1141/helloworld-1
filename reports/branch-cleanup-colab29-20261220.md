# CLEANUP-COLAB29-DONE: colab-lab 分支清理续批 29

- Marker：`CLEANUP-COLAB29-DONE`
- 任务支（本报告支）：`fix/cleanup-colab29-20261220`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-20
- 隔离 clone：`/work/colab-cleanup29-1133`
- 会话临时目录：`/tmp/cleanup29-fmwLpn`
- 起始时间：`2026-12-20T03:44:55Z`；结算快照：`2026-12-20T03:47:54Z`（30 分钟内）

## 0. Gate0

| 条件 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `de3778cb8c04`；租约凭据环境 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；沙箱证据为 `/work` 租约目录 + 隔离 clone，不以 12 位 hex 主机名单独证明 | PASS |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `git remote get-url origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条见下 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 2.9G 105G 3% /`（可用 105G ≥ 20G） | PASS |

insteadOf 原文：

```text
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

未触发“无 `/work` / checkout 缺失”的绕行分支。隔离 clone 由 broker URL 完整克隆，`git rev-parse --is-shallow-repository` → `false`；未使用 `--no-filter`、`--unshallow`、`--find-object`。

## 1. 远端快照与并发变化

- 首快照 `2026-12-20T03:44:55Z`：`git ls-remote --heads origin` rc=0，**26** 个 head；`main=2f16d16886bf9765b53e27245c3e960fae5a104a`，`beta=9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`。
- 运行期间有其它 lane 并发操作：`fix/merge-colab-batch-bm-20261220` 被删除、`fix/merge-colab-batch-bo-20261220` 新建、`beta` 前进到 `1375b09df915b0b8c1d394d998af790f3f9c6273`。这些并发变化不是本 lane 的删除结果。
- 结算快照 `2026-12-20T03:47:54Z`：**25** 个 head；`main=2f16d16886bf9765b53e27245c3e960fae5a104a`，`beta=1375b09df915b0b8c1d394d998af790f3f9c6273`。
- `git rev-list --left-right --count origin/main...origin/beta` → `0	74`（main 是 beta 祖先，提升方向 beta → main）。

## 2. 逐支核验

判定式：

```text
git merge-base --is-ancestor <branch-tip> origin/main; echo $?   # rc=0 即 main 祖先
git merge-base --is-ancestor <branch-tip> origin/beta; echo $?   # rc=0 即 beta 祖先
git rev-list --count origin/main..<branch-tip>
git rev-list --count origin/beta..<branch-tip>
可删 = (main 祖先 OR beta 祖先) AND 是 fix 支 AND 非保护 AND 删除前仍在 ls-remote
```

保护口径：`main`、`beta`、`*backup*`、`live/*`（远端不存在）、在飞、供 PR、investigate、merge 批、清理报告支，以及所有未证分支。

| 分支 | tip(12) | main 祖先 | beta 祖先 | ahead main | ahead beta | 处置 |
|---|---|---:|---:|---:|---:|---|
| `colab-lab-backup-20261207` | `3b04c7892fa3` | Y | Y | 0 | 0 | 备份保护 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | no | no | 3 | 3 | 备份保护 |
| `fix/cleanup-colab16-20261220` | `4738c1f2c007` | no | no | 1 | 1 | 报告支，未证保留 |
| `fix/cleanup-colab19-20261220` | `5a6421f24fae` | no | no | 1 | 1 | 报告支，未证保留 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | no | no | 1 | 1 | 报告支，未证保留 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | no | no | 1 | 1 | 未证保留 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | Y | Y | 0 | 0 | 供 PR 保护（tip = `refs/pull/11/head`） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | no | no | 2 | 2 | 未证保留 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | no | no | 3 | 3 | 未证保留 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | no | no | 4 | 4 | 未证保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | no | no | 4 | 4 | 未证保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | no | no | 2 | 2 | 未证保留 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | no | no | 1 | 1 | 未证保留 |
| `fix/executor-telemetry-rotation-20261220` | `785adddcb47b` | no | no | 2 | 2 | 在飞保护（20261220） |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | no | no | 1 | 1 | 未证保留 |
| `fix/merge-colab-batch-bi-20261220` | `83904bc4b8ec` | no | no | 68 | 1 | merge 批/在飞保护 |
| `fix/merge-colab-batch-bl-20261220` | `9763b4fb0f5c` | no | no | 73 | 1 | merge 批/在飞保护 |
| `fix/merge-colab-batch-bo-20261220` | `2b6537949807` | no | no | 75 | 1 | merge 批/在飞保护（运行中新出现） |
| `fix/provision-auth403-20261218` | `35aed7770be7` | no | no | 1 | 1 | 未证保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | no | no | 1 | 1 | investigate 保护 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | no | no | 1 | 1 | investigate 保护 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | no | no | 1 | 1 | investigate 保护 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | no | no | 1 | 1 | investigate 保护 |

除 `main`、`beta` 外，当前唯一“已证祖先且非保护”的 fix 支为：

| 分支 | tip | main 祖先 | beta 祖先 | 处置 |
|---|---|---:|---:|---|
| `fix/kaggle-push-filenotfound-20261220` | `ed4611f6e4e83947750916d7943ff6484c03d632` | no（rc=1） | **YES（rc=0）** | 已删（见下节） |

该支 tip 不在任何 `refs/pull/*/head` 中，不是备份/investigate/merge 批，且已完整包含于 beta（`origin/beta..tip` 计数 0）。

## 3. 删除执行、复核与冒烟

删除前 preflight（`2026-12-20T03:46:23Z`）：分支仍在，tip=`ed4611f6e4e83947750916d7943ff6484c03d632`；`merge-base --is-ancestor tip origin/beta` → `rc=0`；对 `origin/main` → `rc=1`；无 pull head 与该 tip 相同。

**冒烟（模块：远端分支删除通路 / 确切命令 / 结果原文脱敏 / rc）**

dry-run：

```text
$ git push --dry-run origin --delete fix/kaggle-push-filenotfound-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/kaggle-push-filenotfound-20261220
dryrun_rc=0
```

真调用：

```text
$ git push origin --delete fix/kaggle-push-filenotfound-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/kaggle-push-filenotfound-20261220
delete_rc=0
```

删后复核：

```text
$ git ls-remote --heads origin > heads-after.txt
post_lsremote_rc=0
branch_still_present=NO
heads_after=25
```

- 本轮真实删除：**1** 支（上限 60，未超）。
- 删后该支在 `ls-remote` 中消失；head 总数仍为 25 是因为并发 lane 同时新增了 `fix/merge-colab-batch-bo-20261220`（删 1、增 1）。
- 未遇到 403；未对任何其它分支执行删除。

## 4. 支推清单

- 本 lane 推送：仅 `fix/cleanup-colab29-20261220`（本报告支，marker 提交）。
- 远端删除：`fix/kaggle-push-filenotfound-20261220`（已证 beta 祖先）。
- 未推送/未改动 `main`、`beta`；未合并任何分支。

## 5. 新问题

无。

观察（非新问题）：运行期间远端分支与 `beta` 有并发变化（删 `bm`、增 `bo`、beta 前进），说明清理必须“删除前重新核验”，本 lane 已对唯一候选执行 preflight 后才删除。

## 6. 结算

- 分支 `fix/cleanup-colab29-20261220` 已推，marker 为 `CLEANUP-COLAB29-DONE`。
- **已结算待合**（settled pending merge）：报告与清理结论待合入 `main`/`beta`；合并后才算完成。
- 汇总：已证祖先 fix 支删除 1；删除后其余 25 个 head（含 `main`/`beta`）均因保护或未证而保留（不含本报告支）；未盲删。
