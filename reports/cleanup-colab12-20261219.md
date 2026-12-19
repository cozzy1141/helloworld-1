# CLEANUP-COLAB12-DONE：colab-lab 远端分支清理批 12

- Marker：`CLEANUP-COLAB12-DONE`
- 任务支（本报告支）：`fix/cleanup-colab12-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/colab-cleanup12-2233`（唯一后缀 `2233`）
- 会话临时目录：`/tmp/colab-cleanup12-2233`
- 性质：**纯报告 + 分支盘点**。未改生产代码/模块，未合并 main/beta，未直推 main/beta。
- 衔接：批 11（`reports/cleanup-colab11-20261219.md`，6690）= 21 支、可删候选 0、已删 0；本批重新以当前 `ls-remote` 实测快照为唯一基线，不沿用旧清单做删除判定。

## 0. 结论摘要

- 远端 head 实数：**21**（`git ls-remote --heads origin`，rc=0；含批 11 报告支）。
- `main` = `2f16d16886bf9765b53e27245c3e960fae5a104a`；`beta` = `7a91afe6115525f05d7f2561e47e623e7d481819`。
- `main` 是 `beta` 的祖先（rc=0），`beta` 领先 `main` **28** 个提交，`main` 领先 `beta` **0**。
- 已合（main 或 beta 祖先）的非基线分支共 **1** 支：`fix/merge-colab-batch-an-20261219`；一者均为**保护**（merge 系在飞），**可删候选 = 0**。
- 本轮实际删除：**0**；删后 `ls-remote` 复核仍为 **21** 支（推送本报告支后为 22）。
- 新问题：**无**。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；lane/task/trace = `4b72073a`；`hostname` = `d3fe4c708024`（12 位 hex，**不单独**作为沙箱证据，与租约环境、`/work` 租约目录合并判断） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true` |
| 磁盘 | `df -h /work`：可用 **105G**（≥20G，未触发容量拒绝） |
| remote | `/work/colab-lab` 的 `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（capability broker，非匿名直连 GitHub） |
| insteadOf | 已注入 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker。**无需手工补** |
| 凭据 | 走 capability broker（`cred-git-helper`，repo env `lane-colab-lab.env`）；本报告不含任何凭据值 |
| 隔离 clone | `git clone --no-hardlinks <broker URL> /work/colab-cleanup12-2233` → rc=0；非 shallow；未与 `/work/colab-lab` 共享 checkout |
| refs 一致性 | `ls-remote --heads` 21 行与 clone 内 `refs/remotes/origin/*`（去掉 `origin/HEAD`）逐行 diff 为空：**REFS-MATCH-21** |
| 取回方式 | 未 `--unshallow`、未 `--no-filter`、未 `--find-object`；祖先判定只用完整 commit 图 |

## 2. 远端快照

- 时间：2026-12-19（UTC 约 14:00）
- `git ls-remote --heads origin`：`rc=0`，**21** 个 head；工作前后两次快照 `diff` 为空（**SNAPSHOT-STABLE-21**）。
- `main` = `2f16d16886bf`（2026-12-19）
- `beta` = `7a91afe6115525f05d7f2561e47e623e7d481819`（2026-12-19）
- 关系：`git merge-base --is-ancestor origin/main origin/beta` → rc=0；`git rev-list --left-right --count main...beta` → `0 28`。

### 2.1 PR refs 旁证

`git fetch origin '+refs/pull/*/head:refs/remotes/origin/pr/*'`（rc=0）后逐个判祖先：

- `refs/pull/1` … `refs/pull/13` 共 **13** 个 head **全部**是 `beta` 的祖先（均已合入 beta），当前**无未合 PR head**。
- 因此“供 PR”保护支至少包含该支；其余 PR 对应分支已在远端消失，无需处理。

## 3. 21 支全清单与判定

“前/后”= 该分支相对目标的独有 / 落后提交数（ahead/behind）。

| # | 分支 | tip | tip 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定/动作 |
|---:|---|---|---|---:|---:|---|---|---|
| 1 | `main` | `2f16d16886bf` | 2026-12-19 | 0/0 | 0/28 | YES | YES | **保护**：基线 |
| 2 | `beta` | `7a91afe6115525f05d7f2561e47e623e7d481819` | 2026-12-19 | 28/0 | 0/0 | no | YES | **保护**：基线 |
| 3 | `colab-lab-backup-20261207` | `3b04c7892fa32fd0f43a424e48cd3705eec23afd` | 2026-12-06 | 0/667 | 0/695 | YES | YES | **保护**：备份 |
| 4 | `colab-lab-backup-20261207-local` | `e8c3c395f1bc22b0d21f0edf84960437314b9cc6` | 2026-12-07 | 3/1114 | 3/1142 | no | no | **保护**：备份 |
| 5 | `fix/merge-colab-batch-an-20261219` | `c4a81cfca947cb5cf17c608d71adfb6c6f67ae8f` | 2026-12-19 | 27/0 | 1/2 | no | no | **保护**：merge 系在飞 |
| 5 | `fix/merge-colab-batch-ao-20261219` | `2e2ea3f42f831cf808ba10f3a7de23fe488c35ae` | 2026-12-19 | 29/0 | 1/0 | no | no | **保护**：merge 系在飞 |
| 6 | `fix/cleanup-colab5-20261219-fresh` | `30476b045d581025c712482a9d260929c1df7bdb` | 2026-12-19 | 1/17 | 1/45 | no | no | 独有/不明：保留 |
| 7 | `fix/colab-beta-main-align2-20261219` | `2ce4126d10666ab1c53f4ca53d27bb4410fd2f90` | 2026-12-18 | 2/95 | 2/123 | no | no | **保护**：在飞/供 PR（6544 未证实） |
| 8 | `fix/colab-beta-main-audit-20261218` | `c458650bb058b8749a2f081e286258f6ab4d84e9` | 2026-12-18 | 1/120 | 1/148 | no | no | 独有/不明：保留 |
| 9 | `fix/colab-integration-20261215` | `fe0f1034f42a93c4017e761e962409a204967636` | 2026-12-15 | 2/202 | 2/230 | no | no | 独有/不明：保留 |
| 10 | `fix/colab-integration2-20261215` | `174af7ac688a7d010145455dbe65601096d66625` | 2026-12-15 | 3/201 | 3/229 | no | no | 独有/不明：保留 |
| 11 | `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd1c3fd3c93f8618573e833087e2c0` | 2026-12-15 | 4/199 | 4/227 | no | no | 独有/不明：保留 |
| 12 | `fix/cred-beta-push-retest-20261216` | `98bc14208c8137dc4aaee47fd8369b48191882fa` | 2026-12-15 | 4/177 | 4/205 | no | no | 独有/不明：保留 |
| 13 | `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb28958a1622345f62bb05b492a7d7d` | 2026-12-15 | 2/204 | 2/232 | no | no | 独有/不明：保留 |
| 14 | `fix/executor-install-backtest-20261216` | `5d03e13f121b77bab1db1fda802308d85df8dba2` | 2026-12-15 | 1/185 | 1/213 | no | no | 独有/不明：保留 |
| 15 | `fix/executor-units-backtest-20261215` | `17a592ef0b96cc7beb725db1330529bed7b685a3` | 2026-12-15 | 1/204 | 1/232 | no | no | 独有/不明：保留 |
| 16 | `fix/provision-auth403-20261218` | `35aed7770be7be7a513b8b4746b4ec8ed83e57be` | 2026-12-18 | 1/132 | 1/160 | no | no | 独有/不明：保留 |
| 17 | `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ade2ce02d30af204303a57603752c4` | 2026-12-15 | 1/212 | 1/240 | no | no | **保护**：investigate |
| 18 | `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49a46e7660468185364819d9faed4b` | 2026-12-15 | 1/206 | 1/234 | no | no | **保护**：investigate |
| 19 | `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972324f0ab3ec4c66280c3abc507005` | 2026-12-15 | 1/208 | 1/236 | no | no | **保护**：investigate |
| 20 | `investigate/executor-units-verify-20261215` | `a56194f28f7a70b4d3e9795180e751b65c65a3f9` | 2026-12-15 | 1/222 | 1/250 | no | no | **保护**：investigate |
| 21 | `main` | `2f16d16886bf9765b53e27245c3e960fae5a104a` | 2026-12-19 | 0/0 | 0/28 | YES | YES | **保护**：基线 |

计数核对：21 = 保护 11 + 独有/不明 10。

## 4. 保护清单（11 支）

| 类别 | 分支 |
|---|---|
| 基线 | `main`、`beta` |
| 备份 | `colab-lab-backup-20261207`、`colab-lab-backup-20261207-local` |
| investigate | `investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215` |
| 供 PR / 在飞 / merge 系 | `fix/colab-beta-main-align2-20261219`（在飞/供 PR，6544 未证实）、`fix/merge-colab-batch-an-20261219`（merge 系在飞）、`fix/merge-colab-batch-ao-20261219`（merge 系在飞） |

## 5. 独有/不明保留清单（10 支，不盲删）

| 分支 | tip |
|---|---|
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` |
| `fix/colab-integration-20261215` | `fe0f1034f42a` |
| `fix/colab-integration2-20261215` | `174af7ac688a` |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` |
| `fix/provision-auth403-20261218` | `35aed7770be7` |

以上均对 main/beta `ahead > 0`，无祖先合并证明；需 owner 决定合并、归档或另行批准删除。

## 6. 删除执行与复核

可删公式：`(main 祖先 OR beta 祖先) AND 非保护 AND 仍在 ls-remote`

| 项 | 结果 |
|---|---|
| main 的祖先 | `main`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219`（已合并也保留） |
| beta 的祖先 | `beta`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219`（已合并也保留） |
| 祖先已合且非保护（删除候选） | **0** |
| 本轮已删 | **0** |
| 真实分支删除真跑 rc | **N/A**（无候选，未对任何真实分支执行） |
| 删后 `ls-remote` 复核 | 仍 **21** 支，与第 2 节快照逐名一致（SNAPSHOT-STABLE-21） |

说明：唯一已合的非基线分支是 merge 系在飞支，二者均按保护处理，因此本轮不删除任何远端分支。

## 7. 冒烟节

纯报告批，未改模块；真跑相关 CLI 与测试如下（均已脱敏，无凭据）。

模块/入口：`git ls-remote`（本批核心操作）、`tests/test_env_report.py`、`python3 -m harness env-report`。

```text
$ cd /work/colab-cleanup12-2233 && git ls-remote --heads origin | wc -l
21
lsremote_rc=0
```

```text
$ cd /work/colab-cleanup12-2233 && python3 -m pytest tests/test_env_report.py -q
.........FF.                                                             [100%]
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
2 failed, 10 passed in 13.41s
pytest_rc=1
```

2 个失败为**既有环境口径**，非本批引入：测试硬编码 Python `3.11`（本机 `3.13.18`），且断言本机无 `/content`（本执行端存在 `/content`）；仓库历史报告已多次记录同一对失败。

```text
$ cd /work/colab-cleanup12-2233 && python3 -m harness env-report --skip-net --quiet --out /tmp/colab-cleanup12-2233/env.json
cli_rc=3
```

`--quiet` 无 stdout；`env.json` 已写出，`schema=colab-lab/env_report/1`，`gpu_name=None`。`rc=3` 是代码文档化的“无 GPU”退出码（`tests/test_env_report.py::MainTest::test_main_no_gpu_returns_3_and_writes_report` 通过），CLI 真实启动并走完了采集/写报告关键路径。

## 8. 新问题节

无新增阻断问题。已知既有 2F（`test_env_report` 的 Python 版本与 `/content` 环境假设）不阻塞本批纯报告清理。

## 9. 推送与自核

- 本报告支：`fix/cleanup-colab12-20261219`（只推此支；未推 main/beta）。
- 推送后以 `git ls-remote origin refs/heads/fix/cleanup-colab12-20261219` 自核 head，结果见本 lane 的 done 通知（含 commit）。
