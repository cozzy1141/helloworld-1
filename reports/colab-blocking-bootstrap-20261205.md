# Colab 阻塞式 bootstrap 保活实验设计

- 日期：2026-12-05
- 分支：`feat/colab-blocking-bootstrap-20261205`
- 执行后端：remote（本 lane）；租约 hostname：未分配，本 lane 不执行生产切换
- 代码仓库：`https://github.com/stickland1101/colab-lab.git`
- 状态：代码已实现，实验待主代理排期

## 背景与假设

Colab 官方口径是 idle timeout 只在代码执行终止后计时。现版 bootstrap cell 启动后台 `bridge serve` 后立即返回，kernel 进入 idle；既有生存数据为 KM 中位存活 6.1 分钟、10 分钟内死亡 72.8%。

本实验让 bootstrap cell 在 `serve` 前台等待，保持 kernel executing，验证空闲租约的生存是否显著延长。代码开关默认关闭，生产维护路径默认不改变。

## 实现

`harness/colab_templates.py` 保留原 bootstrap 主体，并追加由渲染侧控制的等待段。等待段读取 `BRIDGE_BOOTSTRAP_BLOCKING`：值为 `1`、`true`、`yes` 或 `on` 时轮询 serve PID，每 30 秒打印 UTC 时间戳和 PID 心跳；PID 消失后读取日志尾，打印 `__BRIDGE_EXIT__` 并以状态码 2 结束 cell。PID 不存活的路径有 mock 覆盖。

`harness/executor_lease.py` 新增 `LeaseConfig.bootstrap_blocking` 与 `bootstrap_blocking_timeout_s`。默认值分别为 `False` 和 13 小时；启用配置时 bootstrap 请求超时至少为 13 小时，避免旧的 15 分钟请求超时截断观测。`harness/admin_app.py` 从 `BRIDGE_BOOTSTRAP_BLOCKING` 读取实验配置，默认关闭。模板默认渲染仍使用 `BOOTSTRAP_BLOCKING_DEFAULT = False`，远端环境变量可单独开启等待。

`blocking_maintenance_policy` 是显式选项，当前默认值为 `queue`，可取 `queue`、`interrupt`、`bridge`。本 lane 只实现并验证 `queue`，其余值作为后续实验处置选项保留，不改变现有维护语义。

## Kernel 占用冲突与维护调用点

阻塞 bootstrap 与下列调用点共用同一 Colab kernel 的 `execute_code` 通道：

1. 创建/恢复：`LeaseManager._bootstrap` 调用 `build_bootstrap`，阻塞 cell 会占住 kernel。
2. 停止：`LeaseManager._stop_worker` 调用 `build_kill_script`；默认排队，停止请求等待 bootstrap cell 结束或超时。
3. 恢复/周期探活：`LeaseManager._recover` 与 `_probe_active` 调用 `build_probe_script`；默认排队，探活延迟按请求超时和 Colab 队列情况量化。
4. 工作区同步：`sync_workspace` 的 init、分片、解压 cell 默认排队；bootstrap 成功后才会进入同步，阻塞模式下需先结束等待。
5. Git 凭据同步与 npm ci 启动：它们由工作区同步成功后通过同一通道发起，默认随同步排队。

默认 `queue` 保证旧路径可用：不 interrupt kernel、不偷偷改成 bridge exec/sync，也不改变 kill、probe、workspace sync 的调用顺序。实验记录必须同时记录维护请求时间、cell 实际开始时间、cell 完成时间和排队延迟；若维护 SLA 不可接受，再由主代理选择 `interrupt` 或独立 bridge 通道并单独评估语义。

## 实验边界

本 lane 只交付模板、配置、测试和设计报告，不切生产租约、不改变 main、不执行 Colab A/B。后端优先级为 remote；实际租约 hostname 由主代理排期时写入实验记录。

## 实验设计

由主代理在控制面排期执行，不在本 lane 切生产：同一账号 A/B 依次创建两台租约，一台旧模式、一台阻塞模式。两组均只做空闲观测，每组至少 60 分钟。记录 bootstrap 完成时间、每次心跳、维护请求及其排队延迟、kernel/serve 退出时间和 runtime 释放时间。

每次死亡按 `idle reclaim`、`12h cap`、`其他` 分类；若是其他，保留 Colab/API、serve 日志尾和控制面错误分类。阻塞组生存时间与既有 idle KM 基线（中位 6.1 分钟）比较，报告中位数、10 分钟死亡率、删失样本和死因分布。判据是阻塞组中位存活至少 30 分钟，且 kill、probe、workspace sync、凭据同步和 npm ci 维护路径无破坏；同时满足才建议启用。

实验期间默认维护策略是 `queue`。每次维护请求必须记录请求时刻、实际执行时刻和完成时刻，以量化阻塞造成的延迟。若 queue 造成不可接受延迟，主代理另行选择 interrupt 或 bridge 通道，并保留对应语义和对照数据。

## 验证记录

- 定向命令：`pytest -q tests/test_executor_lease.py`
- 结果：87 passed，rc=0；证据文件：`/tmp/colab-blocking-targeted.out`
- 覆盖：默认渲染保持 `BOOTSTRAP_BLOCKING_DEFAULT=False`、环境开关、阻塞超时、30 秒心跳格式、PID 死亡非零退出和日志尾输出。
全量测试采用两种方式验证：直接执行 `pytest -q tests/` 在 feat 和 `origin/main` 都达到 600 秒命令上限，均记录为未完成而不是通过。随后用相同的逐文件 runner 对 55 个测试文件逐一执行，每文件 pytest 超时阈值 45 秒；两侧均只有 `tests/test_snt2_hazard_estimator.py` 超时。feat 与 main 各有 25 个失败 nodeid，集合差异为 0；feat-only 和 main-only 均为空。feat 的 `test_admin_app.py` 初次文件运行超过 45 秒，重跑完成为 1 failed、49 passed，唯一失败与 main 相同，均为环境中未安装 `mcp_server_colab_exec` 的可选依赖状态检查。

证据文件：`reports/colab-blocking-bootstrap-20261205-test-evidence.txt`。完整输出另保存在本次执行环境的 `/tmp/colab-blocking-feat-full.out`、`/tmp/colab-blocking-main-full.out`；定向输出为 `/tmp/colab-blocking-targeted.out`。

## V3 修复记录（骨架，先行提交）

本次续推针对独立复验报告中的 V3 缺陷清单，后续将同步补齐 F1 kernel 占用冲突全表、F2 `_restart_serve` 超时语义、F3 `_bootstrap` 状态迁移时序，以及 F4 定向回归和逐文件双侧对账证据。代码修复和最终验证结果将在本节继续补录。
