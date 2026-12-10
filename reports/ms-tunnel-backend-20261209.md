# MS tunnel 后端配置修复 — 恢复 lane 报告（2026-12-10）

- lane: `fix/ms-tunnel-backend-recovery-20261210`（branch-only；不合 main、不部署、不改 spec）
- executor: hostname `72cb0069a267`, pwd `/work/bridge`；工作树 `/work/colab-lab-merge-sched-tier`
- 远端: https://github.com/stickland1101/colab-lab.git（仅由 Gate0 ls-remote 自证，未读租约文件）

## Gate0 凭据与远端
- 凭据源按序：`/work/credstage/.git-credentials` = MISSING；`/work/gitcred-stage/.git-credentials` = FOUND
- `cp ... ~/.config/git/credentials && chmod 600` → `-rw------- 1 root root 127 ... /tmp/.config/git/credentials`
- `git ls-remote https://github.com/stickland1101/colab-lab.git` → rc=0；HEAD/main = `8aefba9d5312d3db30e326616c0ec9affa9303e8`
- 原 `fix/ms-tunnel-backend-20261209` 在 ls-remote 无输出（远端已消失）；报告未落 main。

## T1 fetch / 祖先判定 / 对象清单
- `git fetch origin --prune` rc=0；`origin/main` = `8aefba9d5312d3db30e326616c0ec9affa9303e8`
- `git merge-base --is-ancestor 7e0670a631225c50319261253f438fc2b057763a origin/main` → **rc=1**（不在 main 祖先链）
- 对象可达：`git cat-file -t 7e0670a...` = `commit`；`git show 7e0670a --stat` rc=0
- `git show --stat` 文件清单（原文）：
  - `harness/admin_app.py | 4 +-`
  - `harness/relay-backends/modelscope-cn-stickland.json | 28 ++++++++`
  - `harness/relay-backends/modelscope.json | 28 ++++++++`
  - `tests/test_modelscope_tunnel_backend_20261209.py | 84 ++++++++++++++++++----`
  - `4 files changed, 131 insertions(+), 13 deletions(-)`
- `7e0670a` parent = `40daefa937dfc0aa6b81e37384f77ed8c2dd609b`（同样非 main 祖先，rc=1）
- `git merge-base origin/main 7e0670a` = `e71cfa3451f117bb916ddcfbe9b9b27b3b690b70`
- 恢复链：`e71cfa3` → `f8715cb`（空报告骨架）→ `40daefa`（基础配置/专用兜底）→ `7e0670a`（完整 policy + 家族兜底）
- 裁决：走 Task 3（从对象恢复），不做 main 合入。

## T3 对象恢复到新分支
- 从 `origin/main` 起新分支 `fix/ms-tunnel-backend-recovery-20261210`
- 先推骨架：空 `reports/ms-tunnel-backend-20261209.md` @ `b985db4bc735fc85e60bb12741ba8e424a5e4c58`；push rc=0，ls-remote rc=0
- `git cherry-pick 40daefa` rc=0 → `6d658c1...`；`git cherry-pick 7e0670a` rc=0 → `0f80205...`
- 代码 push rc=0；ls-remote 回读 `0f802059bff3afa9e9d70c4c24b95be9df6e6475`
- blob 核账：`harness/executor_lease.py` = `6ac6e493`（base main `b3ee404d`，与前任确认一致）；`tests/test_executor_lease.py` = `8302376d`（双侧同）
- main 缺失证据：`git cat-file -e origin/main:<path>` rc=128，涉及新增测试、`executor-modelscope.json`、两个 relay-backends policy 文件。

### 定向测（branch）
