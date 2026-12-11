# bootstrap_failed_other 根因修复（分支-only lane，2026-12-11）

## 块 1 — Gate0 / 基线 / 工作区

- 任务：Colab `bootstrap_failed_other` 根因修复；只分支实施与报告，不合 main、不部署、不改控制面、不重启控制器、不动 Kaggle/ModelScope、不动并行池开关（保持默认关）。
- Gate0 步骤 1：`mkdir -p ~/.config/git` rc=0。
- Gate0 步骤 2：`/work/credstage/.git-credentials` → `~/.config/git/credentials`，`chmod 600` rc=0；`git config --global credential.helper store` rc=0。
- Gate0 步骤 3：`timeout 60 git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → `604652bc6b842f108a6c2c42c4f70c5a0bae6550`，**rc=0**（原样记录，未绕过）。
- 同名远端分支检查：`git ls-remote --heads ... refs/heads/fix/bootstrap-failed-other-20261211` rc=0 且无输出 → 远端不存在同名分支，本 lane 新建，未覆盖他人工作。
- 专属克隆：`/work/bootstrap-other-20261211102640`；`git clone --filter=tree:0 --no-checkout` rc=0；`git fetch origin --prune` rc=0；`git sparse-checkout set --cone .github artifacts docker docs harness kaggle notebooks patches reports results tests` rc=0；仓内无 `data/*` 路径，工作区亦无 `data/` 目录被 checkout。每个 git 子命令均带 `timeout`。
- 基线：派发时 fetch 到的 `origin/main` = `604652bc6b842f108a6c2c42c4f70c5a0bae6550`（同时等于远端 HEAD）。`merge-base --is-ancestor 32bf479 origin/main` rc=0；`merge-base --is-ancestor 8d814ed origin/main` rc=0。
- 分支：`fix/bootstrap-failed-other-20261211`，从上述基线新建；`git switch -c ... origin/main` rc=0。
- 报告纪律：每块 ≤40 行；逐块 commit+push，并在每块 push 后核远端分支头。CI 红不作为停工条件，以本地双侧测试证据为准（分支-only 工作不依赖 CI）。
