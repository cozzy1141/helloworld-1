# KA-maint 合入报告 — reports/ka-maint-merge-20261207.md

- Lane: KA-maint 合入刀（本仓唯一 main 写者）；合入后不部署，GHCR 车由监督接力。
- 显式远端（未从租约文件推断）: `https://github.com/stickland1101/colab-lab.git`
- 前提 main（合入前）: `647e54a09af7df7083854e130689b650dfa9d42d`（KA-monitor 已合入部署）— 回滚点。
- 候选: `fix/colab-bootstrap-maint-20261206-r2` @ `dc82e9f91380641780df1c2dd8ca78fc157cd246`。
- 合入准备报告: `reports/ka-maint-mergeprep-20261207.md`（候选分支上，Seg0–3）。
- 合入结果（新 main）: `8da4ea188a516699b6c58a0c0dfe71616fc98b96`（merge commit，双亲 647e54a + dc82e9f，含候选全部 34 个提交）。

## Seg0 — Gate0 自证（凭据值永不输出）

- 标准路径: `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/.git-credentials` 及 `~/.git-credentials`；`chmod 600` 两处；`git config --global credential.helper store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/fix/colab-bootstrap-maint-20261206-r2 refs/heads/merge/ka-maint-20261207` → **rc=0**，回读原文：
  - `refs/heads/main` = `647e54a09af7df7083854e130689b650dfa9d42d`（前提未漂移）
  - `refs/heads/fix/colab-bootstrap-maint-20261206-r2` = `dc82e9f91380641780df1c2dd8ca78fc157cd246`
- 租约轮换期间 /work 工作区被清，本报告数字以「远端分支 + verify 分支状态文件」为准重建核验，未重做已完成步骤。
## Seg1 — M1 试合入与冲突处置

- 试合入分支 `merge/ka-maint-20261207` 自前提 main `647e54a` 切出，`git merge --no-ff` 候选 `dc82e9f`。
- 预演 `git merge-tree --write-tree --name-only 647e54a dc82e9f` → rc=1，唯一冲突文件 `harness/executor_lease.py`（与 mergeprep 报告 Seg3 一致）；`tests/test_executor_lease.py` 自动合并。
- 冲突共 2 hunk，处置（按 mergeprep Seg1「双侧保留」原则）:
  1. 导入段（自动合并且保留双 import）— 合入树 L53–54 原文：`import provider_status as pstatus`（KA-monitor 新增）与 `import serve_client`（KA-maint 新增）**都留**。
  2. LeaseConfig 字段块 (~L272) — 并集：`blocking_maintenance_policy: str = "queue"` 双侧同值合并注释，另保留 main 侧 `restart_serve_timeout_s: int = 300` 与候选侧 `serve_health_timeout_s: int = 10`（双侧代码均有引用，getattr 兜底不变）。
  3. `_restart_serve` 体 (~L2761) — 并集：候选侧策略分发（bridge→`_restart_serve_bridge`、interrupt→`_maybe_interrupt_kernel`，仅阻塞开时生效）置于 main 侧有界单飞机（`_restarting_serve`/`_record`/`_cancelled` + 300s 封顶）之前；默认关时 policy 恒 queue，走 main 有界路径，行为零变化。
- 核验：冲突标记清零；`python3 -m py_compile harness/executor_lease.py` OK；AST 核查无缺失/未用顶层 import；引用点 `serve_client.bridge_health`/`bridge_exec`、`pstatus.publish_status` 均在树内。
- 提交集核对：候选 34 个提交 subject 全部含于试合入（comm 差集 = 0）。
- Checkpoint：试合入 commit `8da4ea1` 后立即 push `merge/ka-maint-20261207`，ls-remote 回读 = `8da4ea188a516699b6c58a0c0dfe71616fc98b96`，rc=0。
## Seg2 — M2 双侧全量对账（前提 main 647e54a vs 合入结果 8da4ea1）

- 口径：隔离 worktree 同机同解释器（Python 3.13.18 / pytest 8.4.2）；62 个 `tests/test_*.py` × 2 侧逐文件交错执行，单文件 180s/侧上限，junit XML 留档；两侧 tests/ 文件集合 diff 为空（TESTSET-DIFF-EMPTY）。
- 状态落盘：每文件 checkpoint 推 `verify/ka-maint-bilateral-20261207` 的 `bilateral-results-20261207.jsonl`（126 条 = 124 + 2 条 900s 复跑），租约轮换后自该分支断点续跑，最终 ALL-DONE。
- 双侧 totals（junit 聚合，900s 复跑优先）:
  - main @647e54a: **1415 tests = 1382 passed / 25 failed / 8 skipped / 0 errors**
  - merge @8da4ea1: **1427 tests = 1394 passed / 25 failed / 8 skipped / 0 errors**（+12 = 候选在 `tests/test_executor_lease.py` 新增测试）
- 逐文件 rc：54/62 文件双侧 rc=0；8/62 文件双侧 rc=1 且失败数逐文件相等（test_admin_app 1、test_colab_auth 7、test_config 1、test_env_report 2、test_login_finish 3、test_login_start 4、test_remote_runner 2、test_run_remote 5）。
- `test_snt2_hazard_estimator.py` 双侧同 rc=124（>180s）→ 隔离复跑 900s 上限，双侧各 **rc=0、9 passed**（证伪为环境慢，非代码回归；无 sleep/retry/Skip、未放宽断言）。
- 失败集 symdiff 原文：**main failed-set 25 条 == merge failed-set 25 条，symmetric difference = ∅（symdiff=0）**；全部为租约环境缺可选依赖/凭据的测试（auth/login/remote-runner/optional-deps 类），非代码回归。
- 注：本租约缺依赖较多，失败数 25 与 mergeprep Seg2（aad9398c 基线、84F）口径不同属环境差异；门禁为双侧 symdiff=0，已满足。
## Seg3 — M3 开关复核 + M4 合入事实 + 回滚点

- M3 grep 自证（合入树 @8da4ea1，与 main 侧逐行一致）:
  - `harness/executor_lease.py:270` — `bootstrap_blocking: bool = False`（default-off）
  - `harness/executor_lease.py:285` — `blocking_maintenance_policy: str = "queue"`（default-off）
  - `harness/admin_app.py:361` — `os.environ.get("BRIDGE_BOOTSTRAP_BLOCKING", "0")`（env 默认 "0"）
  - 运行时兜底：`_effective_maint_policy` 在 blocking 关时恒返回 `"queue"`。
  - 结论：keepalive 相关开关三处仍 default-off，生产行为零变化。
- M4 合入（M2/M3 全绿后执行）：`git push origin 8da4ea1:refs/heads/main` → 快进 `647e54a..8da4ea1`，rc=0；推后 ls-remote 回读 `refs/heads/main` = `8da4ea188a516699b6c58a0c0dfe71616fc98b96`（= merge/ka-maint-20261207，含候选全部提交）。
- 报告分段写入 main：seg0 a829c31 → seg1 43d7c38 → seg2 27c20a4 → seg3 本段，每段 ≤40 行、每段 push 后 ls-remote 回读。
- 回滚点：`647e54a09af7df7083854e130689b650dfa9d42d`（回滚命令 `git push -f origin 647e54a:refs/heads/main`，仅监督/本刀可执行）。
- 禁止项均未触犯：未部署、未重启生产控制器、未改网关凭据、未打印任何密钥/token；长测试 setsid 脱离 + 轮询日志。

KA-MAINT-MERGE-DONE
