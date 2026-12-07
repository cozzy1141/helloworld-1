# KA-monitor 合入刀 — 报告骨架（seg0 Gate0）— 2026-12-07

- 任务：`fix/colab-keepalive-monitor-20261206` 合入 `main`（本仓唯一 main 写者；合入后不部署，GHCR 车由监督接力）。
- 远端（显式，未从租约文件推断）：https://github.com/stickland1101/colab-lab.git
- 候选分支：`fix/colab-keepalive-monitor-20261206`（开工回读 `dca82ed2971d3dfdac90ede80d812ef0fc1b2d94`；本骨架提交推送后以远端回读为准）
- 主头基准：`main @ aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`（开工回读；若推进先 rebase 候选再合入）
- 复验结论（verify/colab-keepalive-monitor-20261206 @ 85c2e15，报告在案）：代码复验 PASS（定向 5/5、整文件 93、双侧逐文件对称差 ∅），生产启用未通过（开关保持默认关）；修复未合入 main。

## Seg0 Gate0

- `mkdir -p ~/.config/git`；从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（chmod 600，凭据值永不输出）。
- `git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0 自证（输出见后续段回填）。
- 骨架提交先推候选分支（本提交），再动代码。

（后续段：Seg1 回读双头/diff 面 → Seg2 双侧全量对称差 → Seg3 合入+推送+开关核验 → Seg4 终稿回读。文末 marker 待终稿落定。）
