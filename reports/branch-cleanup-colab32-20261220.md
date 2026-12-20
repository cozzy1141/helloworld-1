# 分支清理 32 · colab-lab · 2026-12-20

- 任务支：`fix/cleanup-colab32-20261220`
- 基线：`beta@86130d3d488a`（本报告支的父提交）
- 快照：`2026-12-20T07:25Z` 首轮 `ls-remote`；`07:34Z` 复核无变化（无并发增删/推进）
- 标记：`CLEANUP-COLAB32-DONE`
- 性质：**纯报告 + 分支盘点**；未改生产代码，未合并任何分支，未删除任何远端分支

## 1. Gate0 落点与资源预检

- `hostname` = `86670f958b39`（12 位 hex，按规则**不单独据此判定沙箱**）。
- 正面证据：`/work` 存在，`/work/colab-lab` 为目标仓库，工作目录 `/work/colab-lab`；仓库 remote 为 broker 重写后的 `code.stickland.top`。
- 规则判定：hostname 不是 `hcss-ecs-47d5` 且 `/work` 存在 → **非 BLOCKED**。
- 磁盘：`df -h /work` → overlay 108G，可用 102G（预检）/ 100G（复核）≥ 20G，允许重活。
- 隔离目录：`/work/colab-lab-cleanup-colab32-1518`（repo + 分支短名 + 唯一后缀 1518）。
- 会话专属临时目录：`/tmp/lane-cleanup-colab32-1518/`。

## 2. 克隆配方与凭据

- 本机 `git config --global` 已有 4 条 `url.*.insteadOf` 重写（github https/ssh、cnb https/ssh）指向 `https://code.stickland.top/...`，并有 `credential.helper=!cred-git-helper`；未缺失，未手补。
- 使用 broker URL 完整克隆（非浅克隆，`--is-shallow-repository=false`），再 `git fetch origin '+refs/heads/*:refs/remotes/origin/*'`。
- 未匿名克隆私仓，未直连 github。

## 3. ls-remote 全清单快照

快照：`2026-12-20T07:25Z`，复核 `07:34Z` 完全一致（diff 无变化）。

- `refs/heads/*`：**18** 支
- `refs/pull/*/head`：**14** 个
- `refs/tags/*`：**0**
- 另有 `HEAD -> 3442365cf7d1`（= main）

18 个 head：`beta`、`colab-lab-backup-20261207`、`colab-lab-backup-20261207-local`、`fix/cleanup-colab16-20261220`、`fix/cleanup-colab5-20261219-fresh`、`fix/colab-beta-main-audit-20261218`、`fix/colab-integration-20261215`、`fix/colab-integration2-20261215`、`fix/colab-integration2-20261215-probe-b55e33c9`、`fix/cred-beta-push-retest-20261216`、`fix/cred-lane-bridge-version-20261215`、`fix/executor-units-backtest-20261215`、`fix/merge-colab-batch-bz-20261220`、`investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215`、`main`。

## 4. 逐支祖先判定与分类

判定：`git merge-base --is-ancestor <tip> origin/beta|origin/main`（Y=祖先）。领先/落后相对 beta。冲突预判：`git merge-tree --write-tree origin/beta <tip>`。

| 分支 | tip | β祖先 | main祖先 | 领先/落后β | 独有提交(非merge/merge) | merge-tree β | 分类与处置 |
|---|---|---|---|---|---|---|---|
| `main` | `3442365cf7d1` | N | Y | +3/-31 | - | - | 保护 · 基线，不删不合 |
| `beta` | `86130d3d488a` | Y | N | 0/0 | - | - | 保护 · 基线/合入目标 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | **Y** | **Y** | +0/-779 | 0/0 | - | 已合两线 · **备份保护，不删** |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | N | N | +3/-1226 | 3/0 | - | 未合 · **备份保护，不删** |
| `fix/cleanup-colab16-20261220` | `4738c1f2c007` | N | N | +1/-112 | 1/0 | **CONFLICT** add/add `CLEANUP_REPORT.md` | 清理报告支 · 保护；冲突仅报告文件 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | N | N | +1/-129 | 1/0 | **CONFLICT** add/add `reports/cleanup-colab5-20261219.md` | 清理报告支 · 保护；冲突仅报告文件 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | N | N | +1/-232 | 1/0 | CLEAN | 未合 · 有价值（审计报告） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | N | N | +2/-314 | 0/2 | CLEAN | 未合(祖先)；无独有非合并内容（全部内容已在 beta 历史）· 保留待判 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | N | N | +3/-313 | 0/3 | CLEAN | 同上 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | N | N | +4/-311 | 0/4 | CLEAN | 同上 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | N | N | +4/-289 | 4/0 | CLEAN | 未合 · 有价值（凭证重测探针+记录） |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | N | N | +2/-316 | 2/0 | **CONFLICT** content `harness/colab_templates.py` | 未合 · 有价值（修复+报告）；冲突，跳过不强解 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | N | N | +1/-316 | 1/0 | **CONFLICT** add/add `tests/test_executor_units_backtest_20261215.py` | 未合 · 有价值（executor 代码）；冲突，跳过不强解 |
| `fix/merge-colab-batch-bz-20261220` | `4407c3427eb6` | N | N | +1/0 | 1/0 | CLEAN | 未合（beta+1 报告提交）· **merge 批/在飞保护，不删** |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | N | N | +1/-324 | 1/0 | CLEAN | 未合 · **investigate 证据保护/有价值** |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | N | N | +1/-318 | 1/0 | CLEAN | 同上 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | N | N | +1/-320 | 1/0 | CLEAN | 同上 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | N | N | +1/-334 | 1/0 | CLEAN | 同上 |

分类汇总（18 个 head）：**保护 11**（main、beta、2 备份、2 清理报告支、merge 批 1、investigate 4）+ **未合有价值/待判 7**（审计 1、integration 3、凭证重测 1、凭证修复 1、executor 1）。其中合并冲突预判 **4** 支（2 支报告 add/add、1 支 `harness/colab_templates.py` 内容冲突、1 支测试 add/add）。

## 5. 已合未删支与删除执行（含 403）

- 已合 beta 或 main 的 head：`colab-lab-backup-20261207`（两线均为祖先）。
- 该支属**备份保护**，按"永不删"不执行删除。
- 可删判定式：`(tip 是 main 或 beta 祖先) AND 非保护 AND 仍在本轮 ls-remote`。
- 满足的可删候选：**0**。
- 删除尝试：**0**；删除真跑 rc：**N/A**。
- **403 清单：无**（本轮未执行任何删除，故无 403；非 403 被跳过）。
- 删除后复核：未删除；复核 `ls-remote` 与基线一致（18 heads / 14 pull refs）。

## 6. 供 PR 保护支（6959）

- `fix/colab-beta-main-fork-20261220` 已不在 `refs/heads/*` 清单中；其 PR 引用仍在：`refs/pull/14/head = 5fe92473fdab1c79fe0737e2988eaa3b76694cfb`。
- 祖先判定：`5fe9247` 是 `main` 祖先（PR #14 已并入 main），**不是 beta 祖先**。
- 按要求：**供 PR 保护，不删、不合并**（本轮未对其做任何删除或合并；也未把 main 内容合入 beta）。
- 与 6959 关联的分叉现状（观察）：main 领先 beta 3、落后 beta 31；本路不处理分叉。

## 7. 冒烟

**纯报告**：未修改生产代码或功能模块，无启动/关键路径/接口调用可跑；删除通路因 0 候选未执行（N/A）。因此本节无模块冒烟记录。

## 8. 新问题

**无。**

观察（非新问题）：main/beta 分叉仍在（main +3 / beta +31）；6959 的 head 已不存在但 PR14 引用保留；16 个非基线 head 均保留（保护或未合有待人工判定），未盲删。

## 9. 结论

- ls-remote 全清单已核；祖先判定逐支完成；无并发变化。
- 已合未删且非保护 = 0，未执行删除，403 清单为空。
- 未合并任何分支；未直推 main/beta；仅推本报告支。
- `CLEANUP-COLAB32-DONE`
