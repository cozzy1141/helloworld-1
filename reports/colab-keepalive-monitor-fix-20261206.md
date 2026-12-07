# colab-lab 阻塞保活 monitor 冻结修复 — 2026-12-06

状态：**进行中（骨架检查点）**

- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 分支（仅此分支，不写 main、不部署、不改生产开关）：`fix/colab-keepalive-monitor-20261206`
- 基线：main `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`
- 实际后端/主机：executor `76ba248c8f1c`（`hostname` 实测，代码/测试面）；control-plane `hcss-ecs-47d5`（仅凭据 staging 双路径核对，未在此构建/打包）
- 任务背景：3701 KA-AB-FAIL — blocking 组中位存活 3629.9s（生存腿 PASS，legacy 3627.1s，两臂均活满 60min 窗、无增益证据），维护腿破裂（探活自 +119s 起全部 queued 超时、60min 内成功探活 0 次、`_restart_serve` 冻结 3390s、env/kill 维护 cell queued 超时、最终靠 unassign 整机释放）。生产标志保持默认关，本 lane 只修代码不启用。

## Seg0 Gate0（PASS，待终稿回读）

- `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（397B，chmod 600）；控制面双路径 `/tmp/credstage/.config/git/credentials` 同文件 md5 前缀核对一致（不回显内容）。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD refs/heads/main …` rc=0。
- 独占克隆：`/work/colab-lab-ka-fix`（新建目录，非共享旧树）。

## Seg1 3701 证据回读与冻结机制定位

回读源：`origin/exp/colab-bootstrap-ab-20261206:reports/colab-bootstrap-ab-20261206.md`（95 行，终判 KA-AB-FAIL）；对照 `origin/exp/colab-keepalive-ab-20261206:reports/colab-keepalive-ab-20261206.md`（3701 前置 BLOCKED 报告，非生存样本）。以下源码行号均指基线 main `5f5372e` 的 `harness/executor_lease.py`。

3701 实测（报告 Seg2–Seg4）：blocking `9db8ae204cf3` 第 1/2 次探活于 ACTIVE 后 +119s/+239s 均 `Timed out waiting for kernel execution`，`01:30:50` degraded 后冻结，60min 内成功探活 0 次（`last_alive=None`）、存活 3629.9s 系窗终删失；legacy `4179a039b95b` 每 ~60s 探活成功至窗终、3627.1s。窗终维护：blocking env 探针 120.8s 超时、residue-kill 118.9s queued 超时，靠 unassign 整机释放；legacy 两者 0.7s/1.2s rc=0。

冻结机制逐项举证（不猜）：

| # | 环节 | 源码/实测证据 | 后果 |
| --- | --- | --- | --- |
| 1 | 同 kernel FIFO 队列 | `_bootstrap` 阻塞两阶段：首 cell 启动 serve 后，同一 `kernel_id` 发独立 wait cell（`executor_lease.py:1696` `include_blocking_wait=not blocking`，`:1771-1775` 以 `max(bootstrap_timeout_s, bootstrap_blocking_timeout_s=13h)` 发 `build_blocking_wait_script`）；wait cell 占 kernel 等 serve pid 死亡 | 其后所有同 kernel `execute_code`（探活/env/kill）排在 wait cell 之后 → 3701 自 +119s 起全部 queued 超时 |
| 2 | 探活 queued 被误判为「runtime 活、serve 死」 | `_probe_once`（`:2343`）非 0 rc 分支（`:2378` 附近）无条件 `return False, f"probe rc=...", True`（`:2379`），不区分错误文本；3701 错误原文即 queued 超时 | `_probe_active`（`:2510`）`degraded and failures==degraded_at and runtime_alive` 成立 → 触发同 kernel `_restart_serve`，而不是走新 kernel 恢复 |
| 3 | `_restart_serve` 阻塞时超时被拉到 13h | `executor_lease.py:2381-2418`：`bootstrap_blocking` 时 `timeout=max(bootstrap_timeout_s, bootstrap_blocking_timeout_s)`（默认 46800s），且 `build_bootstrap(...)` 默认 `include_blocking_wait=True`（`:2394-2399`，定义 `:672`）——重启 cell 本身还带等待段 | 重启 cell 排在 wait cell 之后、又给了 13h 客户端超时 → monitor 线程在同步 `execute_code` 里冻结（实测 3390s 至窗终） |
| 4 | monitor 单线程同步调用、无旁路 | `_monitor_loop`（`:2210`）单线程顺序遍历租约同步调用 `_probe_active`（`:2240`）；`_probe_active` 同步调用 `_restart_serve`（`:2514`）；`execute_code` 无 cancel API（仓内先例 `harness/remote_runner.py:60-63` 明示阻塞调用不能真正中断远端 kernel） | 一次冻结卡死整轮监控：后续探活/TTL/maybe_rotate/workspace sync 全部停摆；`_probing` 集合（`:2462`）只防重入、不能解冻；失败计数冻结在 2，永远到不了 `probe_fail_limit=4` 的 `_recover` |
| 5 | 无取消检查 | `_restart_serve` 全程不查 `self._stop`、不查 per-lease `_cancel` 事件（`stop()` 于 `:1857` 置位该事件，但重启路径从不读）；`_probe_active` 的 `finally` 只在返回后清 `_probing`（`:2531`） | 用户 stop/TTL 都不能让在途重启提前返回（当时） |
| 6 | 状态不可观测 | `_restart_serve` 不写任何租约字段、不打日志（异常静默 `return False`，`:2430-2431`）；冻结期间 store 只有 `probe_failures=2/degraded=true`（3701 CP2–CP6 逐点如此） | 观测面与「正常 degraded 等下一周期」不可区分，这正是 3701 报告「store 仍报 active/degraded 掩盖维护死亡」 |
| 7 | 降级/恢复路径被关死 | 唯一绕过旧 kernel 的路径是 `_recover`（`:2060`，`create_session` 新 kernel 后探活，`:2094-2100`），但其入口条件 `failures>=fail_limit`（`:2525-2528`）在冻结后不可达 | 「维护 cell 不被饿死」在当时设计下不成立：探活、restart、env、kill 全走同一 queued kernel；`blocking_maintenance_policy="queue"`（`:270`）仅校验取值（`:215`），无任何分支实现 |
| 8 | 锁 | `_probe_active` 只在短临界区持 `_lock` 取 live 快照并登记 `_probing`（`:2455-2463`），探活/重启本身不在 `_lock` 内 | 排除「锁被长期持有冻住他方」：冻结是单 monitor 线程同步阻塞，不是锁；修复重点是给该同步调用加有界等待+取消+状态，而不是动锁 |

结论：冻结 = (1) 同 kernel FIFO + (2) queued 错误误判 runtime_alive + (3) 13h 超时 + (4) 单线程同步监控 + (5)(6) 无取消/无状态 的叠加。任一环单独修都不足以保证「有界返回 + 状态推进」；Seg2 按此逐项修。注意 `_bootstrap` 阶段二 wait cell 在 bootstrap 工作线程（非 monitor 线程）且本就是阻塞保活实验的设计件，本 lane 不动它——修的是 monitor 侧对该队列的处置。

## Seg2 修复

只改 `harness/executor_lease.py`（+ `tests/test_executor_lease.py`），默认开关不变：`bootstrap_blocking=False`（`:266`）、`blocking_maintenance_policy="queue"`（`:270`）均未动；不改 `_bootstrap` 阶段二 wait cell（bootstrap 工作线程里的实验设计件），修的是 monitor 侧对其队列的处置。

| 冻结环节（Seg1 #） | 修复 | 位置 |
| --- | --- | --- |
| #3 13h 超时 | `_restart_serve` 传给 `execute_code` 的 timeout 改为 `min(restart_serve_timeout_s, bootstrap_timeout_s)` 并 clamp `[1,300]`，恒与阻塞开关无关；新增配置 `restart_serve_timeout_s=300` | `LeaseConfig.restart_serve_timeout_s`；`_restart_serve` 超时计算 |
| #3 带等待段 | 重启 cell 恒 `build_bootstrap(..., include_blocking_wait=False)`，打印 `__BRIDGE_BOOTSTRAP__ ok` 即返回（等待段留在 `_bootstrap` 阶段二，重启路径不再往同 kernel 重排等待 cell） | `_restart_serve` 内 `build_bootstrap` 调用 |
| #4 同步冻结 | `execute_code` 在守护工作线程执行，主线程按 `time.monotonic()` deadline join 并以 50ms 步长轮询；远端无视 timeout 时本地仍按 `timeout_s` 返回 False。诚实边界：仓内已有先例注明 `execute_code` 无 cancel API、不能真正中断远端 kernel（`remote_runner.py:60-63`），故被放弃的远端 cell 可能仍在队列里、其结果被丢弃——这正是要靠下一项 queued 降级避开同 kernel 的原因 | `_restart_serve` 工作线程 + deadline 循环 |
| #5 无取消 | join 循环每次轮询 `self._stop` 与 per-lease `_cancel` 事件（`stop()` 置位点不变）；启动前/ bootstrap 后/探活前各查一次；cancel 后立即返回并落 `cancelled` 状态 | `_cancelled()` + deadline 循环 |
| #6 不可观测 | 全程写回租约字段 `restart_serve_state`（`running/succeeded/failed/timeout/cancelled`）、`restart_serve_started_at/finished_at/timeout_s/error`（error 经 `_redact`）；单飞登记 `_restarting_serve`，同 lease 第二个重启调用立即 False 并打 `lease_restart_serve_skipped` 警告；timeout/cancel/queued 均有 warning 日志。状态只在仍为 ACTIVE 时写（`_update_if`），stop 接管后不复活租约 | `_record()`、`__init__._restarting_serve` |
| #2+#7 queued 误判与降级关死 | 新增 `_is_kernel_queued_error()`（匹配 `waiting for kernel execution` / `timed out waiting for kernel`，大小写不敏感）：`_probe_once` 非 0 rc 且命中 queued 时 `runtime_alive=False`；`_probe_active` 在 degraded 时刻命中 queued 则打 `lease_probe_queued ... skip_same_kernel_restart=1` 并跳过同 kernel 重启，失败计数继续推进，满 `probe_fail_limit` 走既有 `_recover`——它用 `create_session` 开新 kernel 探活（`:2094`，仍只读查活现存分配、不新建 runtime），维护 cell 绕开旧 queued kernel | `_KERNEL_QUEUED_MARKERS`、`_probe_once` rc!=0 分支、`_probe_active` queued 分支 |
| #8 锁 | 不动锁：Seg1 已举证冻结非锁所致；新代码只在登记单飞集合时短持 `_lock` | — |

行为变化边界（须在重跑 A/B 时复核，本 lane 不宣称已验证）：blocking 模式重启成功后不再补发 wait cell（旧实现从未真正工作过——带等待段的重启 cell 要等新 serve 再次死亡才返回）；queued 探活满 fail_limit 后 `_recover` 把 live kernel 换成新 kernel，后续探活走新 kernel。非阻塞默认路径除了「重启 timeout 恒封顶 + 状态字段 + queued 分类」外语义不变。

## Seg3 单测与离线干跑（进行中，Seg4 双侧回测待填）

- 更新既有 `test_restart_serve_blocking_timeout_not_capped_at_300` → `test_restart_serve_timeout_capped_even_when_blocking`：默认 300s、blocking+`bootstrap_timeout_s=60` 时为 60s（非 46800），重启代码无 `wait_for_bridge/__BRIDGE_HEARTBEAT__`，状态落 `succeeded` 且 started/finished/timeout/error 字段齐。
- 新增 `test_probe_once_queued_error_is_not_runtime_alive`：queued 错误原文 → `runtime_alive=False`；普通 rc!=0 → `True` 不变。
- 新增 `test_restart_serve_bounded_when_bootstrap_cell_queued`（冻结复现，假队列）：假 `execute_code` 的 bootstrap cell 挂在 `threading.Event` 上 5s 无视 timeout；`restart_serve_timeout_s=1` 时调用 <3s 返回 False，状态 `timeout`、字段齐、且未再发探活 cell。旧实现在此会等满 5s 并返回 True。
- 新增 `test_restart_serve_cancellation_returns_promptly`（假队列+取消）：重启在途时可观测到状态 `running`，置位 per-lease cancel 事件后调用 promptly 返回 False、落 `cancelled`。
- 新增 `test_probe_queued_recovers_on_new_kernel`（离线干跑复现 3701 维护腿，假队列+假时钟 `now` 参数注入）：旧 kernel-1 探活全 queued → degraded 时刻无任何同 kernel bootstrap cell、失败计数 1→4 推进 → `_recover` 在新 kernel-2 探活成功，`probe_failures=0/degraded=False/recovered=True`、live kernel 已切换；证明探活全 queued 时维护（recover 探活）cell 仍可达。
- 定向结果（执行端 `76ba248c8f1c`）：`-k 'restart_serve or probe_queued or probe_once_queued or probe_degraded or probe_success'` → 10 passed；整文件 `tests/test_executor_lease.py` → 93 passed。

## Seg4 双侧回测

同步重跑（同一命令、同一时点基线，两侧均在执行端 `76ba248c8f1c`）：`python3 -m pytest -q -p no:randomly --tb=no`。main 侧用 detached worktree 固定在基线提交 `5f5372e`（运行后已删除该对照工作树，不入仓）。

| 侧 | 提交 | 收集 | 通过 | 失败 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| 候选 | 本分支（Seg2 代码尖 `1bd3e2b`） | 1329 | 1304 | 25 | 650.05s |
| main | `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3` | 1325 | 1300 | 25 | 562.91s |

失败集逐名比对（脚本从两份完整输出的 `FAILED` 行提取全名求对称差）：**对称差 = ∅（0 个名字）**，两侧失败名各 25 个完全相同：`test_admin_app` 1、`test_colab_auth` 7、`test_config` 1、`test_env_report` 2、`test_login_finish` 3、`test_login_start` 4、`test_remote_runner` 2、`test_run_remote` 5；短摘要显示多为本执行端环境缺可选模块（`ModuleNotFoundError`，如 `mcp_server_colab_exec` 依赖链）一类，与本次改动文件无关。候选比 main 多出的 4 个通过正是 Seg3 新增的 4 个测试（更新的既有测试改名后两侧均通过，不进失败集）。

- 定向面：`tests/test_executor_lease.py` 整文件候选 93 passed（89 基线 + 4 新增）。
- 构建纪律：仅在执行端跑 pytest 与 `py_compile`（三文件 rc=0）；未在控制面构建、未本地打包 Docker、未拉镜像。执行端无 `ruff`/`black` 模块（`No module named ruff/black`），未为此安装任何东西——lint 以 CI 为准，本 lane 不宣称 lint 通过。
- main 漂移登记：双侧运行与 Seg1/Seg2 推送回读时 main 恒为 `5f5372e`；其后他 lane 将 main 推进到 `521a165684e962d375bc0dc4d2dc4127927e8464`（plug-provider 合入，非本 lane 写入）。其对 `executor_lease.py` 的改动仅 `_pi_version_from_package` 懒导入一处（与本修复区域不重叠）；`git merge-tree --write-tree --merge-base=5f5372e fix/... origin/main` rc=0（树 `3bb4ac1cff67bd79697f2215b1e479f77398fdf1`）——仅预演未合并。独立复验 lane 若在新 main 上复核，须以当时 main 为准重跑双侧。
- Gate0 补记：另以 `git clone --filter=tree:0 --no-checkout` 在独占 scratch 目录复核克隆可达（rc=0，`.git` 508K，复核后已删除 scratch；工作树仍为上文独占克隆）。

## Seg5 保活开关决策建议

**建议：生产开关保持默认关（控制面 env 未设/`0`、`bootstrap_blocking=False`），本修复不得仅凭代码离线通过直接启用。** 3701 的教训是生存腿 PASS 也会被维护腿破裂推翻，且当次两臂均活满 60min、无增益证据；本修复只证明「monitor 不再冻结、queued 有降级路径、状态可观测」，没有证明阻塞保活有生存收益。须先由独立 lane（第 6 步复验）完成部署映射与重跑 A/B，下述判据逐项全 PASS 才可向主代理建议分阶段启用；任一 FAIL 即保持默认关、回修复 lane，不放宽判据。

重跑前置门（缺一不开跑，逐项回读记录）：

1. 授权部署 lane 落盘部署映射：部署产物对应提交全长（含本修复、且已与当时 main 合并/对账）、控制面 `BRIDGE_BOOTSTRAP_BLOCKING` 实际值、远端 env 是否预置，双开关逐臂定值并留痕。
2. S0 默认关冒烟在该部署实例上 PASS：ACTIVE 无心跳等待段、probe/workspace sync/git 凭据/npm ci 无破坏、stop 在口径内 STOPPED 且无残留 holding。
3. S1 阻塞短冒烟（单账号、短时）PASS：ACTIVE 先于 wait 且同 kernel、wait 原始 rc/stdout 记录在案、wait 结束不把 ACTIVE 租约拖回失败态、kill/stop 最终释放无孤儿 kernel/runtime。
4. A/B 预登记齐备：同账号依次 A/B 非并行、样本量 n 与中位/删失汇总口径预登记、当前无 holding、账号基线差异登记为混杂。

A/B 维护腿判据（核心，逐项独立判定）：

1. **生存腿**：阻塞组中位存活 ≥30min（删失样本按预登记口径计，不得以单次长存活替代中位）；同时与 legacy 臂/KM 基线对照记录差值与置信局限——无增益证据时即使过线也只记「未证伪」，不得宣称保活有效。
2. **探活不冻结**：60min 窗内成功探活 >0 次且节奏与 `probe_interval_s` 同量级（`last_alive` 非 None）；无「≥10min 无成功探活且无任何状态推进（`probe_failures/last_probe_at/restart_serve_*` 不变）」的冻结窗；多租约场景下其余租约探活/TTL 不被拖住。
3. **重启有界且可观测**：每次 `_restart_serve` 尝试都在 `restart_serve_timeout_s`（≤300s）+一次探活超时内收敛，`restart_serve_state` 必落 `succeeded/failed/timeout/cancelled` 之一且 started/finished 时间齐全；不存在 `running` 悬挂超界的样本。
4. **queued 有降级**：若探活出现 queued 超时，必须能看到 `lease_probe_queued` 跳过同 kernel 重启、失败计数继续推进、并在 `probe_fail_limit` 内到达新 kernel 恢复或 lost——维护路径（env 探针、kill）最终在 live/新 kernel 上 rc=0 且在各自超时内完成，不得重现 3701 的 120s queued 超时后靠 unassign 收场。
5. **优雅回收**：窗终或 stop 以 kill 路径（非仅 unassign 整机释放）终止并释放 runtime，`assignments` 只读复查 unmatched、无孤儿 kernel/runtime；同账号下一条 lease 能成功 allocate/ACTIVE 为辅助证据。
6. **全维护面**：在 `role=active + sync_workspace=True` 的冒烟里 workspace sync/git 凭据/npm ci 无破坏（3701 因 pool+sync off 未测此三路，重跑不得再缺）。
7. **生产面无扰**：实验期生产 floor/holding 不受影响、rotation 持续 ticking、双臂 flag 传播以租约进程 env 实读与 cfg 一致（blocking 臂远端 env 不可读时以渲染标记+队列行为+日志三方对账并明示局限）。

残余风险（重跑时须盯防，不因离线通过而豁免）：被本地 deadline 放弃的远端 cell 可能在 wait 结束时迟到执行（`execute_code` 无 cancel API），须观察有无迟到 bootstrap 与新 kernel 的 serve 双实例冲突（bootstrap 的 kill_old 按 NAME 收敛）；queued 分类依赖外部运行时错误原文（`Timed out waiting for kernel execution`）——即使外部改文案，本修复第二层封顶仍保证重启 300s 内返回、状态机靠失败计数继续推进到恢复，不会重演 13h 冻结，但降级会变慢；正常阻塞运行中 wait cell 仍占旧 kernel，探活 queued 超时仍可能周期性出现，靠新 kernel 恢复兜底，其代价（多一次 session/探活延迟）须在重跑中量化。

## 收尾台账与纪律自证

| 段 | commit | 内容 | push/回读 |
| --- | --- | --- | --- |
| 骨架 | `91638adb8e19ff552dcafe937079230bc657e74a` | Gate0 + 骨架检查点 | push rc=0，分支头 ls-remote 回读同值 |
| Seg1 | `63e625ef72ef1ce4e26c5d6fbb26a312771a5717` | 3701 证据回读 + 冻结机制八项举证 | push+回读同值；main 仍 `5f5372e…` |
| Seg2/Seg3 | `1bd3e2b632bf7de13ffe0f9458729cbd2fa70f50` | 代码修复 + 4 新增单测 + 更新封顶测试 + Seg2/Seg3 报告段 + 定向 93 passed | push+回读同值；main 仍 `5f5372e…` |
| Seg4/Seg5（本提交） | 本提交（自身 hash 以最终回读为准） | 双侧回测 + 开关决策判据 + 台账 + 终态标记 | push 后 ls-remote 回读；回读验证见后续 tip-independent 追加段，不改变本段结论 |

- 实际后端 = GitHub 显式远端 `https://github.com/stickland1101/colab-lab.git`；实际主机：执行端 `76ba248c8f1c`（克隆/代码/全部测试在此），控制面主机 `hcss-ecs-47d5` 仅作凭据双路径核对（`/tmp/credstage` 与执行端 `/work/credstage` 同文件，未在此构建/打包/改代码）。
- 分支头 ls-remote 回读值：Seg2 代码尖 `1bd3e2b632bf7de13ffe0f9458729cbd2fa70f50`（终稿提交前实测）；main 于本 lane 期间由他 lane 推进至 `521a165684e962d375bc0dc4d2dc4127927e8464`（见 Seg4 漂移登记，非本 lane 写入）；终稿尖以推后回读为准。
- 纪律自证：仅写分支 `fix/colab-keepalive-monitor-20261206`，未写 main、未合并、未部署、未改生产开关（`admin_app.py` 未触碰，`bootstrap_blocking` 默认仍 False）；未启 kernel、未建真实 lease、未做 Docker 构建/本地打包；凭据仅经 `~/.config/git/credentials`（0600）供 git，值未打印、未入报告。
- 终态结论：代码修复、单测（含冻结复现与离线干跑）、双侧对称差 ∅ 均已完成；生产启用仍须独立 lane 按 Seg5 重跑 A/B 维护腿全判据——该复验是任务预定的第 6 步，不属本 lane 缺口。

### 推后回读验证（终稿提交后追加，tip-independent）

- 终稿提交 `3648b78add1b0745c99cfa3536be101c721defdf` push 后实测回读：`refs/heads/fix/colab-keepalive-monitor-20261206` = `3648b78add1b0745c99cfa3536be101c721defdf`（与本地 HEAD 一致）；`refs/heads/main` = `521a165684e962d375bc0dc4d2dc4127927e8464`（他 lane plug-provider 合入，本 lane 未写 main）。
- 本追加段仅改本报告一节、文档提交 ff 前进分支尖，代码与双侧结论不变（代码尖仍为 `1bd3e2b632bf7de13ffe0f9458729cbd2fa70f50`）；最终分支尖以收尾 ls-remote 回读为准，marker 行保持全文唯一并居文末。

COLAB-KA-MONITOR-FIX-DONE
