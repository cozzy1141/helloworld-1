# colab-lab 分支清理 8（2026-12-19）

CLEANUP-COLAB8-DONE

- 仓库：`stickland1101/colab-lab`
- 任务支：`fix/cleanup-colab8-20261219`
- 隔离目录：`/work/colab-cleanup8-2033`（唯一后缀 `2033`；未在共享 checkout 做清理判定）
- 会话临时目录：`/tmp/colab-cleanup8-2033.YhQmttt8`
- 快照时间：`2026-12-19T12:45:50Z`
- 基线：`main=2f16d16886bf9765b53e27245c3e960fae5a104a`、`beta=42697c703c279ef0b04154c86f7ad1cd3f0d34f9`
- 性质：**纯报告 + 分支盘点**。未改生产代码，未合并/直推 main 或 beta，**本轮远端删除 0 支**。

## 0. 结论摘要

1. `git ls-remote --heads origin` → `rc=0`，快照 **21 支**（含 `main`、`beta`）。
2. `main` 与 `beta` 已分叉：`main` 领先 1（合并提交 `377ac30`，正文含 6529），`beta` 领先 12。提升方向仍为 beta → main。
3. 能通过祖先证明的只有 4 支：`main`、`beta`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219`。
4. 上述 4 支中**非保护 = 0**；因此**可删候选 0**，未执行任何真实删除，删除真跑 `rc = N/A`。
5. **保护 12 支**：`main`、`beta`、2 个备份、`fix/colab-beta-promote-integrate2-20261219`（PR 6529 映射）、`fix/colab-beta-main-align2-20261219`（6544 映射未证实）、`fix/merge-colab-batch-aj-20261219`（在飞 6647 AJ）、`fix/cleanup-colab5-20261219-fresh`（报告支待合）、4 个 `investigate/*`。
6. 其余 9 支均未合入 main/beta（各有独有提交），全部保留人工判，**不盲删**。
7. 快照存在竞态：Gate0 首次 `ls-remote` 为 20 支，隔离 clone 后为 21 支；新增的是在飞 AJ 支（tip `7439c9d`，2026-12-19 12:41 推送）。已按在飞保护，后续以最新快照为准。
8. 未发现阻断性新问题。

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `b0f0ce00f784`；12 位 hex **不单独**作为沙箱证据，证据为 `/work` 租约目录 + 隔离 clone + broker remote | PASS |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/<cred>/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub 2 + cnb 2） | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 5.0G 103G 5% /`，可用 **103G ≥ 20G** | PASS |
| 隔离 clone | `git clone <broker URL> /work/colab-cleanup8-2033` → `rc=0`；`--is-shallow-repository` = `false` | PASS |

- `insteadOf` 原文（4 条）：GitHub `https://github.com/`、`git@github.com:` → broker；cnb `https://cnb.cool/`、`git@cnb.cool:` → broker。
- `/work/colab-lab` 的 checkout 是 **shallow**（`--is-shallow-repository` = `true`），因此祖先证明**不用它**；本 lane 使用经 broker 的完整 clone。
- 未使用 `--unshallow`、`--no-filter`、`--find-object`；未匿名直连 github.com 私仓；未读取或记录真实密钥。

## 2. 逐支核验

判定式：

```text
git merge-base --is-ancestor <tip> origin/main   # rc=0 即 main 祖先
git merge-base --is-ancestor <tip> origin/beta   # rc=0 即 beta 祖先
可删 = (main 祖先 OR beta 祖先) AND 非保护 AND 仍在 ls-remote
```

“前/后” = `rev-list --count` 的 ahead/behind（相对 `origin/main` 或 `origin/beta`）。

| 分支 | tip | 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定 |
|---|---|---:|---:|---:|---|---|---|
| `beta` | `42697c703c27` | 2026-12-19 | 12/1 | 0/0 | no | YES | 基线 · 保护 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/667 | 0/678 | YES | YES | 备份 · 保护 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/1114 | 3/1125 | no | no | 备份 · 保护 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | 2026-12-19 | 1/17 | 1/28 | no | no | cleanup5 报告支待合 · 保护 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 2026-12-18 | 2/95 | 2/106 | no | no | 在飞/供 PR 6544 映射未证实 · 保护 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 1/120 | 1/131 | no | no | 未合 · 保留人工判 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 2026-12-19 | 0/33 | 0/44 | YES | YES | 供 PR 6529 · 保护（已合也不删） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/202 | 2/213 | no | no | 未合 · 保留人工判 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/201 | 3/212 | no | no | 未合 · 保留人工判 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/199 | 4/210 | no | no | 未合 · 保留人工判 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/177 | 4/188 | no | no | 未合 · 保留人工判 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/204 | 2/215 | no | no | 未合 · 保留人工判 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/185 | 1/196 | no | no | 未合 · 保留人工判 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/204 | 1/215 | no | no | 未合 · 保留人工判 |
| `fix/merge-colab-batch-aj-20261219` | `7439c9d32210` | 2026-12-19 | 13/1 | 1/0 | no | no | 在飞 6647 AJ · 保护 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/132 | 1/143 | no | no | 未合 · 保留人工判 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/212 | 1/223 | no | no | investigate · 保护（cleanup6 口径） |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/206 | 1/217 | no | no | investigate · 保护（cleanup6 口径） |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/208 | 1/219 | no | no | investigate · 保护（cleanup6 口径） |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/222 | 1/233 | no | no | investigate · 保护（cleanup6 口径） |
| `main` | `2f16d16886bf` | 2026-12-19 | 0/0 | 1/12 | YES | no | 基线 · 保护 |

计数核对：基线 2（main、beta）+ 已合保护未删 2（备份、PR 6529 支）+ 未合保护 8（备份 local、align2、AJ、cleanup5、investigate 4）+ 未合未保护保留 9 = **21**。

## 3. 保护清单与理由

| 类别 | 分支 | 理由 |
|---|---|---|
| 基线 | `main`、`beta` | 目标基线，永不删 |
| 备份 | `colab-lab-backup-20261207`、`colab-lab-backup-20261207-local` | 备份，永不删 |
| 供 PR | `fix/colab-beta-promote-integrate2-20261219` | 映射 PR 6529（main 合并提交正文）；tip 已合 main/beta，但按“不明不盲删、已合也不删”保留 |
| 在飞/供 PR | `fix/colab-beta-main-align2-20261219` | 6544 映射未证实，保守保护 |
| 在飞 6647 AJ | `fix/merge-colab-batch-aj-20261219` | `/work/colab-merge-aj-2018c` 正 checkout 此支，tip `7439c9d`；在飞 |
| 报告待合 | `fix/cleanup-colab5-20261219-fresh` | cleanup5 报告支，未合 main/beta |
| investigate | `investigate/*`（4 支） | cleanup6 口径保护；且均未合 main/beta |

## 4. 可删判定与删除执行

| 项 | 结果 |
|---|---|
| 祖先已合 | 4（main、beta、backup-20261207、promote-integrate2） |
| 其中非保护（可删候选） | **0** |
| 本轮已删 | **0** |
| 删除命令 | 未执行 |
| 删除真跑 rc | **N/A**（无候选） |
| 删除后复核 | 无删除；复核 `ls-remote --heads` 仍与快照一致（21 支，推送本报告支前） |
| 已合但保护未删 | `colab-lab-backup-20261207`（备份）、`fix/colab-beta-promote-integrate2-20261219`（PR 6529） |

403 说明：cleanup6 记录过“对不存在 ref 的删除请求返回 403”。403 **不等于**有删除权限，也不等于该支可删；本轮无候选，未做任何删除探测或重试。

## 5. 冒烟

- 模块：远端 refs 列表（ls-remote）。
- 确切命令：`git ls-remote --heads origin`
- 结果原文（脱敏）：`rc=0`，21 行 `refs/heads/*`；输出不含凭据。
- 删除通路：可删候选 0，**未执行**，`rc = N/A`。
- 代码冒烟：本 lane 无代码改动，无 unit/build 冒烟；前端无改动（N/A）。

## 6. 新问题

- **无阻断性新问题。**
- 观察（非阻断）：main/beta 已分叉（main 领先 1、beta 领先 12），提升方向仍为 beta → main。
- 观察（非阻断）：分支列表存在并发竞态（20 → 21，AJ 在飞快照新增）。任何删除前必须重新 `ls-remote` 并重复祖先/保护判定。
- 观察（非阻断）：`fix/colab-beta-promote-integrate2-20261219` 已合但按 PR 6529 映射保护；若 owner 确认 PR 已关闭，可在下一轮删除。
- 观察（非阻断）：`/work/colab-lab` 为 shallow checkout，祖先证明必须用完整 clone。
- 观察（非阻断）：不存在的 ref 删除返回 403，不能当作权限证据。

## 7. 结算

- 本报告提交到 `fix/cleanup-colab8-20261219` 并推送；`ls-remote` 自核头与本地一致（self-check HEAD 见提交记录）。
- **已结算待合**（settled pending merge）：本轮只代表盘点已结算，不代表整体分支清理完成。
- Marker：`CLEANUP-COLAB8-DONE`

## 附录 A：快照 21 支完整 40 位 SHA

```text
beta                                                           42697c703c279ef0b04154c86f7ad1cd3f0d34f9
colab-lab-backup-20261207                                      3b04c7892fa32fd0f43a424e48cd3705eec23afd
colab-lab-backup-20261207-local                                e8c3c395f1bc22b0d21f0edf84960437314b9cc6
fix/cleanup-colab5-20261219-fresh                              30476b045d581025c712482a9d260929c1df7bdb
fix/colab-beta-main-align2-20261219                            2ce4126d10666ab1c53f4ca53d27bb4410fd2f90
fix/colab-beta-main-audit-20261218                             c458650bb058b8749a2f081e286258f6ab4d84e9
fix/colab-beta-promote-integrate2-20261219                     1205839bc1f861fb47e6a9cda7ac6baac0d05f20
fix/colab-integration-20261215                                 fe0f1034f42a93c4017e761e962409a204967636
fix/colab-integration2-20261215                                174af7ac688a7d010145455dbe65601096d66625
fix/colab-integration2-20261215-probe-b55e33c9                 48ab97f736cd1c3fd3c93f8618573e833087e2c0
fix/cred-beta-push-retest-20261216                             98bc14208c8137dc4aaee47fd8369b48191882fa
fix/cred-lane-bridge-version-20261215                          c80f2ce07cb28958a1622345f62bb05b492a7d7d
fix/executor-install-backtest-20261216                         5d03e13f121b77bab1db1fda802308d85df8dba2
fix/executor-units-backtest-20261215                           17a592ef0b96cc7beb725db1330529bed7b685a3
fix/merge-colab-batch-aj-20261219                              7439c9d32210208af794f738a1e1f6746c090401
fix/provision-auth403-20261218                                 35aed7770be7be7a513b8b4746b4ec8ed83e57be
investigate/colab-beta-ready-d29ca34-20261215                  5d11eb1c21ade2ce02d30af204303a57603752c4
investigate/colab-beta-ready-dab7ddf-20261215                  dd7169da6a49a46e7660468185364819d9faed4b
investigate/colab-deploy-backtest-a336453-20261215             59c381031972324f0ab3ec4c66280c3abc507005
investigate/executor-units-verify-20261215                     a56194f28f7a70b4d3e9795180e751b65c65a3f9
main                                                           2f16d16886bf9765b53e27245c3e960fae5a104a
```
