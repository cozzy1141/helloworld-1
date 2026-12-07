# KA-maint 合入报告 — reports/ka-maint-merge-20261207.md

- Lane: KA-maint 合入刀（本仓唯一 main 写者）；合入后不部署，GHCR 车由监督接力。
- 显式远端（未从租约文件推断）: `https://github.com/stickland1101/colab-lab.git`
- 前提 main（合入前）: `647e54a09af7df7083854e130689b650dfa9d42d`（KA-monitor 已合入部署）— 回滚点。
- 候选: `fix/colab-bootstrap-maint-20261206-r2` @ `dc82e9f91380641780df1c2dd8ca78fc157cd246`。
- 合入准备报告: `reports/ka-maint-mergeprep-20261207.md`（候选分支上，Seg0–3）。
- 合入结果（新 main）: `8da4ea188a516699b6c58a0c0dfe71616fc98b96`（merge commit，双亲 647e54a + dc82e9f，含候选全部 34 个提交）。

## Seg0 — Gate0 自证（凭据值永不输出）

- 标准路径: `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/.git-credentials` 及 `~/.git-credentials`；`chmod 600` 两处；`git config --global credential.helper store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/fix/colab-bootstrap-maint-20261206-r2 refs/heads/merge/ka-maint-20261207` → **rc=0**，回读原文：
  - `refs/heads/main` = `647e54a09af7df7083854e130689b650dfa9d42d`（前提未漂移）
  - `refs/heads/fix/colab-bootstrap-maint-20261206-r2` = `dc82e9f91380641780df1c2dd8ca78fc157cd246`
- 租约轮换期间 /work 工作区被清，本报告数字以「远端分支 + verify 分支状态文件」为准重建核验，未重做已完成步骤。
