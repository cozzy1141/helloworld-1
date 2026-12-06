# Kaggle claim dataset 挂载竞态修复（分支-only）

- 分支：`fix/kaggle-claim-dataset-mount-20261207`
- 基线：`main b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011`
- 远端：https://github.com/stickland1101/colab-lab.git
- 状态：骨架（skeleton），实现中

## 1. 故障证据（2026-12-07 05:48-05:58 CST）

- balsercamps 四台 kernel 排队 18601-18669s 后准入（started 05:48:11 x2、05:49:18 x2）。
- 1-2 号 kernel 约 10 分钟后 kernel_error；bootstrap 日志：claim dataset 未就绪，
  attempt 1..40、elapsed 0..585s、timeout_s=600、poll_s=15、
  pattern=/kaggle/input/*/bridge-claim.json，600s 重试耗尽仍未见 claim 文件。
- 控制器侧 `dataset_ready_wait_s=2`：status 轮询 2s 即判就绪，与 kernel 侧
  `/kaggle/input` 未见文件矛盾（dataset status ready ≠ kernel 挂载完成）。
- `nonce_dataset_deleted_at` 与 `started_at` 相同：控制器在 kernel 首次 RUNNING
  时即删 dataset，须核实删除时序与挂载快照的关系。

## 2. 定因（代码证据链）

（待填：文件:行号）

## 3. 改动

（待填）

## 4. 测试证据

（待填：定向测试 + 全量双侧对账）

## 5. 合入后部署与重验步骤（本 lane 不执行）

（待填）