# workspace_sync 缺源抑制状态落盘（WSYNC-SUPPRESS-PERSIST-20261215）

分支：`fix/workspace-sync-suppression-persist-20261215`（base `beta` = `6149093`，未合入 beta/main，未部署）。
范围：只把 `workspace_sync_failed` 缺源退避/抑制状态落盘到既有 state 目录并支持重启恢复；
不改同步语义、不恢复 newapi checkout、不碰凭据。

## Gate0

- 主机：`83cbdd4c7013`（非 `hcss-ecs-47d5`），`/work` 存在。
- staged 凭据 `git ls-remote` 读取 colab-lab：`beta=main=6149093f7b9ab1b3e71b3ca816da01947d2520a9`。
- 隔离目录 `/work/colab-wsync-0906` 已建；临时文件仅写 `/tmp/lane-wsync-0906/`。
- `df` 余量约 102G（>=20G）。

## 改动文件

| 文件 | 改动 |
| --- | --- |
| `harness/executor_lease.py` | `WorkspaceSyncBackoff` 支持 `persist_path`：`LeaseManager` 传 `<state.json 同目录>/workspace-sync-backoff.json`；每次 `note_missing`/`note_deferred`/`note_ok` 后原子落盘（临时文件 + fsync + `os.replace`，0600）；启动时校验并恢复缺源 repos（attempts/first_at/last_at/next_at）与 log（window_at/first_at/suppressed/deferred）；文件缺失回退内存默认，损坏文件隔离为 `*.corrupt-*` 后回退默认，读写失败只告警不阻塞同步。 |
| `tests/test_executor_lease.py` | 新增单测覆盖：落盘字段、重启后 next_check/outage/suppressed/deferred 恢复、缺失/损坏文件回退与后续恢复、写盘失败不阻断状态机、LeaseManager 落盘到 store state 目录。 |
| `reports/workspace-sync-suppress-persist-20261215.md` | 本报告。 |

## 测试证据（离线，本机）

基线（改动前）：

- `python -m pytest -q tests/test_executor_lease.py -k 'WorkspaceSync or workspace_sync'`：`12 passed, 155 deselected`。
- `python -m pytest -q tests/test_executor_lease.py`：`167 passed, 23 subtests passed`（基线全绿，无既存失败）。

改动后：

- `python -m pytest -q tests/test_executor_lease.py -k 'WorkspaceSync or workspace_sync'`：`16 passed, 155 deselected`。
- `python -m pytest -q tests/test_executor_lease.py`：`171 passed, 23 subtests passed`。
- `python -m pytest -q tests/test_executor_lease.py tests/test_scheduler.py tests/test_colab_cred_helper_install_20261215.py`：`202 passed, 23 subtests passed`。

原始日志位于 `/tmp/lane-wsync-0906/baseline-targeted.log`、`baseline-full-executor-lease.log`、`targeted-after.log`、`full-after-executor-lease.log`、`full-after-relevant.log`。

WSYNC-SUPPRESS-PERSIST-DONE
