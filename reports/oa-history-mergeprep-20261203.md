# OA-HISTORY 合入准备（mergeprep）— 2026-12-03

范围：**分支-only 合入预演**。目标分支 `feat/oa-history-slice-20261203`，基线 `main`。
**本任务不推 main**（B4 合入 2704 正在串行写 main）。

## 1. Gate0 自证

| 项 | 结果 |
|---|---|
| 凭据租约 `/work/credstage/.git-credentials` | 存在，mode 0600 |
| `git config --system credential.helper` | `store --file=/work/credstage/.git-credentials` |
| `git config --global credential.helper` | `store --file=/work/credstage/.git-credentials` |
| `timeout 60 git ls-remote … HEAD` | **rc=0**，`dbe61f9` |
| main 头核对 | `dbe61f9`（任务书基线 c87a458 已被推进；c87a458 为 dbe61f9 的祖先） |

克隆方式：`git clone --filter=tree:0 --no-checkout --sparse` + `git sparse-checkout set --no-cone '/*' '!/data/'`。
未取 `data/*`（稀疏排除）；未用 blob:none / raw clone。

## 2. 分支与提交面

| 项 | 值 |
|---|---|
| 预演分支 | `feat/oa-history-slice-20261203` |
| 预演前头 | `346b838`（远端实况，无既有检查点） |
| 合入基线 | `main` = `dbe61f9` |
| merge-base | `095b674` |
| slice 侧提交数 | 5 |
| main 侧提交数 | 11（含 c87a458 之后的 2 个 verify 提交） |
| 预演后头 | rebase 结果 `ea814af`；再追加本报告提交（最终头=远端分支头，见 §9） |

rebase 后 5 个提交（全部 clean，无 pick 失败）：

```
ea814af docs(oa-history-slice): report line count + final SHA
b79e2c5 test(oa-history-slice): real-DOM list/restore/delete acceptance + full-suite/secret evidence
7ab43e9 feat(oa-history-slice): wire history list/restore/delete to real persistence
8e1b69d wip(oa-history-slice): 段0 骨架 — SessionHistoryGateway list/restore/delete contract
4d9ea1a chore(oa-history-slice): checkpoint bound to main 095b674
```

## 3. rebase 预演

`git rebase dbe61f9`（对 `346b838`）→ **Successfully rebased，0 冲突，0 手工解**。

产物相对 main 的净差异（7 文件 / +1483 / −13）：

```
A reports/oa-history-slice-20261203.md
A src/app/session-history-wiring.ts
M src/app/wave3-app.tsx
A tests/oa_history_live_paths_20261203.test.tsx
A tests/oa_history_wiring_20261203.test.ts
A tests/run_oa_history_live_paths_20261203.sh
A tests/run_oa_history_wiring_20261203.sh
```

## 4. merge-tree 预测

`git merge-tree --write-tree --name-only dbe61f9 feat/oa-history-slice-20261203`

- rc=0，结果树 `f06cf9e599a2a32709137fb24c942db3e8ba4cf9`
- **CONFLICT 数 = 0**
- 预测树与 rebase 产物的一致性：两侧净变更集等价（同一 7 文件面）。

## 5. 冲突面清单

双侧共同触碰文件仅 1 个：

| 文件 | main 侧改动 | slice 侧改动 | 结论 |
|---|---|---|---|
| `src/app/wave3-app.tsx` | 1 行文案（VAULT-UNAVAILABLE 说明改为 vault 默认 fail-closed） | +121/−13（history 接线） | **hunk 不相邻，自动合并**，0 冲突 |

- main 侧文案改动在 rebase 产物中**保留**（`git show HEAD:src/app/wave3-app.tsx` 第 1120 行命中 `vault 默认（fail-closed，不回退 env）`）。
- slice 侧 13 处删除行均为其自身替换/重写面，非 main 侧内容丢失。
- 其余文件两侧无交集（A 面：新增；main 侧改动文件未与 slice 面重叠）。

## 6. 全量双侧计数（同一命令）

命令：`OUT=<tmp> bash tests/run_oa_wave3_full_suite.sh`（tsc emit → `node --test`）

| 侧 | tests | pass | fail | skipped | cancelled |
|---|---|---|---|---|---|
| base `main` dbe61f9 | 543 | 542 | **0** | 1 | 0 |
| rebased `feat` ea814af | 558 | 557 | **0** | 1 | 0 |
| **增量** | **+15** | **+15** | **+0** | 0 | 0 |

结论：**新增 FAIL = 0**；+15 全为 slice 自带新用例（13 wiring + 2 live）。

## 7. 门禁

| 门禁 | 结果 |
|---|---|
| `tsc -p tsconfig.app.json` @ main dbe61f9 | **rc=0** |
| `tsc -p tsconfig.app.json` @ rebased ea814af | **rc=0** |
| `tests/run_oa_history_wiring_20261203.sh` | 13 tests / 13 pass / 0 fail |
| `tests/run_oa_history_live_paths_20261203.sh` | 2 tests / 2 pass / 0 fail |

## 8. 合入任务书（供后续串行合入，不由本任务执行）

前置：等待 B4（2704）写 main 结束，取当时 main 头 `M0`。

1. `git checkout feat/oa-history-slice-20261203 && git fetch origin && git rebase origin/main`
   - 若 `M0 == dbe61f9`：预期 0 冲突（本报告已证）。
   - 若 `M0 != dbe61f9`：重跑 §4 merge-tree 与 §6 全量双侧计数，`新增 FAIL=0` 方可继续。
2. 门禁：`tsc -p tsconfig.app.json` rc=0；两条 `run_oa_history_*` 全绿；全量 suite `fail=0`。
3. `git push origin feat/oa-history-slice-20261203`（fast-forward，禁 force）。
4. 在 main 上 `git merge --no-ff feat/oa-history-slice-20261203`，提交信息带 `[OA-HISTORY-MERGE]`。
5. 合入后复跑全量 suite；期望 tests ≥ 558 / fail 0。
6. 回滚（任选其一，均不重写已发布 main 历史）：
   - **首选：`git revert -m 1 <merge-sha>`**，再推 main；产物整体回退，历史可审计。
   - 分支侧回滚：`git push --force-with-lease origin 346b838:feat/oa-history-slice-20261203`（恢复预演前 5 提交原样，仅动分支不动 main）。
   - 本地预演回滚：`git reset --hard 346b838`（丢弃 rebase 结果，远端正本不受影响）。
7. 禁面：合入前不得触碰 `data/*`；不得用 `blob:none` 取内容；不得 rebase/force 已发布的 main。

## 9. 产物与状态

- 预演分支远端头：本报告提交即分支头（SHA 自引用故不内嵌）；实测 `git ls-remote` 回执与 §2 的 rebase 结果 `ea814af` 为父提交。
- main 未改动：远端 `main` 仍为 `dbe61f9`（由 B4 串行推进，与本任务无关）。
- 本报告路径：`reports/oa-history-mergeprep-20261203.md`。
