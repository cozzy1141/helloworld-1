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

待补充单账号 A/B、观测和判定细节。

## 验证记录

待补充定向测试、全量测试及与 main 基线的失败集对账。
