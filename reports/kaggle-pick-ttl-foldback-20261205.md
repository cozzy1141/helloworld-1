# Kaggle 控制器接班选号缺陷与 TTL 折回 — 修复任务（分支-only）

- 分支：fix/kaggle-pick-ttl-foldback-20261205（基于 main fb149d8）
- 骨架检查点：Gate0 已过（凭据就位、ls-remote rc=0、main=fb149d8），本提交为骨架占位，代码修复随后提交。
- 范围：harness/kaggle_lease.py `_pick_account` any->all；TTL 默认折回 7200/7200/7200；回归单测；报告。
- 明确排除：SNT-3 哨兵接线（_sentinel_lease_id 等哨兵代码不在本分支引入）。
