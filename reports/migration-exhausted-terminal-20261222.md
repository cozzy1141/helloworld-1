# 池塌迁移终局根治复发（P0）结算报告

- marker: `MIGRATION-EXHAUSTED-TERMINAL-DONE`
- repo: `bridge`
- branch: `fix/migration-exhausted-terminal-20261222`（仅推送本条分支；未合 `main`、未部署，`beta176a35c` 冻结未触碰）
- baseline: `2fc3e39c`
- code head before this report: `8074402c`（本报告提交在其上）
- zh: 结论：迁移预算耗尽默认按 transient 挂起/退避/恢复并支持 checkpoint 续跑，不再把耗尽伪装成 `auth_required` 终局 cancelled；统一分类、同因计数告警、逃生开关实测均通过。

## Gate0（本轮租约迁移后复核）

- hostname 为当前执行主机（非控制面 `hcss-ecs-47d5`）；12 位 hex 主机名仅作记录，不单独作为沙箱证明。
- `/work` 存在，目标仓为 git 仓库；origin 经 broker 路径与既有 `url.*.insteadOf`（github/cnb）访问，未匿名直连 github.com。
- `df -h /work`：`overlay 108G 2.4G 106G 3% /`，空间充足。
- 未读取/记录任何凭据值；凭据仅经既有 capability broker 路径使用。

## 根因与改动

1. **单一错误分类源**：`cmd/acp-remote/migration_classification.go` 提供 `classifyMigrationFailure(reason, code)`（transient/permanent + 是否允许同租约重试）；`reasonRetryable`、`loadFailureRetryable`、`credRepoProbeFailure.transient()`、耗尽/挂起分支全部复用它。默认未知迁移耗尽为 transient；仅确定性/永久标记（如 invalid params/unknown session/auth_required/权限/probe missing 等）与显式逃生开关走终局。
2. **耗尽挂起/退避/resume + 无墙钟重置/冷却可等/池轮转**：续接既有根因修分支并 cherry-pick 到当前 main（`ad837c6c` 等）；挂起 TTL 默认 2h、`0` 表示不限；`BRIDGE_SESSION_NOALT_SUSPEND=0/off` 保留显式逃生终局语义；`recoverable` 分类在逃生开关下也不被误改为永久失败；`MIGRATE-NOALT-WAIT` 的 `suspend=` 现在如实反映实际是否挂起。
3. **同因计数告警**：`cmd/acp-remote/migration_alert.go` 以 `(code, backend/subject)` 归并跨会话同因事件，状态文件 `<BRIDGE_STATE_DIR>/migration-alerts.json`（`.lock`，0600 原子写，按窗口过期），默认窗口 15m、阈值 3；命中阈值及后续每阈值倍数发 `MIGRATE-SAME-CAUSE-ALERT` 并写迁移事件；`BRIDGE_MIGRATION_ALERT_WINDOW` / `BRIDGE_MIGRATION_ALERT_THRESHOLD` 支持 `0/off` 禁用。
4. **checkpoint 续跑恢复**：`session_checkpoint.go` 的远端 checkpoint 分支恢复路径与迁移恢复接线验证通过；修复 `checkpointRestoreScript` 对目标工作区 `dirty_target` 的误报——目标准备阶段必然写入的 bridge 元数据 `.bridge-preserve` / `.bridge-workspace-manifest.json` 不再阻塞恢复，真实脏工作区仍拒绝（exit 12）。
5. **测试与登记**：新增分类/告警单测、扩展耗尽夹具覆盖 dirty+untracked checkpoint → 控制面快照丢失 → 远端 checkpoint 恢复并继续会话；`docs/lifecycle-registry.md` 登记 `acp-migration-alert-15m-3` 与 `migration-alert-off`，校验器 GREEN。

## 验收（先红后绿）

### 失败基线（未修复树 2fc3e39c + acceptance 脚本）

命令（临时 detached worktree，隔离基线；完成后已移除）：
```sh
cd /tmp/base-accept && ./scripts/acceptance/pool-collapse-colabh-20261221/acceptance.sh
```
`ACCEPT_RED_RC=0`（脚本按约定要求 F2P 失败，故 rc=0）：
```text
OK   [F2P-1] TestAcceptanceLegacyBudgetDoesNotCollapseSuspendCap -> fail (期望 fail)
OK   [F2P-2] TestAcceptanceFreshIdleLeaseNotStarvedByStableBusyPreference -> fail (期望 fail)
OK   [F2P-3] TestAcceptanceSequentialChooseCollapsesOntoColabH -> fail (期望 fail)
OK   [PROBE-1] TestAcceptanceKaggleTakeoverWhenColabSaturated -> pass (期望 pass)
OK   [PROBE-2] TestAcceptanceSharedPortHidesFreshLeaseFromPool -> pass (期望 pass)
acceptance: 全部符合期望（mode=fail-first）
```

`81cc5b60` 为红测试提交（旧码将耗尽终结为 auth_required/cancelled）；扩展后的 `TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled` 在修复树上通过（见下）。

### 修复后验收

```sh
cd /work/bridge-migration-exhausted && ./scripts/acceptance/pool-collapse-colabh-20261221/acceptance.sh --expect-pass
```
`FINAL_ACCEPT_RC=0`：
```text
OK   [F2P-1] TestAcceptanceLegacyBudgetDoesNotCollapseSuspendCap -> pass (期望 pass)
OK   [F2P-2] TestAcceptanceFreshIdleLeaseNotStarvedByStableBusyPreference -> pass (期望 pass)
OK   [F2P-3] TestAcceptanceSequentialChooseCollapsesOntoColabH -> pass (期望 pass)
OK   [PROBE-1] TestAcceptanceKaggleTakeoverWhenColabSaturated -> pass (期望 pass)
OK   [PROBE-2] TestAcceptanceSharedPortHidesFreshLeaseFromPool -> pass (期望 pass)
acceptance: 全部符合期望（mode=expect-pass）
```

### PASS_TO_PASS（spawn / lane_notify / 正常迁移）

```sh
cd /work/bridge-migration-exhausted && env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -count=1
```
`FINAL_FULL_PKG_RC=0`：
```text
ok  	github.com/stickland1101/bridge/cmd/acp-remote	92.400s
```
覆盖 `spawn_45s_budget_*`、`mcp_ready_test.go`/`mcp_migration_test.go`（lane_notify 保留/失败关闭）、`migrate_*_test.go`、`session_sync_test.go`、`session_checkpoint_test.go`、`migrate_exhausted_terminal3_test.go`（含 `MIGRATE-EXHAUSTED-SUSPEND`、`MIGRATE-SAME-CAUSE-ALERT`、`MIGRATE-PRESERVE-CHECKPOINT restored=1`）、分类/告警单测、`coldstart_test.go` 等全部通过。

环境注意：当前 runner 环境自带 `BRIDGE_SESSION_TMP`，会让既有 `TestEnvPairsForSessionTmpFallback`（要求该环境为空）在未清理环境时失败；使用 `env -u BRIDGE_SESSION_TMP` 后通过，非本分支代码回归。

### 整树 build + vet

```sh
cd /work/bridge-migration-exhausted && go build ./... && go vet ./...
```
`FINAL_BUILD_RC=0`，`FINAL_VET_RC=0`（均无输出）。

### 模块冒烟（真实二进制 + 关键路径 + 真调用）

- 模块：`cmd/acp-remote`（另覆盖 checkpoint/snapshot 真实 git 路径）。
- 构建：
  `cd /work/bridge-migration-exhausted && go build -o /tmp/acp-remote-smoke-20261222 ./cmd/acp-remote` -> `FINAL_SMOKE_BUILD_RC=0`。
- 冷启真二进制冒烟（`BRIDGE_COLDSTART=on`，真实进程经 stdio 调 initialize/session/new，含慢/503 候选切换）：
  `SMOKE_ACP_BIN=/tmp/acp-remote-smoke-20261222 env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -run '^(TestSmokeRealBinarySpawnBudgetF1|TestSmokeRealBinarySpawnBudgetF3|TestSmokeSessionGitSnapshotAndRestore)$' -count=1 -v`
  -> `FINAL_SMOKE_RC=0`，原文摘录：
  ```text
  --- PASS: TestSmokeSessionGitSnapshotAndRestore (0.13s)
  --- PASS: TestSmokeRealBinarySpawnBudgetF1 (0.37s)
  --- PASS: TestSmokeRealBinarySpawnBudgetF3 (0.15s)
  ok  	github.com/stickland1101/bridge/cmd/acp-remote	0.670s
  SMOKE-BINARY-F1-OK backend=lease-a->lease-b sid=sid-smoke-f1 exit=0 ...
  ```
- 真实 git snapshot→删除源→同 HEAD 恢复（打印 `SMOKE git status --porcelain` 含 ` M a.txt` / `?? untracked.txt`）通过；`TestSmokeSessionGitSnapshotAndRestore` rc=0。

### 逃生开关实测

- `BRIDGE_SESSION_NOALT_SUSPEND=off` 现场测试：
  `env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -run '^(TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked|TestNoAltSuspendEnvMappingAndCapRegistry|TestMigrationConfigEnv)$' -count=1 -v`
  -> `FINAL_ESCAPE_RC=0`；输出原文关键行：
  ```text
  [acp-remote] ... MIGRATE phase=noalt-wait ... reason=全部候选不可用: colab-e: lease lost suspend=false
  [acp-remote] ... MIGRATE phase=exhausted ... result=no_alternative_lease: ... recoverable=false ...
  --- PASS: TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked (0.18s)
  --- PASS: TestNoAltSuspendEnvMappingAndCapRegistry (0.00s)
  --- PASS: TestMigrationConfigEnv (0.00s)
  ```
  实测无 `MIGRATE-EXHAUSTED-SUSPEND`，走结构化终局 `no_alternative_lease_blocked`；`BRIDGE_SESSION_MIGRATE=0` 配置映射测试通过。

### 生命周期登记校验

```sh
cd /work/bridge-migration-exhausted && python3 scripts/validate-lifecycle-registry.py
```
`VALIDATE_RC=0`（`GREEN registry=docs/lifecycle-registry.md rows=91 ...`）。

## 全流程：资源清单、缺失处理与 PLAN 欠账

### 触碰的资源

- 代码：`cmd/acp-remote/migration_classification.go`、`migration_alert.go`、`migrate.go`、`cred_repo_probe.go`、`session_checkpoint.go`、`main_split_test.go`。
- 测试：`migration_classification_test.go`、`migration_alert_test.go`、`migrate_exhausted_terminal3_test.go`。
- 文档：`docs/lifecycle-registry.md`、本报告。
- 运行期状态：
  - `<BRIDGE_STATE_DIR>/migration-alerts.json` 与 `.lock`（默认 `~/.local/state/bridge/`）：同因计数状态；缺失时自动创建，权限 0600；删除该文件等价重置计数，不影响迁移恢复。
  - `~/.local/state/bridge/session-git/<trace>.json` 周期快照；缺失时恢复路径回退到远端 `refs/heads/wip/<trace>` checkpoint 分支（本次夹具已实测）。
  - 目标工作区 `.bridge-preserve/<trace>/` 与 workspace manifest `.bridge-workspace-manifest.json`；缺失时由迁移 preserve/推送路径按需重建，checkpoint 恢复守卫允许 bridge 元数据但拒绝真实脏树。
  - 环境开关：`BRIDGE_MIGRATION_ALERT_WINDOW`（默认 15m）、`BRIDGE_MIGRATION_ALERT_THRESHOLD`（默认 3）、`BRIDGE_SESSION_SUSPEND_TTL`（默认 2h，0=不限）、`BRIDGE_SESSION_NOALT_SUSPEND`（0/off=逃生）；未设置时使用默认/0=不限契约。

### 缺失处理

- 若迁移告警状态文件不可写/损坏：告警文件写入失败只记日志并保留迁移主路径；清理该状态文件即可恢复计数。
- 若控制面无会话快照：自动走远端 checkpoint 分支恢复；若 checkpoint 分支也不存在则保持既有 preserve/warn 提示并继续恢复流程，不伪报已恢复。
- 若目标工作区已有真实 tracked/untracked 脏内容：checkpoint restore 仍以 `dirty_target` 拒绝（避免覆盖），由 `.bridge-preserve` 保存现场供人工处理。

### PLAN 欠账（仓库内未发现独立 PLAN 文件，登记于此与 lifecycle registry）

1. `acp-migration-alert-15m-3` 的 15m/3 为估计阈值（source=estimate），需按真实事故窗口/误报数据进行 operator 调整；registry 到期复核 2027-01-04。
2. 同因告警状态当前为小 JSON 文件（BRIDGE_STATE_DIR，flock+0600），尚未并入统一 DB/供应告警表；后续若要跨控制面聚合需迁移数据源。
3. checkpoint 恢复对 bridge 元数据使用排除规则（`.bridge-preserve`、`.bridge-workspace-manifest.json`）；其他由 workspace 同步产生但未跟踪文件仍会按真实脏树保护，后续可考虑统一元数据清单而非硬编码排除。
4. 验收脚本 fail-first 需要基线树配合临时 worktree 运行；建议后续将基线/修复双跑固化为单命令。
5. `TestEnvPairsForSessionTmpFallback` 受 runner 环境 `BRIDGE_SESSION_TMP` 影响，测试自身未隔离该环境；建议后续在测试内显式清空以避免环境依赖。
6. 临时构建/日志与 `.bridge-preserve` 现场需常规清理（未写入任何凭据）。

## 新问题节

1. **执行租约迁移导致工作树丢失（已恢复）**：任务中途网关传输中断/会话迁移，旧沙箱的 `/work/bridge-migration-exhausted` 丢失，未提交的 3 行修复只存在于旧工作树；已从远端已推送分支 `ffce2c98` 重新 fetch 到干净 detached worktree，重放该修复并推送 `3246563e`、`8074402c`，无代码丢失。已通过 `lane_notify` milestone(seq=3) 上报。
2. **`/work/bridge` 被并发 lane/快照恢复污染**：主 checkout 出现多个其他 lane 未跟踪文件与 `.bridge-preserve`，未在本分支提交任何污染内容；全部验证在本分支干净 worktree `/work/bridge-migration-exhausted` 完成。旧 checkout 的 preserve/patch 现场保留在 `/work/bridge/.bridge-preserve/` 等目录供对应 lane 处理。
3. **runner 环境污染测试**：运行环境自带 `BRIDGE_SESSION_TMP`，导致既有 `TestEnvPairsForSessionTmpFallback` 在未隔离环境时失败；已用 `env -u BRIDGE_SESSION_TMP` 复验通过，并在 PASS_TO_PASS/欠账中记录。
4. **checkpoint restore `dirty_target` 误报（已修复）**：真实迁移准备阶段写入的 `.bridge-workspace-manifest.json` 会让目标始终显示 untracked，导致远端 checkpoint 恢复被拒绝；已将 bridge 元数据排除出脏检查并保留真实脏树拒绝语义，扩展夹具覆盖 snapshot 丢失后仍 `restored=1`。
5. **事件信号误报（已修复）**：`noalt-wait` 原先把 `suspend=true` 写死，逃生开关实测日志会误导；现在按 `suspendActive` 如实输出 `suspend=false/true`。
