# CLEANUP-COLAB10-DONE：colab-lab 远端分支清理批 10

- Marker：`CLEANUP-COLAB10-DONE`
- 任务支（本报告支）：`fix/cleanup-colab10-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/colab-cleanup10-2133`（唯一后缀 `2133`）
- 会话临时目录：`/tmp/colab-cleanup10-2133`
- 性质：**纯报告 + 分支盘点**。未改生产代码/模块，未合并 main/beta，未直推 main/beta。
- 前置：批 9（6676）报告不在当前工作树 `reports/` 内；本批以当前 `ls-remote` 实测快照为唯一基线，不沿用旧清单做删除判定。

## 0. 结论摘要

- 远端 head 实数：**21**（`git ls-remote --heads origin`，rc=0）。
- `main` = `2f16d16886bf9765b53e27245c3e960fae5a104a`；`beta` = `de7c86dd1e9565ec12fe2c4b01feba37598a5dc3`。
- 本快照中 `main` 是 `beta` 的祖先，`beta` 领先 `main` **22** 个提交；`main` 无 `beta` 之外的提交。
- 已合（main 或 beta 祖先）的分支共 **2** 支：`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219`；两者均为**保护**（备份 / 供 PR 6529），**可删候选 = 0**。
- 本轮实际删除：**0**；删后 `ls-remote` 复核仍为 **21** 支（推送本报告支后为 22）。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| 租约宿主 | 环境带 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；`hostname` = `d3fe4c708024`（12 位 hex，**不单独**作为沙箱证据） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true`；`--show-toplevel` → `/work/colab-lab` |
| 磁盘 | `df -h /work`：可用 **106G**（≥20G，未触发容量拒绝） |
| remote | `/work/colab-lab` 的 `origin` 经 insteadOf 指向 `https://code.stickland.top/…/git/github/stickland1101/colab-lab.git`（capability broker，非匿名直连 GitHub） |
| insteadOf | 已注入 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker。**无需手工补** |
| 凭据 | 走 capability broker / cred helper；本报告不含任何凭据值 |
| 隔离 clone | `git clone --filter=blob:none <broker URL> /work/colab-cleanup10-2133` → `rc=0`，`.git` 约 **4.2M**，`--is-shallow-repository` = **false** |
| refs 一致性 | `ls-remote --heads` 21 行与 clone 内 `refs/remotes/origin/*`（去掉 `origin/HEAD`）逐行 diff 为空：**REFS-MATCH-21** |
| 取回方式 | 未 `--unshallow`、未 `--no-filter`、未 `--find-object`；祖先判定只用 blobless clone 的完整 commit 图 |

## 2. 远端快照

- 时间：2026-12-19（UTC 约 13:49）
- `git ls-remote --heads origin`：`rc=0`，**21** 个 head。
- `main` = `2f16d16886bf`（2026-12-19）
- `beta` = `de7c86dd1e95`（2026-12-19）
- 关系：`git merge-base --is-ancestor main beta` → rc=0；`beta` 领先 `main` 22，`main` 领先 `beta` 0。

## 3. 21 支全清单与判定

“前/后”= 该分支相对目标的独有 / 落后提交数（ahead/behind）。

| # | 分支 | tip | tip 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定/动作 |
|---:|---|---|---|---:|---:|---|---|---|
| 1 | `main` | `2f16d16886bf` | 2026-12-19 | 0/0 | 0/22 | YES | YES | **保护**：基线 |
| 2 | `beta` | `de7c86dd1e95` | 2026-12-19 | 22/0 | 0/0 | no | YES | **保护**：基线 |
| 3 | `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/667 | 0/689 | YES | YES | **保护**：备份（已合也不删） |
| 4 | `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/1114 | 3/1136 | no | no | **保护**：备份 |
| 5 | `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | 2026-12-19 | 1/17 | 1/39 | no | no | 独有/不明：保留 |
| 6 | `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 2026-12-18 | 2/95 | 2/117 | no | no | **保护**：在飞/供 PR（6544 映射未证实） |
| 7 | `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 1/120 | 1/142 | no | no | 独有/不明：保留 |
| 8 | `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 2026-12-19 | 0/33 | 0/55 | YES | YES | **保护**：供 PR 6529 |
| 9 | `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/202 | 2/224 | no | no | 独有/不明：保留 |
| 10 | `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/201 | 3/223 | no | no | 独有/不明：保留 |
| 11 | `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/199 | 4/221 | no | no | 独有/不明：保留 |
| 12 | `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/177 | 4/199 | no | no | 独有/不明：保留 |
| 13 | `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/204 | 2/226 | no | no | 独有/不明：保留 |
| 14 | `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/185 | 1/207 | no | no | 独有/不明：保留 |
| 15 | `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/204 | 1/226 | no | no | 独有/不明：保留 |
| 16 | `fix/merge-colab-batch-am-20261219` | `5403837543b1` | 2026-12-19 | 23/0 | 1/0 | no | no | **保护**：merge 系在飞 |
| 17 | `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/132 | 1/154 | no | no | 独有/不明：保留 |
| 18 | `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/212 | 1/234 | no | no | **保护**：investigate |
| 19 | `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/206 | 1/228 | no | no | **保护**：investigate |
| 20 | `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/208 | 1/230 | no | no | **保护**：investigate |
| 21 | `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/222 | 1/244 | no | no | **保护**：investigate |

计数核对：21 = 基线 2 + 备份 2 + investigate 4 + fix 13。

## 4. 保护清单（10 支）

| 类别 | 分支 |
|---|---|
| 基线 | `main`、`beta` |
| 备份 | `colab-lab-backup-20261207`、`colab-lab-backup-20261207-local` |
| investigate | `investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215` |
| 供 PR / 在飞 / merge 系 | `fix/colab-beta-promote-integrate2-20261219`（供 PR 6529）、`fix/colab-beta-main-align2-20261219`（在飞/供 PR 6544 未证实）、`fix/merge-colab-batch-am-20261219`（merge 系在飞） |

## 5. 独有/不明保留清单（11 支，不盲删）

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
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc`（备份保护，未合） |

## 6. 删除执行与复核

| 项 | 结果 |
|---|---|
| 已合且非保护/在飞/供 PR 的删除候选 | **0** |
| 本轮已删 | **0** |
| 真实分支删除真跑 rc | **N/A**（无候选，未对任何真实分支执行） |
| 删后 `ls-remote` 复核 | 仍 **21** 支，与第 2 节快照逐名一致 |

说明：唯一已合并的非基线分支是备份支与供 PR 支，二者均按保护处理，因此本轮不删除任何远端分支。

## 7. 冒烟节

模块/入口：`tests/test_env_report.py`、`python3 -m harness env-report`。

```text
$ cd /work/colab-cleanup10-2133 && python3 -m pytest tests/test_env_report.py -q
.........FF.                                                             [100%]
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
2 failed, 10 passed in 4.80s
pytest_rc=1
```

2 个失败为**既有环境口径**，非本批引入：测试硬编码 Python `3.11`（本机 3.13.18），且断言本机无 `/content`（本执行端存在 `/content`）；仓库历史报告已多次记录同一对失败。

```text
$ cd /work/colab-cleanup10-2133 && python3 -m harness env-report --skip-net --quiet --out /tmp/colab-cleanup10-2133/env.json
cli_rc=3
```

`--quiet` 无 stdout；`env.json` 已写出，`schema=colab-lab/env_report/1`，`gpu_name=None`，`is_gpu_runtime=false`。`rc=3` 是代码文档化的“无 GPU”退出码（`tests/test_env_report.py::MainTest::test_main_no_gpu_returns_3_and_writes_report` 通过），CLI 真实启动并走完了采集/写报告关键路径。

## 8. 新问题节

无新增阻断问题。已知既有 2F（`test_env_report` 的 Python 版本与 `/content` 环境假设）不阻塞本批纯报告清理。

## 9. 推送与自核

- 本报告支：`fix/cleanup-colab10-20261219`（只推此支；未推 main/beta）。
- 推送后以 `git ls-remote origin refs/heads/fix/cleanup-colab10-20261219` 自核 head，结果见本 lane 的 done 通知（含 commit）。
