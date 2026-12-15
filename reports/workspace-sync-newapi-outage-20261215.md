# workspace_sync newapi outage 残留修复（WORKSPACE-SYNC-NEWAPI-SOURCE-2100）

分支：`fix/workspace-sync-newapi-outage-20261215`（base `main`=`a336453`，只推 fix 分支到 origin，未合 beta/main，未部署，未改控制面，未读凭据值）。

## Gate0

- 执行机 hostname `83475bf6442b`（非 `hcss-ecs-47d5`），`/work` 存在，`df -h /work` 可用 107G。
- 隔离 clone：`/work/colab-lab-ws2100-01a279d4`（唯一后缀）；会话临时目录 `/tmp/lane-ws-sync-newapi-2100-01a279d4/`。
- 凭据走既有 broker 远端（`code.stickland.top` capability 入口），未读/未打印真实密钥值；未匿名 clone。

## 旧分支核查（避免重复劳动）

- `git ls-remote`：旧分支 `fix/workspace-sync-newapi-source-20261215` 存在，tip `98ae60a`。
- 该 tip 已合入 beta（`0a52cc9 Merge branch 'fix/workspace-sync-newapi-source-20261215' into beta`），且在当前 `main=a336453` 祖先链内。
- 旧修内容：`classify_workspace_source` 五分类（ok/repo_absent/repo_empty/git_missing/paths_missing）、按 repo 部分跳过（健康仓照常打包）、缺源日志/租约记录带 `reason=`/`missing=`。21:00 日志已带 `reason=newapi=repo_empty`，证旧修已部署生效。
- 本刀在旧修之上做独立新分支，修其残留，不重复已合入部分。

## 根因（只读核查）

1. 控制面源真缺，不是路径配置错或租约 staging 漏仓：只读列举 `/home/collin/newapi` 仅 `.restore-placeholder` 与 `.secrets/`（仅目录名，未读内容），`WORKSPACE_PATHS` 12 条一个都不在（含 `.git`）。`stage=fetch` 在上传前，租约侧未收到任何字节。
2. 残留 outage 计数：`WORKSPACE_PATHS` 12 条全属 newapi 单仓。旧修“部分跳过”只在有健康 repo 时生效；单仓全缺时 `_plan_workspace_fetch` 抛 `WorkspaceSourceMissing`，`_workspace_fetch_failed` 无条件 `note_missing`，于是空壳配置状态被当故障按 60s→1800s 退避无限记账：`attempt=23 outage_s=32931 deferred=76`（复查间隔已封顶 1800s，但 outage/deferred 持续涨，`workspace_sync_failed` 每窗口一条永不归零）。
3. `origin=unverified` 误报：`classify_workspace_source` 在 `.git` 不存在时默认 `git.origin=unverified`，且 `_log_source_git_state` 对不可同步 repo 打 `workspace_source_git … origin=unverified action=skip`。空壳源没有仓可探测，与“.git 在但探测失败”的 unverified 不是一回事，误导排障方向。

## 改动

| 文件 | 改动 |
| --- | --- |
| `harness/executor_lease.py` | ①新增 `SOURCE_GIT_ORIGIN_ABSENT="absent"`：`.git` 不存在报 `absent/detail=no_git_dir`，`unverified` 只保留给 “.git 在但探测失败”；纯 `repo_absent`/`repo_empty` 不再另打 `workspace_source_git` 行（repo 级 skip 已说明）。②新增 `workspace_source_missing_skip_reason()`：全部不可同步 repo 均为 `repo_absent`/`repo_empty` 才构成明确 skip（`git_missing`/`paths_missing`/无分类注入错误不构成，保持原 outage 路径）。③`WorkspaceSyncBackoff.note_skipped()`：独立 skip 态，固定间隔（退避上限 `max_s`，默认 1800s）门控复查、同集合日志窗口只报首条，不建 outage 窗口、不累加 attempts/outage_s，skip 态下 `note_deferred()` 直接返回不计 deferred；与 outage 态互斥（转 outage 清 skip，反之亦然），`note_ok` 清空；状态落盘新增可选 `skipped` 键（version 不变，旧状态文件无此键按空恢复，新状态文件旧代码忽略未知键）。④`_workspace_fetch_failed` 分流：纯 absent/empty 走 `workspace_sync_skipped … error=source_skipped … action=skip` + 租约记录 `workspace_sync_failed:source_skipped:newapi=repo_empty`，不再出现 `workspace_sync_failed … error=source_missing`；其余分类保持原日志与退避语义不变。 |
| `tests/test_executor_lease.py` | 分类测试补 absent/unverified 对照（空壳=absent、假 .git=unverified）；新增 `test_note_skipped_gates_without_outage_or_deferred`（门控/不计 deferred/落盘恢复/与 outage 互斥）；`WorkspaceSyncBackoffManagerTest` 中空壳用例改为 `test_empty_shell_source_skips_without_outage_and_records_reason`（断言 skip 日志、无 failed 行、无误导 git 行、租约记录、snapshot 无 outage）；新增 `test_git_missing_source_still_logs_failed_with_classification` 守住残缺 checkout 仍走 outage+分类日志。 |
| `reports/workspace-sync-newapi-outage-20261215.md` | 本报告。 |

## 源不可用时的最终语义

- 源恢复：下一次到期复查 fetch 成功，`note_ok` 清 skip 态，正常同步（若中途正常同步触发 `_workspace_fetch_recovered` 也清态）。
- 源持续空壳：每 1800s 复查一次（与旧封顶节奏一致，不加密轮询），日志窗口（3600s）内只首条 `workspace_sync_skipped`，其余 suppressed 计数；不产生 `workspace_sync_failed`，不涨 outage/deferred。keeper 回测口径：`workspace_sync_failed … newapi` 归零或见明确 `workspace_sync_skipped`。

## 测试结果（离线）

- 定向：`pytest -q tests/test_executor_lease.py -k "WorkspaceSource or source_missing or empty_shell or git_missing_source or note_skipped or WorkspaceSyncBackoff"` → `23 passed, 167 deselected`。
- 目标模块：`pytest -q tests/test_executor_lease.py` → `190 passed, 23 subtests passed`。
- `py_compile harness/executor_lease.py tests/test_executor_lease.py` 通过。
- 相关套件（`test_executor_lease` + scheduler/cred/bootstrap/evidence/runtime-config/yaml-packaging/gitcred-capability/bridge-refresh/no-reclaim/rotation-controller 共 13 文件）：`568 passed, 23 subtests passed`。
- 首提交 `5b5d48b` 已推 origin，本报告数字更新为其后第二提交；`ls-remote` 可核分支 head。

## 新问题

- 无（控制面 `/home/collin/newapi` 仍未恢复 checkout 属外部配置状态、不在本刀范围：代码已保证源恢复后自动复查同步、源缺失时明确 skip 不刷故障；是否恢复控制面 newapi 需 keeper/控制面侧另行处置）。小提示：既有状态文件被新代码写入 `skipped` 键后，旧版本二进制回滚读取该文件会忽略未知键（已按 `_validate_state` 实现核对），无兼容风险。
