# Kaggle nonce dataset ready 竞态修复（2026-12-06）

分支：`fix/kaggle-nonce-dataset-ready-20261206`
基线：`origin/main`（派发时 5f5372e，实际切分支头见终稿）
状态：骨架（Gate0 后先推骨架确认远端可见，再写代码）

## 缺陷复述（待终稿补实证时间线）
- slot0 kernel `balsercamps/bridge-kaggle-balsercamps-1-20261206T030019` 11:02:18 kernel_error 退休，bootstrap 报 claim config missing（`/kaggle/input/*/bridge-claim.json` 不存在）；nonce datasets 11:03:58 才 ready，接班 kernel T030209 已于 11:02:33 推送。
- 机制：`harness/kaggle_lease.py` `_start_lease` 在 `datasets_upsert` 后不等待 dataset ready 即推 kernel；`kaggle/bootstrap.py` 对 dataset 通道的 claim 配置只读一次不重试。秒准入 kernel 在 dataset 挂载就绪前启动必挂；排队数小时的 kernel 不受影响。

## 实施（待终稿）
- [ ] `harness/kaggle_lease.py`：datasets_upsert 后轮询 ready（有界 300s、间隔 10s），超时走既有 push_failed 清理；日志 `dataset_ready_wait_s`
- [ ] `kaggle/bootstrap.py`：dataset 通道重试循环（600s、间隔 15s，带进度打印）；env/secrets 单次；截止保留 ClaimConfigurationError

## 测试证据（待终稿）
- [ ] 假 API：processing→ready 后才推 kernel；超时走 push_failed 清理
- [ ] bootstrap：claim 文件先缺失后出现重试成功；截止仍缺失报 ClaimConfigurationError
- [ ] targeted 全绿 + 全量与 main 基线失败集对账（对称差 0）

## 合入后步骤（给监督，本 lane 不执行）
- 串行合入在 foldback conv3729 合入之后 → GHCR → 控制器重启冒烟（单实例+claim 403+lease-state ticking+ready-wait 日志）→ 第 6 步看守秒准入 kernel 不再同因 kernel_error
