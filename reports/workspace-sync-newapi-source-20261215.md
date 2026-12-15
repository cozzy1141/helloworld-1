# workspace_sync newapi source_missing 分类与按 repo 跳过 staging（WSYNC-NEWAPI-SOURCE-20261215）

分支：`fix/workspace-sync-newapi-source-20261215`（base `beta` = `7837290`，只推 fix 分支，未合入 beta/main，未部署、未重启容器、未改控制面、未读/未打印凭据值）。
范围：`workspace_fetch` 的缺源判定分类、按 repo 隔离缺源（健康 repo 照常同步）、
缺源原因/缺失路径进入日志与租约记录；不改退避/抑制状态机语义（`7837290` 保留）。

## Gate0

- 主机名：`55a79afdfda1`（不是 `hcss-ecs-47d5`）。
- `/work` 存在且可写；`df -h /work` 可用 99G（>=20G）。
- staged 凭据 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' ls-remote origin beta`：
  `7837290f980095141fd59f12d5363f91471fe8ab refs/heads/beta`（成功）。
- 隔离目录 `/work/colab-wsync-newapi-1006`；临时文件仅 `/tmp/lane-wsync-newapi-1006/`。

## 根因证据：是控制面源仓缺内容，不是租约 staging 漏仓

1. `harness/executor_lease.py` 的同步源是 admin 容器只读挂载的控制面目录
   `WORKSPACE_SRC_ROOT = /home/collin`，`WORKSPACE_PATHS` 列出 12 个路径
   （`newapi/src`、`newapi/tests`、`newapi/reports`、`newapi/package.json`、
   `newapi/package-lock.json`、`newapi/DESIGN.md`、`newapi/scripts`、
   `newapi/schema.sql`、`newapi/wrangler.toml`、`newapi/.gitignore`、
   `newapi/README.md`、`newapi/.git`）。
   fetch 阶段（`default_workspace_fetch*`）只做 `Path.exists()` 判定，缺口即抛
   `WorkspaceSourceMissing`；`repos` 由路径首段得出，所以所有 12 个 newapi 路径
   缺失在日志里都被压成同一句 `repos=newapi`。
2. 日志 `stage=fetch error=source_missing` 明确是 **上传前** 阶段：`sync_workspace()`
   在 fetch 抛错时直接 return False，**一个字节都没上传**，远端 `/tmp/newapi-sync.*`
   与 `/work/newapi` 都没被触碰。因此不可能是“租约 staging（解压/落盘）漏仓”；
   租约侧只是从来没有收到过 tar。
3. 控制面现状（只读列举，未做任何修改）：`/home/collin/newapi` 下只有
   `.restore-placeholder`（内容 `placeholder to restore executor cwd`）和 `.secrets/`，
   没有任何 `WORKSPACE_PATHS` 条目——包括 `.git` 整个 checkout 都不存在。
   按新分类器判定即 `repo_empty`（目录在、清单路径一个都不在），
   不是“有 checkout 但缺 origin”（`.git` 都不在，fetch 根本没走到任何 git 检查）。
4. `newapi/.restore-placeholder` 不是本仓任何代码写的（`grep` 无命中），
   属于控制面侧恢复流程留下的占位；控制面工作区未恢复是外部配置状态，
   本刀**不手改控制面**，只保证代码把这类缺源明确分类、不误诊为瞬时故障或 staging 漏仓。

## 代码改动

| 文件 | 改动 |
| --- | --- |
| `harness/executor_lease.py` | 新增 `classify_workspace_source(root, paths=None)`（只读）：按 repo 分组返回 `paths/missing/reason/syncable/git`。原因分类 `ok` / `repo_absent`（repo 目录不在挂载）/ `repo_empty`（目录在但清单路径全缺，即本次事故）/ `git_missing`（路径在但 `.git` 缺）/ `paths_missing`（个别非 .git 路径缺）。另附 git 诊断 `git.origin = present/missing/unverified`（只探测 `remote.origin.url` 是否存在，**不记录 URL 原文**，不阻止同步；无 git 二进制或 `.git` 不可用时为 `unverified`）。`WorkspaceSourceMissing` 携带 `detail`，新增 `reasons`（`newapi=repo_empty`）与 `missing_paths`；新增 `workspace_source_plan_text` / `workspace_source_missing_paths_text` / `workspace_source_missing_reason`。两个默认 fetch 改用分类结果打包：**个别 repo 缺源只跳过该 repo**（记 `workspace_sync_source_skip ... action=partial`，健康 repo 照常进 tarball），全部缺源才抛错。`_acquire_workspace_tar` 返回被跳过的 repo；`sync_workspace` 部分同步成功时写 `workspace_sync_partial` 并在租约记录留 `workspace_sync_failed:source_skipped:<repo=reason>` 痕迹。缺源日志行追加 `reason=` 与 `missing=`，租约 `last_error` 追加分类后缀（`workspace_sync_failed:source_missing:newapi:newapi=repo_empty`）；注入式 fetch 无分类时保持旧格式 `...:source_missing:newapi`。 |
| `tests/test_executor_lease.py` | 新增 `WorkspaceSourceClassifyTest`（6 例：空壳 `repo_empty` + 异常 detail、四种原因分类、origin 诊断不阻断、双 repo 部分打包只含健康 repo、流式/bytes 部分包逐字节一致、全缺源报全部 repo）与 `test_source_missing_logs_classification_and_records_reason`（真缺源经 `_workspace_fetch_failed` 进日志与 `last_error`）。 |
| `reports/workspace-sync-newapi-source-20261215.md` | 本报告。 |

## 测试证据（离线，本机 Python 3.13.18）

- 定向：`python3 -m pytest -q tests/test_executor_lease.py -k "WorkspaceSource or source_missing or fetch"`
  → `15 passed, 163 deselected`。
- 目标模块：`python3 -m pytest -q tests/test_executor_lease.py`
  → `178 passed, 23 subtests passed`。
- 相关套件：`python3 -m pytest -q tests/test_executor_lease.py tests/test_scheduler.py tests/test_colab_cred_helper_install_20261215.py tests/test_admin_lease_routes.py tests/test_bootstrap_credstage.py tests/test_codex_bootstrap_install_20261209.py tests/test_executor_evidence_persist_20261214.py tests/test_executor_runtime_config_20261214.py tests/test_executor_yaml_packaging_20261212.py tests/test_gitcred_capability.py tests/test_lease_bridge_refresh_20261215.py tests/test_lease_no_reclaim_record_times_20261215.py tests/test_rotation_controller.py`
  → `551 passed, 23 subtests passed`。
- 语法：`python3 -m py_compile harness/executor_lease.py tests/test_executor_lease.py` 通过。

WSYNC-NEWAPI-SOURCE-DONE
