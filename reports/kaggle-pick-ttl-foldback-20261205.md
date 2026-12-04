# Kaggle 控制器接班选号缺陷与 TTL 折回 — 修复报告（分支-only）

- 分支：`fix/kaggle-pick-ttl-foldback-20261205`（rebase 于 main e298551，原基点 fb149d8）
- 远端：https://github.com/stickland1101/colab-lab.git（凭据自 ~/.config/git/credentials，ls-remote 自证 rc=0）
- 范围：`harness/kaggle_lease.py` `_pick_account` any→all；TTL 默认折回 7200/7200/7200；回归单测；双侧全量对账。
- 明确排除：SNT-3 哨兵接线（`_sentinel_lease_id` 等哨兵代码不在本分支引入；main 新增的 `harness/sentinel.py` 属 SNT-3 合入，本分支仅 rebase 合入其存在、不修改）。

## 已跑数字（本回合实跑，可复核）

- 定向（`tests/test_kaggle_lease.py tests/test_claim.py`）：**81 passed**（rebase 后重跑，13.96s）。
- 双侧全量（同环境、同回合实跑）：
  - 分支 cb3e058：**25 failed / 1197 passed**（177.26s）
  - 基线 main e298551：**25 failed / 1193 passed**（204.95s）
  - 失败集逐行 diff：**对称差 = 0**（25 条 FAILED 完全一致；分支多出的 4 个 passed 为本修复新增单测）
