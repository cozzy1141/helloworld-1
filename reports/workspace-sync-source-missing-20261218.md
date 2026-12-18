# workspace_sync 源缺失 no_data 语义与现网形态夹具（WORKSPACE-SYNC-SOURCE-MISSING-20261218）

分支：`fix/workspace-sync-source-missing-20261218`（base `beta` = `19861ea`；实现提交 `bbc8b1a`，报告/收口提交随后追加到同一分支；只推个人分支，未合入 beta/main，未部署、未重启容器、未改控制面、未读/打印凭据值）。

范围：在已合入的 `workspace_sync` 缺源分类/skip 之上修残留——源仓缺失（`repo_absent`）与空仓（`repo_empty`）不再以 `workspace_sync_failed:`/`workspace_sync_skipped ... error=` 的故障语义出现，改为显式 `no_data` 状态；补现网形态夹具（源仓缺失/空仓）并真跑 sync 路径冒烟。

## Gate0 与隔离

- 执行机主机名 `a7b07e09727e`（非 `hcss-ecs-47d5`）；`/work` 存在且可写，`df -h /work /tmp` 均可用 `106G/107G`（>=20G 阈值）。
- 隔离 clone：`/work/colab-lab-ws-sync-source-missing-20670`；会话目录 `/tmp/lane-ws-sync-source-missing-7867/`。未使用共享 checkout `/work/colab-lab`。
- clone 后核实 `git config --get-regexp insteadof` 四条 GitHub/CNB rewrite 已在；`git ls-remote origin refs/heads/beta` = `cf83b6dde5eacf5783f9133bad40534e26b2f42f`；基线 `19861ea` 在当前历史内。
- 远端旧分支 `origin/fix/workspace-sync-newapi-outage-20261215`（`22d3a76`）相对 `5b5d48b` 只多 1 个 docs 提交（`reports/workspace-sync-newapi-outage-20261215.md` +2/-1），无新代码，无需 cherry-pick。

## 残留根因（基线已有 skip 通路，但故障语义仍外泄）

基线 `19861ea` 已包含 2026-12-15 的缺源分类与 `WorkspaceSyncBackoff.note_skipped` 门控，但残留三处把“无数据”当作故障呈现：

1. `_workspace_fetch_failed` 的纯 `repo_absent/repo_empty` 分支仍打 `WARNING workspace_sync_skipped ... error=source_skipped`，日志每 1800s 一条 warning；且调用 `_record_sync_error(..., "source_skipped:" + skip_reason)`，把 `error` 写成 `workspace_sync_failed:source_skipped:newapi=repo_empty`。
2. `_lease_rows()` 把 `error` 原样投影为公开状态 `colab.json` 的 `last_error`，因此控制面空壳/缺失期间公开视图的 `last_error` 永久呈现 `workspace_sync_failed:...`，语义是故障而不是 `no_data`。
3. 部分 staging 分支同样用 `workspace_sync_failed:source_skipped:...`；成功上传只写 `workspace_synced_at`，不清旧 `workspace_sync_failed:` 残留，也不记录 `workspace_sync_state`。

## 本轮实现

| 文件 | 改动 |
| --- | --- |
| `harness/executor_lease.py` | 新增 `WORKSPACE_SYNC_STATE_NO_DATA = "no_data"`、`_record_sync_no_data`、`_record_sync_state`。纯 `repo_absent/repo_empty` 分支保持 `note_skipped` 固定间隔门控且不进 outage/deferred（每 repo 仍只按 1800s 复查），改为：租约写 `error=None`、`workspace_sync_state=no_data`、`workspace_sync_reason=<repo=reason>`；日志降为 `INFO workspace_sync_no_data lease_id=... stage=fetch status=no_data source=missing repos=... reason=... missing=... next_check_s=... suppressed=... action=no_data`，不带 `error=`/`failed`/`skipped`，且不产生 `workspace_source_git` 误导诊断。部分 staging 改 `INFO workspace_sync_partial ... status=partial reason=source_missing:<...>` 并写 `workspace_sync_state=partial`；`git_missing`/`paths_missing`/注入式缺源与上传失败仍走 `workspace_sync_failed`（写 `workspace_sync_state=error`）。成功上传写 `workspace_sync_state=synced`、`workspace_sync_reason=None`，并清除旧 `workspace_sync_failed:` error。`_lease_rows()` 公开 `workspace_sync_state/workspace_sync_reason`；新增 `WorkspaceSyncBackoff.note_no_data` 兼容别名（沿用 `note_skipped` 状态文件/门控）。 |
| `tests/test_executor_lease.py` | 新增现网形态夹具 `_empty_shell_source()`（`newapi` 只剩 `.restore-placeholder` + `.secrets` → `repo_empty`）与 `_absent_source()`（整个 `newapi` 目录不在 → `repo_absent`）；更新/新增 2 个 manager 用例断言：INFO `workspace_sync_no_data` 原文、无 `workspace_sync_failed`/`workspace_sync_skipped`/`workspace_source_git`/`error=`；租约 `error is None`、`workspace_sync_state=no_data`、`workspace_sync_reason` 正确；snapshot 不计 outage/deferred、固定 `t0+1800` 门控；部分 staging 路径与成功恢复语义由实现覆盖（成功恢复状态写入另在冒烟中真跑验证）。 |
| `reports/workspace-sync-source-missing-20261218.md` | 本报告。 |

## 测试证据

```text
$ python3 -m pytest -q tests/test_executor_lease.py -k "WorkspaceSource or source_missing or empty_shell or absent_source or git_missing_source or note_skipped or WorkspaceSyncBackoff"
24 passed, 178 deselected in 1.37s

$ python3 -m pytest -q tests/test_executor_lease.py
202 passed, 23 subtests passed in 18.08s

$ python3 -m pytest -q tests/test_executor_lease.py tests/test_scheduler.py tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py tests/test_workspace_provision_4repo_20261217.py tests/test_workspace_provision_per_repo_env_20261218.py tests/test_workspace_provision_stage_repo_env_20261218.py tests/test_admin_lease_routes.py tests/test_bootstrap_credstage.py tests/test_colab_cred_helper_install_20261215.py
303 passed, 23 subtests passed in 36.81s
```

`python3 -m py_compile harness/executor_lease.py tests/test_executor_lease.py` 通过。
说明：首次把两套 pytest 并发在同一 checkout 跑时，`LeaseManagerTest::test_create_is_async_by_default` 出现过一次 `/tmp` 临时目录清理竞态；该用例单独重跑通过、随后整套 `tests/test_executor_lease.py` 与上述合并套件串行重跑均全绿（未归因本次改动）。

## 冒烟（改动模块真实调用，原文脱敏）

覆盖改动模块：`executor_lease.LeaseManager.sync_workspace`（真实 `StateStore` + 默认 `workspace_fetch_file`/tar 分类 + 真实 `_workspace_fetch_failed`/`_record_sync_no_data`/`colab.json` 发布）。

说明：本仓库没有独立的 `workspace_sync` CLI（`python3 -m harness` 工具表无 sync；`bridge sync` 是文件同步，不是该路径），因此在会话隔离目录用 CLI 脚本真实调用 `LeaseManager.sync_workspace`（非只跑单测/假日志），三形态各一轮：absent（`repo_absent`）、empty（`repo_empty`）、recovered（带旧 `no_data`/`workspace_sync_failed:source_skipped` 残留，源恢复后真实 tar 上传成功并收敛）。完整原文见 `/tmp/lane-ws-sync-source-missing-7867/smoke/smoke.txt`。

确切命令：

```bash
cd /work/colab-lab-ws-sync-source-missing-20670
SMOKE_REPO="$PWD" python3 /tmp/lane-ws-sync-source-missing-7867/smoke/sync_cli_smoke.py \
  --shape absent --workdir /tmp/lane-ws-sync-source-missing-7867/smoke/absent
SMOKE_REPO="$PWD" python3 /tmp/lane-ws-sync-source-missing-7867/smoke/sync_cli_smoke.py \
  --shape empty --workdir /tmp/lane-ws-sync-source-missing-7867/smoke/empty
SMOKE_REPO="$PWD" python3 /tmp/lane-ws-sync-source-missing-7867/smoke/sync_cli_smoke.py \
  --shape recovered --workdir /tmp/lane-ws-sync-source-missing-7867/smoke/recovered
```

结果原文（无凭据值；脚本仅用 dummy token 且未打印）：

```text
=== ROUND shape=absent ===
INFO state=active
INFO health_ok=True
INFO workspace_sync_no_data lease_id=lease-smoke-001 stage=fetch status=no_data source=missing repos=newapi reason=newapi=repo_absent missing=newapi/src,newapi/tests,newapi/reports,newapi/package.json,newapi/package-lock.json,newapi/DESIGN.md,newapi/scripts,newapi/schema.sql,newapi/wrangler.toml,newapi/.gitignore,newapi/README.md,newapi/.git next_check_s=1800 suppressed=0 action=no_data
SMOKE_RESULT {"colab_json_row": {"last_error": "", "workspace_sync_reason": "newapi=repo_absent", "workspace_sync_state": "no_data"}, "execute_calls": 0, "leases": {"error": null, "workspace_sync_reason": "newapi=repo_absent", "workspace_sync_state": "no_data", "workspace_synced_at": null}, "shape": "absent", "sync_workspace_rc": false}
CLI_RC=0
=== ROUND shape=empty ===
INFO state=active
INFO health_ok=True
INFO workspace_sync_no_data lease_id=lease-smoke-001 stage=fetch status=no_data source=missing repos=newapi reason=newapi=repo_empty missing=newapi/src,newapi/tests,newapi/reports,newapi/package.json,newapi/package-lock.json,newapi/DESIGN.md,newapi/scripts,newapi/schema.sql,newapi/wrangler.toml,newapi/.gitignore,newapi/README.md,newapi/.git next_check_s=1800 suppressed=0 action=no_data
SMOKE_RESULT {"colab_json_row": {"last_error": "", "workspace_sync_reason": "newapi=repo_empty", "workspace_sync_state": "no_data"}, "execute_calls": 0, "leases": {"error": null, "workspace_sync_reason": "newapi=repo_empty", "workspace_sync_state": "no_data", "workspace_synced_at": null}, "shape": "empty", "sync_workspace_rc": false}
CLI_RC=0
=== ROUND shape=recovered ===
INFO workspace_synced lease_id=lease-smoke-001 bytes=10318 chunks=1
INFO state=active
INFO health_ok=True
INFO gitcred_synced lease_id=lease-smoke-001 bytes=46
INFO npm_ci_started lease_id=lease-smoke-001 log=/tmp/npm-ci.log
SMOKE_RESULT {"colab_json_row": {"last_error": "", "workspace_sync_reason": "", "workspace_sync_state": "synced"}, "execute_calls": 6, "leases": {"error": null, "workspace_sync_reason": null, "workspace_sync_state": "synced", "workspace_synced_at": 1700000000.0}, "shape": "recovered", "sync_workspace_rc": true}
CLI_RC=0
```

## 新问题

- 无新增阻塞/契约问题。既有外部状态：控制面 `/home/collin/newapi` 仍为空壳（本刀按约束不手改控制面，只保证代码侧把该类缺源呈现为 `no_data` 而非 error）。
- 既有测试并发偶发 `/tmp` 清理竞态记录于测试证据，不影响串行验收结果。

## 未部署声明

未部署、未重启任何容器/服务、未合入 beta/main、未改控制面；仅推送个人分支 `fix/workspace-sync-source-missing-20261218`。

WORKSPACE-SYNC-SOURCE-MISSING-DONE
