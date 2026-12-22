# OA-BETA-READY-1206 — one-agent beta 提升前只读就绪核查

- 报告分支：`investigate/one-agent-beta-ready-22a7974-20261215`（从 `origin/beta` `22a7974` 切出，只提交本报告文件）
- Marker：`OA-BETA-READY-1206-DONE`
- 核查时间：2026-12-15（UTC 04:16–04:35）
- 隔离目录：`/work/oa-beta-ready-1206`；临时目录：`/tmp/lane-oa-beta-ready-1206/`
- 实际核查头：`beta=22a797461eb02b7d22862b738a3a4bb1173c4ba7`，`main=666b198c2d2197ab50b5240587656652a3708f05`（核查开始与提交前两次 `ls-remote` 均一致，窗口内 beta 未前进）
- 边界：未合入 main/beta、未部署、未重启、未删分支、未读取或回显任何凭据值（仅使用既有 staged helper 执行 `git ls-remote` / `git fetch`）。

## 结论

**READY** — 合并/提升就绪：

1. `main` 是 `beta` 的直接祖先（`beta..main = 0`），可 fast-forward 或普通 merge；
2. B1 已修复：42 个遗留 `public/assets/index-*.js` 已恢复，34/34 `legacy-index` 夹具可解析，CI 的 29 项 Python 回测复跑 **29/29 rc=0**；
3. 构建、类型检查与 TS 全量套件均通过（676 tests / 675 pass / 1 skipped / 0 fail）。
4. 附非阻断部署提示 B2（见 §4.4）：本次构建脚本按文件名字典序选中了仓库中已存在的旧 `wave3-app-CQfSJAWS.js`，未切换到本次新产物 `wave3-app-tXnz1aet.js`。不影响代码合并与 CI 通过，但若希望部署带上 5112 的 new-entry UI，提升时应先确认/修复构建入口选择或补一次正确产物。

## 0. Gate0（写任何盘点文件前）

| 条件 | 实测 | 判定 |
| --- | --- | --- |
| hostname 为非 `hcss-ecs-47d5` 的租约主机 | 原租约 `55a79afdfda1`；租约迁移后复核 `9bba4e84493d`（均非 `hcss-ecs-47d5`，且 `/work`、隔离目录、staged 凭据均同时可用；不仅依赖 12 位 hex 主机名） | PASS |
| `/work` 存在且可写 | 存在，隔离目录创建成功 | PASS |
| staged 凭据可读 one-agent beta/main | `git ls-remote` rc=0：`beta=22a7974...`、`main=666b198...` | PASS |
| 隔离目录可建 | `/work/oa-beta-ready-1206` 创建成功 | PASS |
| 临时文件只写指定目录 | 日志/构建缓存/回测输出均在 `/tmp/lane-oa-beta-ready-1206/` | PASS |
| `df` 余量 >=20G | 当前租约 `Available=115,254,472,704 B`（约 107.3 GiB）；原租约约 95.8 GiB | PASS |

说明：核心回测/构建/TS 在原租约隔离目录完成；会话因网关错误迁移到新租约（`/work` 重置）后，重新创建隔离目录、重新显式 fetch 并复核头一致（仍为 `22a7974` / `666b198`），未重做已完成的测试。

## 1. 审计方法

- 在 `/work/oa-beta-ready-1206` 单独 `git init`，remote 为 `https://github.com/stickland1101/one-agent.git`。
- 显式 refspec fetch（不使用懒取回全量比对，未用 `--no-filter`/`--unshallow`）：
  `git fetch --filter=blob:none origin refs/heads/main:refs/remotes/origin/main refs/heads/beta:refs/remotes/origin/beta`
- 祖先/独有提交判定全部在本地对象库用 `git merge-base` / `git merge-base --is-ancestor` / `git rev-list` 完成。
- 未触碰共享目录 `/work/one-agent`。

## 2. beta 相对 main 的提交与关系

### 2.1 祖先判定

- `merge-base(beta, main) = 666b198c2d2197ab50b5240587656652a3708f05`（即当前 `main` 头）。
- `main` 是 `beta` 祖先：**YES**。
- `main..beta = 38` 个提交（25 个普通提交 + 13 个 merge 提交）；`beta..main = 0`。
- 结论：线性领先、无 main 独有提交，提升无需手工解冲突。

### 2.2 提交清单（旧→新，38 项）

```text
7f9734c fix(ui): 金库区去调试前缀 + 按状态只显一个适用动作（OA-VAULT-ACTIONS-20261214）
b1ab382 docs(report): 记录 OA-VAULT-ACTIONS-20261214 head 实测
e7d21f5 fix(ui): historical generation errors render as one Chinese line, closable and collapsed detail
f47d08f Merge remote-tracking branch 'origin/fix/one-agent-vault-actions-20261214' into beta
47496a8 Merge remote-tracking branch 'origin/fix/one-agent-error-plain-20261214' into beta
8c8054f ui: strip explainer copy, keep labels and placeholders (OA-STRIP-EXPLAINERS-20261214)
5a3a2b7 docs(strip-explainers): record beta drift during lane
ee135f3 fix(ui): 删会话给 6s 撤销 toast，带会话标题（OA-DELETE-CONFIRM-20261214）
46e4246 fix(vault): 移除本地金库，网关与 API key 直接存浏览器并即时可用
20ac907 docs(report): OA-REMOVE-VAULT-20261214 报告与浏览器证据
3998627 docs(report): OA-DELETE-CONFIRM-20261214 证据与结论
25b58a9 docs(report): 记录 OA-REMOVE-VAULT-20261214 分支 head
1eefc31 docs(report): 记录 beta 前进后的金库分支冲突解析口径
0a121dc docs(report): head 记录改为可复核口径
9075de9 Merge remote-tracking branch 'origin/fix/one-agent-strip-explainers-20261214' into beta
1a28702 Merge remote-tracking branch 'origin/fix/one-agent-delete-confirm-20261214' into beta
04e4c9c Merge remote-tracking branch 'origin/fix/one-agent-remove-vault-20261214' into beta
93d580f fix(ui): 删除“打开工作区”误导入口，设置只留标题栏入口（OA-WORKSPACE-LABEL-20261214）
9c3213f docs(report): 记录 OA-WORKSPACE-LABEL-20261214 分支 head
c0bd921 fix(ui): close global search on Escape regardless of focus (OA-SEARCH-ESC-20261214)
18a5222 fix(picker): pin Auto and Auto Router at the top of the model picker
ed84642 docs(report): OA-AUTO-PIN-20261214 evidence and browser backtest
451960a Merge remote-tracking branch 'origin/fix/one-agent-search-esc-20261214' into beta
664ab02 Merge remote-tracking branch 'origin/fix/one-agent-workspace-label-20261214' into beta
388c94a Merge remote-tracking branch 'origin/fix/one-agent-auto-pin-20261214' into beta
944e03f fix(sidebar): drop internal labels and sync collapse a11y name
af49a18 fix(picker): default-collapse model groups and dedupe recent shortcuts
6b293af docs: add OA-SIDEBAR-LABELS-20261215 report and browser evidence
65280a3 docs(report): OA-PICKER-FOLD-20261215 evidence and browser backtest
831c2c2 Merge branch 'fix/one-agent-sidebar-labels-20261215' into beta
c013075 Merge branch 'fix/one-agent-picker-fold-20261215' into beta
19f7ecd fix(one-agent): dedupe header brand and use icon-only theme toggle
45528ec Merge branch 'fix/one-agent-header-brand-20261215' into beta
6de4dc1 fix(oa): restore legacy index bundles for CI backtests
e4046c5 docs(report): OA-LEGACY-ASSETS-1106 B1 fix verification
c3cf5e7 Merge commit 'e4046c5af2c8ee82d25aed0115bf279cedb9cd8f' into beta
f478127 fix(one-agent): keep only sidebar new-task entry (OA-NEW-ENTRY-20261215)
22a7974 Merge branch 'fix/one-agent-new-entry-20261215' into beta
```

### 2.3 增量要点（相对上一核查头 `45528ec`）

- `c3cf5e7` 合入 `fix/oa-legacy-assets-fixtures-20261215`：`6de4dc1` 恢复 42 个 `public/assets/index-*.js`（+794,406 行），解决 B1。
- `22a7974` 合入 `fix/one-agent-new-entry-20261215`：`f478127` 只保留侧栏新建任务入口，删除 composer “更多操作”重复入口，含报告/截图/SSR+DOM 测试。
- `main...beta` 文件面：275 文件，约 `+12,254 / -12,574`；`main` 与 `beta` 的 `public/assets/index-*.js` 数量均为 42。

## 3. B1 遗留资产修复验证

- `public/assets/index-*.js`：beta 实测 **42 个**（与 main 一致；之前 0 个）。
- `tests/fixtures/legacy-index/*.js`：**34/34** 软链接目标存在（0 断链）。
- workflow 直接引用的 5 个旧产物均存在：`index-5e8df10b1b.js`、`index-9376c686b4.js`、`index-5285dcbc10.js`、`index-a00c660365.js`、`index-b0cf9ca4c3.js`；另抽查 `index-6b43af336f.js`、`index-977f244e94.js` 存在。
- 结论：B1 已关闭。

## 4. 构建与测试结果

环境：Node `v22.23.5`，npm `11.21.3`，Python `3.13.18`；在隔离目录 `beta=22a7974` 执行，构建/回测/缓存输出均指向 `/tmp/lane-oa-beta-ready-1206/`，事后清理未跟踪产物。

### 4.1 Python 旧回测（按 deploy.yml 参数，29 项）

**结果：29/29 rc=0 全绿**（`--out` 重定向到 `/tmp/lane-oa-beta-ready-1206/backtests/out/`）。

| # | 回测 | rc | 结果摘要 |
| --- | --- | --- | --- |
| 1 | `hook_backtest.py` | 0 | 14/14 PASS |
| 2 | `ext_conflict_backtest.py` | 0 | 11/11 PASS |
| 3 | `delivery_check_backtest.py` | 0 | 10/10 PASS |
| 4 | `longtask_visible_backtest.py` | 0 | 7/7 PASS |
| 5 | `compact_backtest.py` | 0 | 21/21 PASS |
| 6 | `multisession_backtest.py` | 0 | 15/15 PASS |
| 7 | `subagent_backtest.py` | 0 | 21/21 PASS |
| 8 | `cache_backtest.py` | 0 | ALL PASS |
| 9 | `multisession_ui_v27_backtest.py` | 0 | 23/23 PASS |
| 10 | `catalog_resilience_v28_backtest.py` | 0 | ALL PASS |
| 11 | `todo_v28_backtest.py` | 0 | ALL PASS |
| 12 | `proxy_timeout_backtest.py` | 0 | ALL PASS |
| 13 | `stream_truncation_backtest.py` | 0 | PASS |
| 14 | `loop_guard_backtest.py` | 0 | PASS |
| 15 | `stream_idle_backtest.py` | 0 | PASS |
| 16 | `read_paging_backtest.py` | 0 | PASS |
| 17 | `edit_backtest.py` | 0 | PASS |
| 18 | `offline_edit_e2e.py` | 0 | PASS |
| 19 | `grep_backtest.py` | 0 | PASS |
| 20 | `usage_ledger_backtest.py` | 0 | PASS |
| 21 | `budget_guard_backtest.py` | 0 | PASS |
| 22 | `budget_ledger_v41_backtest.py` | 0 | PASS |
| 23 | `session_accounting_v42_backtest.py` | 0 | PASS |
| 24 | `tool_budget_backtest.py` | 0 | PASS |
| 25 | `tool_pair_backtest.py` | 0 | 61/61 PASS |
| 26 | `fs_lock_backtest.py` | 0 | PASS |
| 27 | `py_warm_backtest.py` | 0 | PASS |
| 28 | `tool_timeout_backtest.py` | 0 | PASS |
| 29 | `stream_ui_isolation_backtest.py` | 0 | PASS |

### 4.2 构建与类型检查

| 门禁 | 结果 |
| --- | --- |
| `npm ci` | rc=0 |
| `bash scripts/build-wave3-release.sh` | rc=0；Vite 生成新主 entry `public/assets/wave3-app-tXnz1aet.js`（6,719.15 kB）及 19 个新分块 |
| `npx tsc -p tsconfig.json` | rc=0 |
| `npm run typecheck:app` | rc=0 |
| Worker tsc（deploy.yml 同参数） | rc=0 |

### 4.3 TS 测试

- `OUT=/tmp/lane-oa-beta-ready-1206/ts-full bash tests/run_oa_wave3_full_suite.sh`：**rc=0；676 tests / 675 pass / 1 skipped / 0 fail**（约 229s）。
- 覆盖 5112 new-entry：`SSR: sidebar new-task is the only new-task entry; no menu/search duplicates` 通过；`DOM: only sidebar entry remains; search shortcut kept; narrow drawer reaches new-task` 通过。

### 4.4 非阻断提示 B2：构建脚本选中旧 bundle

- 观察到 `scripts/build-wave3-release.sh` 用 `find ... wave3-app-*.js | sort` 后取第一个含 `mcp-server-retry` 的文件；仓库既有旧入口 `wave3-app-CQfSJAWS.js` 仍含该标记，且字典序早于本次新哈希 `wave3-app-tXnz1aet.js`，因此脚本输出：
  `entry: wave3-app-CQfSJAWS.js -> wave3-app-CQfSJAWS.js`，`public/index.html` 未变化，sha256 仍为 `4907f949...`。
- 旧 `CQfSJAWS` 仍含 `composer-plus` / `oa-plus-wrap` / “更多操作” 及旧文案“最近 · 本机会话”，不含 5112 的 new-entry 移除结果。
- 影响：CI 仍会 rc=0，但自动部署使用的 `public/index.html` 会指向旧 bundle；若 supervisor 需要本次 new-entry 与之前 UI 改动上线，建议提升前修复入口选择（例如只选本次构建产物/更新时间最新/强制单入口）或补提正确构建产物。**此提示不阻断 beta->main 的代码合并与 CI 门禁通过**。

## 5. 给 supervisor 的清单

1. 提升前重新 `git ls-remote` 核对：本次实测 `beta=22a797461eb02b7d22862b738a3a4bb1173c4ba7`、`main=666b198c2d2197ab50b5240587656652a3708f05`。
2. `main` 是 `beta` 祖先且 `beta..main=0`，可直接 fast-forward/merge；无需解冲突。
3. B1 已关闭，29/29 Python 回测全绿；可提升。
4. 确认 B2（构建入口选择旧 bundle）后再依赖自动部署产出最新 UI；本 lane 未改任何仓库源码/工作流，只提交本报告。
5. 本 lane 未合入 main/beta、未部署、未重启、未删分支。

OA-BETA-READY-1206-DONE
