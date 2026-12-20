# colab-lab 分支清理盘点报告（cleanup-colab21）

Marker: `CLEANUP-COLAB21-DONE`

- 仓库：`stickland1101/colab-lab`（origin 经 broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，insteadOf 重写；未直连 github）
- 任务支（本报告支）：`fix/cleanup-colab21-20261220`
- 日期：2026-12-20
- 隔离目录：`/work/colab-lab-cleanup-cleanup-colab21-20261220-36720`（唯一后缀 `36720`；未在共享 `/work/colab-lab` 做清理判定）
- 会话专属 tmp：`/tmp/lane-cleanup-colab21-20261220`
- 性质：**纯报告 + 分支盘点**。未改生产代码；未合并 main/beta；本轮"已合未删且非保护"候选为 **0**，未执行任何远端删除。

## 0. 结论摘要

1. 首轮 `ls-remote --heads` 为 **22 支**（含 `main`、`beta`）。执行期间远端发生并发变化：`beta` 由 `3b8012ac255d` 前进至 `55819060d920`（并行 lane 合入 `docs(reports): merge-colab-batch-bg-20261220 (MERGE-COLAB-BG-DONE)`）；`fix/cleanup-colab20-20261220` 被其自身 lane 合入 beta 后删除。本轮基线以 **复核后 21 支** 快照为准，全部逐支重做祖先核实（防重复合入）。
2. `main` 是 `beta` 的祖先，`beta` 领先 `main` **64** 个提交（`main=2f16d168`、`beta=5581906`）。
3. 当前"祖先证实已合、未删、且非保护"的分支 = **0**。
4. **保护 5 支**：`main`、`beta`、`colab-lab-backup-20261207`、`colab-lab-backup-20261207-local`、`fix/colab-beta-promote-integrate2-20261219`（tip 已并入 main/beta，供 PR/在飞，不删）。
5. **本轮未执行任何远端删除**：删除候选 0，删除真跑 rc = N/A；复核 `ls-remote` 仍 21 支，与基线一致。
6. 其余 **16 支**均未合入 main/beta（ancestor rc=NO），全部保留并列入人工清单，**不盲删**。
7. 未发现阻断性新问题。

## 1. Gate0、隔离与 broker 实证

| 检查 | 实测 |
|---|---|
| hostname | `1e488991306d`（12 位 hex；非控制面 `hcss-ecs-47d5`。12 位 hex **不单独**作为沙箱证据） |
| `/work` | 存在（overlay 108G） |
| 目标仓正面核实 | 隔离目录 `...-36720` 为真 git checkout（非 shallow），`git remote -v` 确认 origin 为 broker URL |
| 磁盘 | 可用约 **105G**，`df < 20G` 拒绝条件未触发 |
| insteadOf | 首次 clone 因 global 重写缺失失败（`522`/`rc=128`）；按配方查 `git config --get-regexp insteadOf` 后**手动补** global 正向重写（github → broker），重试 clone `rc=0`；过程中误写入的一条**反向**重写（broker → github，会绕开 broker 直连）已当场发现并 `--unset` 移除，最终全局仅保留与共享仓一致的正向 4 条 |
| credential helper | `!cred-git-helper`（`file:/tmp/.gitconfig`） |
| 匿名/密钥 | 未匿名 clone 私仓；未直连 github 猜凭据；**凭据值未写入报告/分支** |
| 隔离 clone | `git clone https://github.com/stickland1101/colab-lab.git <隔离目录>` 经 broker 重写后 `rc=0` |

结论：**Gate0 PASS**，未 BLOCKED，未零写退出。

## 2. 并发变化与防重复合入（ls-remote 快照对比）

| 项 | 首轮快照 | 复核快照（判定基线） |
|---|---|---|
| heads 总数 | 22 | **21** |
| `beta` | `3b8012ac255d929723ed4c43a47c797489b975b4` | `55819060d9206422d6754ca080eccf78e56f4e09` |
| `main` | `2f16d16886bf9765b53e27245c3e960fae5a104a` | `2f16d16886bf9765b53e27245c3e960fae5a104a`（未变） |
| `fix/cleanup-colab20-20261220` | 存在（`1c9517675a18`） | **已消失**（其 lane 合入 beta 后自删，非本路动作） |

并发变化来自其他 lane（`MERGE-COLAB-BG-DONE` @ 2026-12-19 23:05:08 +0000），非本路所做。本轮按任务要求"先 ls-remote 核分支头防重复合入"，以复核快照重跑全部祖先判定后再下删除结论。

## 3. 当前 21 支清单与判定

"main 前/后"、"beta 前/后" 为 `git rev-list --count` 相对值（ahead/behind）；"main 祖先"/"beta 祖先" 为 `git merge-base --is-ancestor` 结果（rc=0 记 YES）。

| 分支 | tip（前 12 位） | tip 日期 | main 前/后 | beta 前/后 | main 祖先 | beta 祖先 | 判定/动作 |
|---|---|---|---|---|---|---|---|
| `beta` | `55819060d920` | 2026-12-19 23:05 | 64/0 | 0/0 | no | YES | 目标基线 · 保护 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | 2026-12-06 | 0/667 | 0/731 | YES | YES | 备份 · 保护（已合 main/beta，仍不删） |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 2026-12-07 | 3/1114 | 3/1178 | no | no | 备份 · 保护 |
| `fix/cleanup-colab16-20261220` | `4738c1f2c007` | 2026-12-19 | 1/0 | 1/64 | no | no | 未合 · 保留人工判 |
| `fix/cleanup-colab19-20261220` | `5a6421f24fae` | 2026-12-19 | 1/0 | 1/64 | no | no | 未合 · 保留人工判 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | 2026-12-19 | 1/17 | 1/81 | no | no | 未合 · 保留人工判 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 2026-12-18 | 1/120 | 1/184 | no | no | 未合 · 保留人工判 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 2026-12-19 | 0/33 | 0/97 | YES | YES | 供 PR/在飞 · 保护（tip 已并入 main/beta） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 2026-12-15 | 2/202 | 2/266 | no | no | 未合 · 保留人工判 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 2026-12-15 | 3/201 | 3/265 | no | no | 未合 · 保留人工判 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 2026-12-15 | 4/199 | 4/263 | no | no | 未合 · 保留人工判 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 2026-12-15 | 4/177 | 4/241 | no | no | 未合 · 保留人工判 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 2026-12-15 | 2/204 | 2/268 | no | no | 未合 · 保留人工判 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 2026-12-15 | 1/185 | 1/249 | no | no | 未合 · 保留人工判 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 2026-12-15 | 1/204 | 1/268 | no | no | 未合 · 保留人工判 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 2026-12-18 | 1/132 | 1/196 | no | no | 未合 · 保留人工判 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 2026-12-15 | 1/212 | 1/276 | no | no | 未合 · 保留人工判 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 2026-12-15 | 1/206 | 1/270 | no | no | 未合 · 保留人工判 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 2026-12-15 | 1/208 | 1/272 | no | no | 未合 · 保留人工判 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 2026-12-15 | 1/222 | 1/286 | no | no | 未合 · 保留人工判 |
| `main` | `2f16d16886bf` | 2026-12-19 19:50 | 0/0 | 0/64 | YES | YES | 目标基线 · 保护 |

计数核对：保护 5（main、beta、2 备份、1 供 PR）+ 未合待人工 16 = 21。

### 3.1 不明不盲删清单（16 支，全部保留）

以下均为对 main/beta `ahead > 0` 且无祖先合并证明的非保护支，需 owner 决定合并、归档或另行批准删除；本路**不删**：

`fix/cleanup-colab16-20261220`、`fix/cleanup-colab19-20261220`、`fix/cleanup-colab5-20261219-fresh`、`fix/colab-beta-main-audit-20261218`、`fix/colab-integration-20261215`、`fix/colab-integration2-20261215`、`fix/colab-integration2-20261215-probe-b55e33c9`、`fix/cred-beta-push-retest-20261216`、`fix/cred-lane-bridge-version-20261215`、`fix/executor-install-backtest-20261216`、`fix/executor-units-backtest-20261215`、`fix/provision-auth403-20261218`、`investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215`

## 4. 可删判定与删除执行

判定式：`(tip 是 main 或 beta 的祖先) AND 非保护 AND 仍在 ls-remote 中`。

| 项 | 结果 |
|---|---|
| 祖先已合且非保护 | **0** |
| 其中本轮删除 | **0** |
| 删除命令 | 未执行 |
| 删除真跑 rc | **N/A**（无候选，未运行；无 403 清单，无重试） |
| 删除后复核 | 未删除；复核 `ls-remote --heads` 仍 **21 支**，与基线一致（无变化、无重复删除） |

说明：`colab-lab-backup-20261207`（已合 main/beta）与 `fix/colab-beta-promote-integrate2-20261219`（已合 main/beta）虽满足"已合"，但属备份/供 PR 保护对象，按任务要求**不删**。

## 5. 冒烟 / 删除真跑

- **纯报告/盘点**：本轮未修改任何模块或生产代码，**无模块冒烟**；未用 unit/build/vet 顶替冒烟。
- **删除真跑**：删除候选 0，未执行远端删除，`rc = N/A`。
- 前端：无前端改动。

## 6. 新问题

- **无阻断性新问题。**
- 观察（非问题，无需阻断）：执行期间 `beta` 被并行 lane 前进（`3b8012a → 5581906`）、`fix/cleanup-colab20-20261220` 被其 lane 自删，验证了"先 ls-remote 核分支头防重复合入"的必要性；本路已按最新快照重判，未受影响。
- 观察（非问题）：16 支长期未合非保护支继续堆积，建议 owner 排期合并或批准归档删除。

## 7. 结算

- 本报告已提交并推送到任务支 `fix/cleanup-colab21-20261220`（仅推本分支；未推 main，未动 beta）。
- 本结算只代表本轮增量盘点已结算，**不代表整体分支清理完成**；16 支待人工清单见 3.1。
- 本轮全程 < 30 分钟，未触发 30 分钟 checkpoint。
- Marker：`CLEANUP-COLAB21-DONE`

## 附录 A：当前 21 支完整 40 位 SHA（复核快照）

```
`beta`  `55819060d9206422d6754ca080eccf78e56f4e09`
`colab-lab-backup-20261207`  `3b04c7892fa32fd0f43a424e48cd3705eec23afd`
`colab-lab-backup-20261207-local`  `e8c3c395f1bc22b0d21f0edf84960437314b9cc6`
`fix/cleanup-colab16-20261220`  `4738c1f2c00757b744132b44ab809717b0c94ea0`
`fix/cleanup-colab19-20261220`  `5a6421f24faef6283d2a9c9d280959fa6a7e4cd2`
`fix/cleanup-colab5-20261219-fresh`  `30476b045d581025c712482a9d260929c1df7bdb`
`fix/colab-beta-main-audit-20261218`  `c458650bb058b8749a2f081e286258f6ab4d84e9`
`fix/colab-beta-promote-integrate2-20261219`  `1205839bc1f861fb47e6a9cda7ac6baac0d05f20`
`fix/colab-integration-20261215`  `fe0f1034f42a93c4017e761e962409a204967636`
`fix/colab-integration2-20261215`  `174af7ac688a7d010145455dbe65601096d66625`
`fix/colab-integration2-20261215-probe-b55e33c9`  `48ab97f736cd1c3fd3c93f8618573e833087e2c0`
`fix/cred-beta-push-retest-20261216`  `98bc14208c8137dc4aaee47fd8369b48191882fa`
`fix/cred-lane-bridge-version-20261215`  `c80f2ce07cb28958a1622345f62bb05b492a7d7d`
`fix/executor-install-backtest-20261216`  `5d03e13f121b77bab1db1fda802308d85df8dba2`
`fix/executor-units-backtest-20261215`  `17a592ef0b96cc7beb725db1330529bed7b685a3`
`fix/provision-auth403-20261218`  `35aed7770be7be7a513b8b4746b4ec8ed83e57be`
`investigate/colab-beta-ready-d29ca34-20261215`  `5d11eb1c21ade2ce02d30af204303a57603752c4`
`investigate/colab-beta-ready-dab7ddf-20261215`  `dd7169da6a49a46e7660468185364819d9faed4b`
`investigate/colab-deploy-backtest-a336453-20261215`  `59c381031972324f0ab3ec4c66280c3abc507005`
`investigate/executor-units-verify-20261215`  `a56194f28f7a70b4d3e9795180e751b65c65a3f9`
`main`  `2f16d16886bf9765b53e27245c3e960fae5a104a`
```
