# 租约 git 默认走 staged 凭据（fix/lease-git-cred-default-20261209）

分支-only；未合 main、未部署、未改控制面。全程未打印/未提交任何凭据值，只记录路径、大小、权限与 rc。

## 落点与现状（本租约实测）

- `pwd=/tmp`，`hostname=4bc341cebcf7`（短 hex），`/work` 为真实租约工作区；当前会话与 bootstrap 进程均为 root，但 HOME 不同：
  - bootstrap/bridge 进程（PID 4233）：`HOME=/root`，git 全局配置 `/root/.gitconfig`；
  - lane/pi 会话：`HOME=/tmp`，git 全局配置 `/tmp/.gitconfig`。
- 控制面 `rotation.json` 未挂载到本租约；无法在本机复核 active lease id，按“以实测为准”执行。
- `/work/gitcred-stage/.git-credentials` 存在：127 bytes、mode 0600。
- 初态：`/root/.gitconfig` = `store --file /work/gitcred-stage/.git-credentials`（空格形式）；`/tmp/.gitconfig` = `store`。
- 本租约的裸 `git ls-remote ...` 初测 **rc=0**，但这是因为已有全局 `credential.helper=store`；`/tmp/.git-credentials` 并不存在。去掉全部配置（`GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c credential.helper=`）后 colab-lab / one-agent / newapi 均 rc=128，与既往 401/128 结论一致。故仍按题面要求完成默认配置兜底。

## 实现

1. `harness/colab_templates.py` 的 `_GIT_CRED_STAGE_TEMPLATE`（colab bootstrap 与 `provider_bootstrap.render_kernel_blocking` 共用同一片段）：
   - 新增 `ensure_git_default_credential()`：当 `/work/gitcred-stage/.git-credentials` 存在时，用 `git config --file <home>/.gitconfig credential.helper 'store --file=/work/gitcred-stage/.git-credentials'` 写入 bootstrap HOME 与 lane HOME（去重）；
   - 文件不存在时返回 `skipped=True`、不写任何配置、不抛错、不创建空凭据文件；
   - `ensure_git_credentials()` 在既有 staging 落位后调用它（缺 staged 原文件时只跳过新行为，既有 staging 语义不变）。
2. `harness/executor_lease.py`（claim/接管 staging 路径）：
   - `LEASE_STAGING_AUDIT_CODE` 内嵌同义 `_git_cred_default_config()`，每次接管审计都兜底写默认 helper，结果作为 `default_helper` 元数据返回；缺文件静默跳过；
   - `_sync_git_credentials()` 同步后调用同一片段，helper 由空格形式 `store --file <path>` 改为 `store --file=<path>`；只在凭据已落盘后配置。

两条路径（bootstrap 与 claim-staging）都覆盖 root=/root 与 lane=/tmp 两个 HOME。返回值/日志只含 helper 字符串、路径、rc，无凭据值。

## 本租约端到端验证

方法：**执行打了补丁的 staging 片段本身**（`ensure_git_default_credential()`，`harness/colab_templates.py`），不是手写等价 gitconfig 命令。结果：`configs=["/tmp/.gitconfig", "/root/.gitconfig"]`, `skipped=false`；回读两处 helper 均为 `store --file=/work/gitcred-stage/.git-credentials`。

不加 `-c credential.helper` 的 `git ls-remote ... HEAD`：

| 仓库 | 结果 |
| --- | --- |
| colab-lab | rc=0 |
| one-agent | rc=0 |
| newapi | rc=0 |

负向：把 staged 凭据临时改名移走后，三条 ls-remote 均 rc=128（git 不崩溃、无配置错误；回落匿名失败）；恢复后（127 bytes / 0600）三条再次 rc=0，两处 helper 配置保持未变。

## 测试

- `python3 -m pytest tests/test_bootstrap_credstage.py tests/test_executor_lease.py -q` → **136 passed, 23 subtests passed，rc=0**。
- 全量 `python3 -m pytest tests -q` → `25 failed, 1514 passed, 8 skipped, 66 subtests passed`；25 项均为本租约缺可选模块 `mcp_server_colab_exec` / 环境相关旧红项。
- 与 `origin/main`（1cb766e）隔离 worktree 重跑同一失败集：25 项同样失败，**失败集对称差 = 0**，无新增失败；触及范围测试全绿。

GIT-CRED-DEFAULT-OK
