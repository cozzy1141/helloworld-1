# MS-BOOTSTRAP-WORKDIR merge lane report
- Lane: merge/ms-bootstrap-workdir-20261209
- Premise main (Gate0 ls-remote): 73e37c854c865875996e4ec11abb9c0fd750c037
- Candidate: fix/ms-bootstrap-workdir-20261209 @752fd7e2d52b52de45f67d30dd259200e2b27b3a
- Step6 verify: verify/ms-bootstrap-workdir-step6-20261209 @c8c402af83a2a2e4ff1a611171d19571b3d60bc7
- Status: skeleton checkpoint (Gate0)

## M1 合入
- Gate0 (初回合): ls-remote rc=0, premise main=73e37c854c865875996e4ec11abb9c0fd750c037.
- Gate0 (续跑复核): main 仍为 73e37c8（推送前锚）, merge 分支=3fc4470; 报告续跑时
  ls-remote main=3fc447041440708074be9ed575492ba671aa8a8c (仅本合入, 无 4319 推进).
- 证据来源注记: 双边原始日志位于前回合 /tmp, 环境重置后已不可得; 下文 M2 数字与
  symdiff 原文逐字引用本 lane 转录中的工具输出, 不另行编造.
- Skeleton checkpoint: 7da8283f997949a34692265f649d555cf3da657a (on premise 73e37c8).
- Merge commit: 3fc447041440708074be9ed575492ba671aa8a8c
  parents: 7da8283f997949a34692265f649d555cf3da657a + 752fd7e2d52b52de45f67d30dd259200e2b27b3a
- 方式: git merge --no-ff candidate (ort), rc=0, 无冲突 (逐处冲突记录: 无).
- merge-tree (premise 73e37c8 vs candidate 752fd7e): rc=0, tree fd8b3204f078585ac3c51371741323c71240f2f6.
- Merged tree (merge 分支 HEAD 3fc4470, 含 skeleton 报告): 7e2da2f6124b3acbf5f3315b7fddd7be764c260d.
- 合入文件 (merge 提交本身): harness/modelscope_lease.py, reports/ms-bootstrap-workdir-20261209.md,
  tests/test_modelscope_lease.py (599 insertions, 29 deletions).
- 候选引用: fix/ms-bootstrap-workdir-20261209 @752fd7e2d52b52de45f67d30dd259200e2b27b3a.
- Step6 复验引用: verify/ms-bootstrap-workdir-step6-20261209 @c8c402af83a2a2e4ff1a611171d19571b3d60bc7 (PASS, 前 lane).
