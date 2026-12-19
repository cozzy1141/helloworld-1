# COLAB-BETA-PROMOTE-INTEGRATE-20261219：整提集成支（基于现 beta）

- Lane：`fix/colab-beta-promote-integrate-20261219`
- Marker：`COLAB-BETA-PROMOTE-INTEGRATE-DONE`
- 仓库：`stickland1101/colab-lab`
- 性质：为“主会话在主分支建 PR / 整提 beta→main”准备的集成支；**本 lane 未合并 main、未推送 main/beta、未部署/重启服务、未删除任何分支**。
- 最终 beta 头：`443c88ba`（批 N 文档合入）；本 lane 起始核验头为任务给定 `b1a242c`，并发推进后已把集成支更新到最新 beta（详见“并发推进与最终核验”）。
- 隔离 clone：`/tmp/lane-colab-beta-promote-integrate-20261219/colab-lab-aec0b1cc`（唯一后缀 `aec0b1cc`，未修改共享 `/work/colab-lab` checkout）
- 会话临时目录：`/tmp/lane-colab-beta-promote-integrate-20261219/`（`TMPDIR` 亦在此）

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `dca8382fb0c8`（12 位 hex，未单独据此判沙箱；非控制面 `hcss-ecs-47d5`） |
| `/work` | 存在；`/work/colab-lab` 为真实 git 工作仓（`git rev-parse --is-inside-work-tree` = `true`，`.git` 存在） |
| 磁盘 | `df -h /work /tmp`：overlay 108G，可用约 `107G`（≥20G 门槛，未拒绝） |
| remote | 隔离 clone 的 `origin` 经 broker rewrite 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` |
| credential helper | `!cred-git-helper`（凭据走 capability broker，未写入日志/报告） |
| clone 纪律 | 未使用 `--no-filter`/`--unshallow`/`--find-object`；未匿名直连 GitHub 私仓；仅推本 lane 分支 |

## 头与祖先方向（隔离 clone 内实测）

```text
$ git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/beta
b1a242c474c94534ec59952f097ee4c25afc575e  refs/heads/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601  refs/heads/main

$ git merge-base --is-ancestor origin/main origin/beta
rc=0  => main 是 beta 的祖先（ff 可行）

$ git merge-base origin/main origin/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601

$ git rev-list --count origin/main..origin/beta
58
$ git rev-list --count origin/beta..origin/main
0
```

- 方向核对：`main=d61da98`、`beta=b1a242c`，**main 是 beta 祖先**；`beta-only=58`、`main-only=0`，merge-base 即 main 头。
- 与任务背景“预检领先 53”的差异：现 beta 在预检后新增 5 个提交（batch L 合入 preflight 报告、batch M 合入 lease-api verify 报告，均文档/merge），故为 58；当前远端头与任务给定 `beta=b1a242c`/`main=d61da98` 一致。
- 集成支创建：`git checkout -b fix/colab-beta-promote-integrate-20261219 origin/beta`，基点为 `b1a242c`。
- 冲突语义解：**无需冲突解**（main 为祖先，无三方冲突；分支保持 beta 全部 58 个提交，再追加本结算报告提交）。未做 cherry-pick/rebase 改写历史。

## 并发推进与最终核验（beta 由 b1a242c → 443c88ba）

- 本 lane 起始核验时 `ls-remote` 与任务给定一致：`beta=b1a242c`、`main=d61da98`，当时 `beta-only=58`。
- 在推送本 lane 分支后复核 `ls-remote` 发现并发 merge lane 已把 `beta` 推至 `443c88ba`：
  - `443c88b merge: fix/colab-kaggle-shaping-verify2-20261219@7ceed32 into beta (batch N)`
  - `7ceed32 docs(kaggle): re-verify 72h shaping on beta b1a242c + marker COLAB-KAGGLE-SHAPING-VERIFY2-DONE`
  - 该增量 `git diff --stat b1a242c..443c88ba` 仅新增 `reports/kaggle-shaping-verify2-20261219.md`（文档，无运行时代码/测试变更）。
- 处理：将 `origin/beta@443c88ba` 合入本集成支（无冲突），保留本结算报告，使集成支基于最新 beta；最终 `main-only=0`、`beta-only=60`（41 内容提交 + 19 merge）。
- 因新增 beta 增量仅文档，前文针对 runtime 的定向 pytest 与 CLI/harness 冒烟结果仍有效；合并前主会话仍须按最终 `ls-remote` 再核头。

## beta 独有清单（最终 60 = 41 内容提交 + 19 merge；下列 58 为起始 b1a242c 清单，另含上述批 N 2 项）

### 内容提交（40）

```text
0ba6d42 docs(lease): verify colab lease API v2 branch state + failing-first acceptance draft (COLAB-LEASE-API-VERIFY-DONE)
e6b18db docs(reports): COLAB-BETA-PROMOTE-PREFLIGHT-DONE (GO ff; 72h sims green)
0257cc7 docs(reports): beta promote preflight checkpoint (GO, ff; deployment checklist)
82248fe docs(reports): MERGE-COLAB-BATCH-J-DONE report (1 merged, smoke green)
2fc3245 docs: settlement report for OKX workspace provisioning
ebab228 fix: provision okx checkout at /work/okx during bootstrap
57a86df docs(kaggle): 72h shaping sim re-verify on beta (4h shaping + phase) + marker COLAB-KAGGLE-SHAPING-SIM-DONE
af034e9 wip(kaggle): 72h shaping sim evidence checkpoint (4h gap + phase)
0ec5470 docs(reports): MERGE-COLAB-BATCH-H-DONE report (1 merged, 4 no-op ancestor, smoke green)
03c5910 docs(reports): batch G report补正源支删除实绩/并发说明 (MERGE-COLAB-BATCH-G-DONE)
328c5ca docs(reports): MERGE-COLAB-BATCH-G-DONE re-verify (heads matched, both beta ancestors, smoke green)
9d9ef1c docs(reports): note transient 502 on batch G report push
cc34df5 docs(reports): MERGE-COLAB-BATCH-G-DONE report (batch G ancestry no-op)
129360b docs(reports): COLAB-OKX-SWEEP-WS404-RECHECK-DONE report + reproducible smoke
5355309 fix(lease): make dead-kernel 404 evidence terminal and shared
3e04b0c fix(harness): put harness dir on sys.path in -m entry
a9e2b51 docs(kaggle): proactive reclaim online-floor report + marker
37f1910 fix(kaggle): keep online floor during proactive reclaim
1ae3378 docs(kaggle): shaping pushgap 4h report + marker KAGGLE-SHAPING-PUSHGAP-DONE
9d4853c fix(kaggle): enforce 4h shaping push gap with 4-of-5 rotation
b396178 docs(kaggle-stagger): 72h 2-slot pipeline sim backtest evidence + marker KAGGLE-SHAPING-SIM-BACKTEST-DONE
0c18dc1 fix(kaggle-stagger): count distinct slots for simultaneous-replacement check
37333f0 test(kaggle-stagger): 2-slot successor pipeline 72h backtest driver
59a720a docs(kaggle-stagger): record pushed head verification
b8d8679 docs(kaggle-stagger): 72h shaping backtest evidence + marker KAGGLE-SHAPING-BACKTEST-DONE
3c48de8 docs(report): workspace sync source missing no_data fix evidence
bbc8b1a fix(lease): emit explicit no_data for missing workspace source
cf83b6d docs(merge): colab shaping merge report + MERGE-COLAB-SHAPING-20261218-DONE
19861ea docs(merge): colab beta preflight merge report
70bcbdf docs(preflight): beta promotion preflight audit report (GO, shaping conflict still open)
36efb81 docs(executor-telemetry): colab producer report + EXECUTOR-TELEMETRY-COLAB-DONE
7486ead executor-telemetry: colab overflow/lease lifecycle/alive producer + JSONL store
1f8e49c docs(cred): record resign/refresh main integration verification and bridge gaps
a1fbc8e fix(harness): make python -m harness cred import config via harness path
1234619 docs(kaggle-stagger): shaping conflict report + marker KAGGLE-SHAPING-CONFLICT-DONE
2b5f17a fix(executor-telemetry): keep missing colab session telemetry no_data
a1899e1 fix(kaggle-stagger): resolve 4h shaping vs min-online conflict
abcd934 fix(kaggle-stagger): reconcile PLAN lead/shaping params and regression tests
afcef73 wip(kaggle-stagger): align PLAN lead 5.2h and 4h shaping floor (tests pending)
801d508 fix(lease): stop re-hitting dead kernel on heartbeat/okx sweep
```

### Merge 提交（18）

```text
b1a242c merge: fix/colab-lease-api-verify-20261219@0ba6d42 into beta (batch M)
15e1121 merge: fix/colab-beta-promote-preflight-20261219 into beta (batch L)
5ec7a9e Merge remote-tracking branch 'origin/beta' into beta
7a203a2 merge: fix/okx-workspace-provision-20261219 into beta (batch K)
b8962bd Merge remote-tracking branch 'origin/fix/colab-kaggle-shaping-sim-20261219' into beta
721a6d6 Merge fix/kaggle-shaping-sim-backtest-20261218 (b396178) into beta
bb2dd01 Merge fix/colab-okx-sweep-ws404-recheck-20261218 (129360b) into beta
f054f45 Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta
4e5f595 Merge branch 'fix/kaggle-proactive-reclaim-20261218' into beta
92271c7 Merge fix/kaggle-shaping-backtest-20261218@59a720a into beta (report-only: kaggle shaping 72h backtest evidence)
f0392ae Merge commit '3c48de8731dbd8ce7960b99320d4b6074471e851' into beta
84a345f Merge fix/kaggle-shaping-conflict-20261218 (1234619) into beta
8aa74be Merge fix/colab-beta-promote-preflight-20261218 (70bcbdf) into beta
b52773c Merge fix/okx-sweep-dead-lease-20261217 (801d508) into beta
835172f Merge fix/executor-telemetry-colab-20261218 (36efb81) into beta
a2534d2 Merge remote-tracking branch 'origin/fix/executor-telemetry-colab-producer-20261218' into fix/executor-telemetry-colab-20261218
859647e Merge fix/cred-resign-refresh-main-20261218 (1f8e49c) into beta
e0dcb76 Merge remote-tracking branch 'origin/fix/colab-harness-cred-module-20261218' into beta
```

## 整提判定

**GO（整提，供主会话 PR）**：

- `main` 是 `beta` 祖先（最终 `beta=443c88ba`），`main-only=0`，可整提；集成支已包含最新 beta 全部 60 个独有提交与本结算报告。
- beta 相对 main 的受影响运行时代码集中在 workspace provision、Kaggle shaping/autostart、executor lease/telemetry/provider status、cred/harness 入口；对应定向 pytest 与 CLI/harness 真冒烟均通过（见下节）。
- 新增 batch L/M 仅合入报告文档，未改运行时代码；lease API v2 仍未进入 beta（源分支缺失，见新问题/部署说明）。
- 本 lane 不合并 main、不部署；主会话合并前必须重新核 `ls-remote` 头、祖先方向与冒烟查收，若 beta 头再移动需重跑预检/冒烟。

## pytest

隔离 clone、`TMPDIR=/tmp/lane-colab-beta-promote-integrate-20261219/tmp`、`-p no:cacheprovider`：

| 范围 | 命令（tests 列表） | 结果原文 |
|---|---|---|
| workspace provision 相关（5 文件：4repo/okx/per-repo env/stage/per-repo socket） | `python3 -m pytest -q tests/test_workspace_provision_4repo_20261217.py tests/test_workspace_provision_okx_20261219.py tests/test_workspace_provision_per_repo_env_20261218.py tests/test_workspace_provision_stage_repo_env_20261218.py tests/test_gitcred_renew_socket_provision_20261218.py` | `20 passed in 7.93s`，rc=0 |
| executor/cred/provider/telemetry/admin lease（7 文件） | `python3 -m pytest -q tests/test_executor_lease.py tests/test_gitcred_dead_lease_20261218.py tests/test_harness_main.py tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py tests/test_admin_lease_routes.py` | `262 passed, 23 subtests passed in 50.89s`，rc=0 |
| Kaggle shaping/autostart/lease（8 文件） | `python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger_sim.py tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_lease.py tests/test_kaggle_shaping_conflict_20261218.py` | `164 passed in 326.77s (0:05:26)`，rc=0 |

全量 pytest 说明（非阻塞）：`timeout 1500 python3 -m pytest -q -p no:cacheprovider` 在共享负载下跑到 **2291/2453（91%）** 后被 timeout 终止（未产出总 rc），进度中出现 27 个失败标记；单独重跑这 27 个节点结果为 `25 failed, 2 passed in 5.69s`。25 个失败均为本沙箱环境/基线差异：缺第三方包 `mcp_server_colab_exec`（colab_auth/login/remote_runner/run_remote）、`HOME=/tmp` 与 Python 3.13 导致 config/env_report 断言差异、沙箱存在 `/content`、以及未在本 beta diff 中的文档断言 `test_okx_sweep_lifecycle_20261211`；2 个 executor_lease 时序测试在单独重跑时通过（共享 CPU 负载下偶发）。这些失败均不落在本 beta 修改的运行时代码路径，相关定向测试全绿；建议主会话在 Python 3.11 全依赖 CI 再跑一次全量。

## 冒烟（修改模块 + 确切命令 + 结果原文脱敏，rc）

执行目录：`/tmp/lane-colab-beta-promote-integrate-20261219/colab-lab-aec0b1cc`；日志在 lane 目录。

| 模块 | 命令 | 结果原文/关键字段（脱敏） |
|---|---|---|
| `harness/__main__.py` + `harness/cred.py` | `python3 -m harness cred --help` | `usage: cred.py [-h] ...`，`CLI1_RC=0` |
| `harness/__main__.py` + `harness/env_report.py` | `python3 -m harness env-report --help` | `usage: env_report.py [-h] ...`，`CLI2_RC=0` |
| `harness/admin_app.py`（租约 HTTP 入口） | `python3 harness/admin_app.py --help` | `usage: admin_app.py [-h] ...`，`ADMIN_HELP_RC=0` |
| `harness/workspace_provision.py` | `python3 harness/workspace_provision.py --help` | `usage: workspace_provision.py [-h] --work-root ...`，`WS_HELP_RC=0` |
| `harness/kaggle_autostart.py` | `python3 harness/kaggle_autostart.py --dry-run --json` | `"action": "would_launch"`, `"controller_alive": false`（沙箱无 controller，符合预期），`AUTOSTART_RC=0` |
| `harness/kaggle_stagger_sim.py`（kaggle_lease 仿真路径） | `python3 harness/kaggle_stagger_sim.py --hours 72 --tick-s 300 --json --workdir /tmp/lane-colab-beta-promote-integrate-20261219/sim-work` | `SIM_RC=0`；顶层 `"ok": true`；验收窗 `window_h=48.0`，7/7 checks 均 true（`min_online=3`、`no_same_tick_batch_push`、`push_gap_floor=14400s`、`submit_at_most_one_per_4h=1`、`same_tick_replacement_at_most_one=0`、`phase_cycle` 期望 20h/最小 15.2h、`phase_gap` 14400s）。附注：`full_window` 为含 24h 冷启动预热窗的诊断（`ok=false, online_min=0, online_zero_hours=5.0`），不参与顶层验收 `ok`；验收口径为预热后窗口。 |
| `scripts/kaggle_pipeline_backtest_20261218.py`（2 槽接班） | `python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --tick-s 300 --json` | `PIPELINE_RC=0`；顶层 `"ok": true`；`config.measured_h=48.0`；9/9 checks 均 true（`acceptance_two_cycles_min_online` 两周期 min_online=3、`zero_gap_measure_window=0.0`、`min_online_measure_window=3/2`、`one_replacement_per_tick`、`submit_at_most_one_per_4h`、`successor_pipeline_2_slots`、`no_same_tick_batch_push`、`phase_cycle_not_faster`、`push_gap_floor=14400s`）。 |

说明：以上含真实 harness/CLI 进程调用与仿真执行，非仅 unit/build。`kaggle_stagger_sim` 使用 `--tick-s 300` 加速；预检 20261219 已在默认 tick=60 下跑过 72h 全量验收，本次复核语义路径与 checks 全绿。

## 部署 / 回滚清单（本 lane 未部署）

### 0. 提升前

- 记录锚点：`main_prev=d61da98`、`beta_verified=443c88ba`（起始任务头 `b1a242c` 已被批 N 文档推进）；主会话合并前重新 `ls-remote` 确认 `main`/`beta` 未再移动；若 `beta` 再移动，重跑本集成冒烟。
- 备份/确认上一版 harness 部署可回滚；确认 executor 磁盘 ≥20G。
- 只由 merge 会话在主分支执行提升；建议 `git merge --ff-only origin/beta`（或合入本集成支）后只推一次 `main`；本 lane 未直推 `main`/`beta`。

### 1. workspace provision 五仓（executor bootstrap）

- 变更：`WORKSPACE_REPOS` 追加 `okx`（五仓 `bridge / colab-lab / newapi / one-agent / okx`），`PROVISION_VERSION=provision-okx-workspace-20261219.1`；存量 active 租约会被强制重跑一次。
- 验收：五仓均有 `/work/<repo>/.git`，remote 经 broker rewrite；`/work/.colab-lab/workspace-provision.json` 五仓 complete；okx 隔离 lane 仍走 `clone_lane`，不要删 `/work/okx` 之外的 lane 目录。
- 回滚：重新部署 `d61da98` 版 harness；`/work/okx` checkout 可保留；必要时改名/删除 `workspace-provision.json` 强制重跑后重启 monitor。

### 2. Kaggle shaping / autostart

- 变更：push gap 默认硬底 4h、有效间隔 `max((12h+queue_est)/slots,4h)`，5 槽约 3.9h 时轮转 4/5 槽（第 5 槽补位），`proactive_reclaim` 不破 online floor；autostart 运行时代码未变（仅默认值/测试口径）。
- canary 观察：11h `drain_at` 不跌破 3 在线、相邻提交间隔 ≥4h、第 5 槽是否长期闲置、queue≈3.9h 吞吐。
- 回滚：`harness/kaggle_lease.py`、`harness/kaggle_stagger_sim.py` 回 `d61da98` 版并重启 controller；租约状态文件可保留（旧代码忽略未知字段）；若仅节奏过慢可先调 `stagger_min_push_gap_s`。

### 3. executor 租约 / 遥测 / provider status

- 变更：v1 租约 API 仍为 `/api/leases` 创建/列表/查询/ensure、`DELETE /api/leases/{id}`；404 终态共享、缺失 workspace 显式 `no_data`、overflow/lease 生命周期/alive JSONL 生产者、provider status `sessions.active/max` 可 `null`。
- 验收：canary 至少观察一个完整租约周期；JSONL 路径/权限正确；关注 JSONL 只追加 `flush+fsync` 无轮转的磁盘增长。
- 回滚：`harness/executor_lease.py`、`harness/executor_telemetry.py`、`harness/provider_status.py`、`harness/admin_pools.py`、`harness/survival_log.py` 回 `d61da98`；JSONL 可手工轮转/截断；确认仓外消费方能容忍未知字段。

### 4. cred / harness 入口

- 验收：仓库根 `python3 -m harness cred --help` rc=0；`env-report --help` rc=0；不输出任何凭据。
- 回滚：`harness/__main__.py`、`harness/cred.py` 回 `d61da98`。

### 5. lease API v2（不在本次整提范围）

- `fix/colab-lease-api-v2-20261216` 在 origin 不存在；beta/main 仅有 v1 租约 API。`reports/colab-lease-api-verify-20261219.md` 仅文档与失败验收草稿，**不得宣称 v2 已上线**；待负责人恢复分支/提供 SHA 后另立任务。

### 6. 提升与回滚流程

- 提升：merge 会话在主分支 ff 到 `origin/beta`（或合入本集成支）并只推一次 `main`；严禁本 lane 直接推 `main`/`beta`。
- 故障处理：优先回滚部署（恢复上一版 harness），再判断是否回滚 main。
- main 回滚（需显式批准，改写公共分支）：`git reset --hard d61da98 && git push --force-with-lease origin main`；或保留历史用 `git revert` 区间。状态文件：`workspace-provision.json` 可重建；`kaggle-lease.json` 不删；`executor-telemetry.jsonl` 手工轮转。

## 新问题

1. **任务背景 count 与当前 beta 头差异（非阻塞，已解释）**：背景称 beta 领先 main 53，现远端 beta=`b1a242c` 已到 58（预检后新增 5 个提交：3 文档 + 2 merge），均为文档/合并，未改运行时代码；当前 `ls-remote` 与任务给定头一致。影响：报告/脚本不要硬编码 53，应以本次核验/合并时 ls-remote 为准。
2. **集成期间 beta 并发推进（非阻塞，已跟进）**：任务给定 `beta=b1a242c` 在本 lane 运行期间被批 N 推进到 `443c88ba`（仅新增 Kaggle shaping 复核报告文档 + merge）；已将新 beta 合入集成支，最终 head 见推送核验/结算。影响：主会话合并前必须再次 `ls-remote`，不能仅依赖任务初始 SHA。
3. **本沙箱全量 pytest 不可作为完整绿证（非阻塞，环境/基线）**：全量跑到 91% 超时；单跑失败节点为缺 `mcp_server_colab_exec`、Python 3.13/HOME=/tmp、`/content` 存在及未改动文档断言；另 2 个 executor_lease 时序用例在共享负载下全量中出现失败、单独重跑通过。影响：建议主会话在 Python 3.11 全依赖 CI 再跑全量；本次整提判定基于受影响模块定向 pytest 全绿 + CLI/harness 真冒烟全绿。
4. **无新增阻塞代码缺陷**：未发现需要 BLOCKED 的新问题；未部署，故无部署后判定。

`COLAB-BETA-PROMOTE-INTEGRATE-DONE`
