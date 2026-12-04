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

## 1. 缺陷机制：接班选号 any 判据

`harness/kaggle_lease.py` 原 `_pick_account` 用 `any(...)` 判断槽位占用：

```python
if any(self._holding(account, slot) is not None for slot in range(account.max_concurrent)):
    continue  # 跳过该账号
```

语义是"**任一槽被占即跳过整账号**"。对 `max_concurrent=4` 的账号，slot0 退役（lost，`successor_needed=True`）后，slot1–3 仍 live，`any` 仍为真 → `_pick_account` 返回 None → `_start_successors` 走退避分支（`successor_attempts += 1`，下一次退避翻倍）。实证时间线（2026-12-05）：00:48 slot0 退役，直到 00:52:59 才接班成功——连续多次退避后才撞上窗口，接班反应被放大到分钟级。

正确语义应为"**全槽占用才跳过**"：任一槽空闲即可接班/补位。修复为 `all(...)`。

## 2. 宿主热修溯源

- 00:52:40 宿主侧对运行中的控制器热修 `any -> all`（不改仓库代码，仅改宿主进程内/热补丁文件）。
- 热修后重启控制器，接班反应恢复到 **16s**（同 tick 内 `_pick_account` 即选中该账号，slot 空闲当即 push 接班），与缺陷期 00:48→00:52:59（约 5 分钟）形成对照。
- 风险：仓库 main 在 fb149d8 仍为 `any`，宿主 TTL 7200（queue/register/claim）亦未折回仓库（仓库默认 3600/5400/5400）。任何"以仓库代码重启 / 重新发镜像"都会把缺陷和旧 TTL 落回去——这正是本分支要修掉的。

