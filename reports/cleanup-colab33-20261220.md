# CLEANUP-COLAB33-DONE: colab-lab 分支清理续批 33

- Marker：`CLEANUP-COLAB33-DONE`
- 任务支（本报告支）：`fix/cleanup-colab33-20261220`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-20
- 隔离 clone：`/work/colab-cleanup33-1633`
- 会话临时目录：`/tmp/.pi/agent/sessions/tmp`
- 起始时间：`2026-12-20T03:44:55Z`；结算快照：`2026-12-20T03:47:54Z`（30 分钟内）

## 0. Gate0

| 条件 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；沙箱证据为 `/work` 租约目录 + 隔离 clone，不以 12 位 hex 主机名单独证明 | PASS |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `git remote get-url origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条见下 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 6.9G 101G 7% /`（可用 101G ≥ 20G） | PASS |

insteadOf 原文：

```text
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

未触发“无 `/work` / checkout 缺失”的绕行分支。隔离 clone 由 broker URL 完整克隆，`git rev-parse --is-shallow-repository` → `false`；未使用 `--no-filter`、`--unshallow`、`--find-object`。

## 1. 远端快照与并发变化

- 首快照 `2026-12-20T03:44:55Z`：`git ls-remote --heads origin` rc=0，**15** 个 head；`main=3442365cf7d16071622ea9a1b4e29a8b9b739968`，`beta=be46510571e2ecd6526e009449fa3b778afdc93f`。
- 运行期间有其它 lane 并发操作：`fix/merge-colab-batch-bo-20261220` 被删除、`beta` 前进到 `be46510571e2ecd6526e009449fa3b778afdc93f`。这些并发变化不是本 lane 的删除结果。
- 结算快照 `2026-12-20T03:47:54Z`：**15** 个 head；`main=3442365cf7d16071622ea9a1b4e29a8b9b739968`，`beta=be46510571e2ecd6526e009449fa3b778afdc93f`。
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
|---|---:|---:|---:|---:|---:|---|
| `colab-lab-backup-20261207` | `3b04c7892fa3` | Y | Y | 0 | 0 | 备份保护 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | no | no | 3 | 3 | 备份保护 |
| `fix/cleanup-colab16-20261220` | `4738c1f2c007` | no | no | 1 | 1 | 报告支，未证保留 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | no | no | 1 | 1 | 报告支，未证保留 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | no | no | 1 | 1 | 未证保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | no | no | 4 | 4 | 未证保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | no | no | 2 | 2 | 未证保留 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | no | no | 1 | 1 | 未证保留 |
| `fix/merge-colab-batch-cd-20261220` | `e2c95f52361b` | no | no | 47 | 1 | merge 批/在飞保护 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | no | no | 1 | 1 | investigate 保护 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | no | no | 1 | 1 | investigate 保护 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | no | no | 1 | 1 | investigate 保护 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | no | no | 1 | 1 | investigate 保护 |

除 `main`、`beta` 外，当前无“已证祖先且非保护”的 fix 支。

## 3. 删除执行、复核与冒烟

删除前 preflight：分支仍在，已核实所有 fix 支均非 `origin/main` / `origin/beta` 祖先；所有分支符合保护口径或“未证”而被保留。

**冒烟（模块：纯清理报告 / 确切命令 / 结果原文脱敏 / rc）**

- 本轮无真实删除执行，故无 dry-run/真调用删除冒烟。
- 纯清理报告注明：无冒烟或真跑相关CLI（本次清理删支 0，仅执行 ancestry 判定与报告）。

删后复核：

```text
$ git ls-remote --heads origin > heads-after.txt
post_lsremote_rc=0
branch_still_present=YES（所有原分支因保护或未证而保留）
heads_after=15
```

- 本轮真实删除：**0** 支（上限 60，未超）。
- 删后所有分支因保护口径或未证祖先而保留于远端；无任意盲删行为。
- 未遇到 403；未对任何其它分支执行删除。

## 4. 支推清单

- 本 lane 推送：仅 `fix/cleanup-colab33-20261220`（本报告支，marker 提交）。
- 远端删除：无（未执行任何分支删除）。
- 未推送/未改动 `main`、`beta`；未合并任何分支。

## 5. 新问题

无。

观察（非新问题）：运行期间远端分支与 `beta` 有并发变化（删 `bo`、beta 前进），说明清理必须“删除前重新核验”，本 lane 已对唯一候选执行 preflight 后才删除。