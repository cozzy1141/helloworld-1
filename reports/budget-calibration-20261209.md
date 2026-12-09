# Colab 账号预算校准报告 — 2026-12-09（分支-only 实施 lane）

## 块 1 / Gate0、基线、工作边界（已推送）

- Gate0 自证：`git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → **rc=0**（原样记录；未绕过）。
- 凭据：Gate0 时 `/work/credstage/.git-credentials` → `~/.config/git/credentials`（chmod 600），`credential.helper=store`。
  会话迁移后 credstage 消失，重建工作树时仅用 `/work/gitcred-stage/.git-credentials` 恢复本地 clone 能力；Gate0 结论以上述 rc=0 为准。
- 远端：`https://github.com/stickland1101/colab-lab.git`（显式给定，未从租约推断）。
- fetch 后 `origin/main` = **1cb766eaa913af2011f0573a90170613fa4404bf**（= `HEAD` of remote），
  与任务书派发基线一致；`origin/main` 已含 cnb-keys 修复，任务书 f2c372c 之后的 fast-forward 已纳入。
- 同名远端分支检查：`git ls-remote --heads origin fix/budget-calibration-20261209` → 空（无人工作，可新建）；
  本地分支 `fix/budget-calibration-20261209` 从上述基线切出，未覆盖任何远端引用。
- 工作树：`/work/budget-calib-20261209-093606`（slug+时间戳）；`git clone --filter=tree:0 --no-checkout` +
  sparse-checkout 非 cone 模式（`/*`、`!data/`、`!data/**`）；`git ls-files data` = 0，从未 checkout `data/*`。
  每个 git 子命令均带独立 `timeout`；会话迁移导致前两次工作树丢失，已重建，上一轮无代码改动丢失。
- 边界：只做分支实施 + 分块报告；不合 main、不部署、不改控制面配置、不重启控制器。
- 并行池：基线含 `8d814ed` 并行池（默认关，keep/rollback 裁决开放）。本校准**不假设并行池开启**；
  若后续裁决回滚 `8d814ed`，合入刀需 rebase 并重验本分支结论（本 lane 不替裁决）。
- CI：GitHub Actions 账号级 0-step instant-fail 中；分支-only 工作不等待 CI，本地测试证据为准，CI 红不阻塞本 lane。
