# 池塌迁移终局 P0 rebase 到 beta（隔离 worktree）结算报告

- marker: `MIGRATION-TERMINAL-REBASE-BETA-DONE`
- repo: `bridge`
- branch: `fix/migration-terminal-rebase-beta-20261222`（仅推送本支；未合 `beta`/`main`、未部署）
- baseline: `beta@176a35c2306f5471f85a649a5bd854db14a2e241`（派发时 `ls-remote` 核）
- source semantics: `fix/migration-exhausted-terminal-20261222@1be08e26`（unique 12，独立审计 7762@61e56d87 判 B-真解）
- code head before this report: `c407b93a1ee3f39a35eb9b4a5c8f3a00f36870fe`
- zh: 结论：7746 语义已隔离合入当前 beta 头；5 个冲突均按 beta 的 TTL/附加窗口语义 + 保留 7746 分类/告警/checkpoint 解决；补齐 7762 指出的两条测试缺口；整树 build/vet、acp-remote 全包、真二进制冷启冒烟、逃生开关定向测试全部 rc=0；P2/P3 仅登记未扩修。

## Gate0（执行前正面核）

- hostname: `1b9f38729f53`（非控制面 `hcss-ecs-47d5`；12 位 hex 仅记录，不单独证明沙箱）。
- `/work` 存在，目标仓 `/work/bridge` 为 git 仓；`origin` 与 `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 已指向 broker（含 cnb rewrite），未匿名直连 github.com。
- `df -h /work`: `overlay 108G 1.6G 107G 2% /`，空间充足。
- 未读取/记录/回显任何凭据值；全程仅走既有 capability broker 路径。首次 `ls-remote` 遇 broker 522，重试后恢复（见新问题节）。
- 隔离工作树：`/work/wt-migration-terminal-rebase-beta`（`git worktree add -b fix/migration-terminal-rebase-beta-20261222 ... origin/beta`），未改动主 checkout 内容。

## 冲突解决（5 文件，基线 beta@176a35c）

1. `cmd/acp-remote/migrate.go`：
   - `migrationConfigFromEnv` 采用 beta 的附加窗口语义：显式关闭挂起退回 `suspendCap=total`；正值 `suspendCap <= total` 时 `suspendCap = total + suspendCap`（保留真实挂起时间，**不带回** 7746 旧 `clamp 到 total` 恒假实现）；`0` 保持不限。
   - 保留 7746 的 `enterSuspend` transient 分类门（`isTransientMigrationFailure`）与同因告警记账（`noteMigrationSameCause(... "exhausted-suspend")`）。
   - 其余无冲突合并保留 7746 的统一分类、同因告警、checkpoint 恢复接线与 `MIGRATE-NOALT-WAIT suspend=%v` 真状态日志。
2. `cmd/acp-remote/noalt_suspend.go`：采用 beta 版本；`BRIDGE_DISPATCH_WAIT` 与 `BRIDGE_SESSION_MIGRATE_BUDGET` 均不再映射挂起上限，仅 `BRIDGE_SESSION_SUSPEND_TTL > 2h`。
3. `cmd/acp-remote/migrate_noalt_suspend_test.go`：采用 beta 断言（legacy BUDGET/DISPATCH_WAIT 不映射，保持默认 2h）。
4. `cmd/acp-remote/migrate_exhausted_terminal3_test.go`：采用 7746 超集（含同因告警 + 控制面快照丢失后远端 checkpoint 恢复 dirty/untracked + `restored=1` 断言）。
5. `docs/lifecycle-registry.md`：合并 beta 与 7746 登记行；`acp-no-alt-suspend-ttl-2h` 采用 beta 最新文案（legacy BUDGET/DISPATCH_WAIT 不映射、短正值 TTL 为附加窗口）；保留 `acp-migration-alert-15m-3`、`migration-alert-off`、`acp-checkpoint-autopush-shadow`、`disk-retention-dryrun-owner` 等行。校验器 GREEN。

## 补齐 7762 指出的测试缺口

- `cmd/acp-remote/migrate_noalt_recovery_test.go::TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked`：新增逃生开关下 `MIGRATE-NOALT-WAIT` 日志必须如实写 `suspend=false`，且不得出现 `MIGRATE-EXHAUSTED-SUSPEND` 的断言。
- `cmd/acp-remote/session_checkpoint_test.go::TestCheckpointRestoreRejectsTrueDirtyTargetExit12`：新增真实脏目标（tracked 修改 + untracked 文件）直跑 `checkpointRestoreScript`，断言 exit 12、输出 `CKPT-RESTORE stage=worktree reason=dirty_target`，且脏目标内容未被覆盖。

## P2 / P3（只登记，不扩修）

- P2：`snapshotRepoCheckpointFingerprint` 取 sha256 前 16 hex（64-bit 截断），理论存在碰撞导致 stale checkpoint 被误判为 current 的风险；本轮按任务要求仅登记，不扩修。
- P3：多 repo 场景顶层 `gitSnapshot.CheckpointRef/Commit/At/Fingerprint` 仅镜像首个 repo 的 checkpoint 元数据（`break` 聚合），且恢复扫描共享按 lane/trace 生成的单一 ref；跨 repo 元数据建模/恢复语义未扩修，仅保证当前单 repo 主路径测试通过。

## 验收（命令 + rc 原文）

### 整树 build + vet

```sh
cd /work/wt-migration-terminal-rebase-beta && go build ./... && go vet ./...
```
```text
BUILD_RC=0 VET_RC=0
```

### cmd/acp-remote 全包

```sh
cd /work/wt-migration-terminal-rebase-beta && env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -count=1
```
```text
ok  	github.com/stickland1101/bridge/cmd/acp-remote	95.933s
FULL_ACP_TEST_RC=0
```

### 二进制冷启冒烟（模块：cmd/acp-remote + checkpoint 真 git 路径）

```sh
cd /work/wt-migration-terminal-rebase-beta && go build -o /tmp/acp-remote-smoke-mtr ./cmd/acp-remote
/tmp/acp-remote-smoke-mtr --help
```
```text
SMOKE_BUILD_RC=0
-rwxr-xr-x 1 root root 21756382 Dec 22 00:48 /tmp/acp-remote-smoke-mtr
Usage of acp-remote:
  -adapter string
...
HELP_RC=0
```

```sh
cd /work/wt-migration-terminal-rebase-beta && SMOKE_ACP_BIN=/tmp/acp-remote-smoke-mtr env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -run '^(TestSmokeRealBinarySpawnBudgetF1|TestSmokeRealBinarySpawnBudgetF3|TestSmokeSessionGitSnapshotAndRestore)$' -count=1 -v
```
```text
=== RUN   TestSmokeSessionGitSnapshotAndRestore
    session_git_snapshot_test.go:562: SMOKE restore note=源租约不可达，已使用控制面周期快照 ... 已恢复 dirty 态 ...
    session_git_snapshot_test.go:563: SMOKE git status --porcelain:
         M a.txt
        ?? .bridge-preserve/
        ?? untracked.txt
--- PASS: TestSmokeSessionGitSnapshotAndRestore (0.20s)
--- PASS: TestSmokeRealBinarySpawnBudgetF1 (0.43s)
    spawn_45s_budget_smoke_test.go:216: SMOKE-BINARY-F1-OK backend=lease-a->lease-b sid=sid-smoke-f1 exit=0 ...
--- PASS: TestSmokeRealBinarySpawnBudgetF3 (0.16s)
    spawn_45s_budget_smoke_test.go:277: SMOKE-BINARY-F3-OK exit_nonzero=1 ...
PASS
ok  	github.com/stickland1101/bridge/cmd/acp-remote	0.798s
SMOKE_RC=0
```
真实二进制经 stdio 执行 initialize/session/new/关键 spawn 路径，含冷启预算耗尽与候选切换/恢复；checkpoint 快照恢复真实执行 git apply 并输出 ` M a.txt` / `?? untracked.txt`。

### 逃生开关 BRIDGE_SESSION_NOALT_SUSPEND=off 定向测试

```sh
cd /work/wt-migration-terminal-rebase-beta && BRIDGE_SESSION_NOALT_SUSPEND=off env -u BRIDGE_SESSION_TMP go test ./cmd/acp-remote -run '^(TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked|TestNoAltSuspendEnvMappingAndCapRegistry|TestMigrationConfigEnv|TestCheckpointRestoreRejectsTrueDirtyTargetExit12)$' -count=1 -v
```
```text
=== RUN   TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked
[turn-retry] 2026-12-22T00:48:12Z trace=t-runner TURN-RETRY-CONFIG attempts=3 base=2m0s max=8m0s
[acp-remote] trace=t-runner MIGRATE phase=noalt-wait from=colab-e to=- dur=90ms result=elapsed=0s wait=90ms reason=全部候选不可用: colab-e: lease lost suspend=false
[acp-remote] trace=t-runner MIGRATE phase=exhausted from=colab-e to=- dur=182ms result=no_alternative_lease: 全部候选不可用: colab-e: lease lost recoverable=false ...
[acp-remote] trace=t-runner SESSION-END error_code=no_alternative_lease exit=1 stderr=
--- PASS: TestMigrationNoAltBudgetExhaustedWritesStructuredBlocked (0.19s)
--- PASS: TestNoAltSuspendEnvMappingAndCapRegistry (0.00s)
--- PASS: TestMigrationConfigEnv (0.00s)
--- PASS: TestCheckpointRestoreRejectsTrueDirtyTargetExit12 (0.29s)
PASS
ok  	github.com/stickland1101/bridge/cmd/acp-remote	0.492s
ESCAPE_RC=0
```
实测无 `MIGRATE-EXHAUSTED-SUSPEND`，日志为 `suspend=false`，走结构化 blocked。

### 附加回归（池塌 P1 验收 + lifecycle 校验）

```sh
cd /work/wt-migration-terminal-rebase-beta && ./scripts/acceptance/pool-collapse-colabh-20261221/acceptance.sh --expect-pass
python3 scripts/validate-lifecycle-registry.py
```
```text
OK   [F2P-1] TestAcceptanceLegacyBudgetDoesNotCollapseSuspendCap -> pass (期望 pass)
OK   [F2P-2] TestAcceptanceFreshIdleLeaseNotStarvedByStableBusyPreference -> pass (期望 pass)
OK   [F2P-3] TestAcceptanceSequentialChooseCollapsesOntoColabH -> pass (期望 pass)
OK   [PROBE-1] TestAcceptanceKaggleTakeoverWhenColabSaturated -> pass (期望 pass)
OK   [PROBE-2] TestAcceptanceSharedPortHidesFreshLeaseFromPool -> pass (期望 pass)
acceptance: 全部符合期望（mode=expect-pass）
ACCEPT_RC=0
GREEN registry=docs/lifecycle-registry.md rows=95 cap=42 dead-code=7 dual-write=10 kill-switch=14 shadow=14 workaround=8
VALIDATE_RC=0
```

### 分支/头自核

- 合并前 `ls-remote`：`beta=176a35c2306f5471f85a649a5bd854db14a2e241`、`fix/migration-exhausted-terminal-20261222=1be08e26d9d491559488e74425452c61e522c5d4`。
- 合并提交父：`c407b93a...` parents `176a35c... 1be08e26...`。
- 独有提交数：`git rev-list --count 176a35c...c407b93a = 12`（>0）。
- 报告提交后再次 `ls-remote` 自核本支头 ≠ 基线且独有 >0（结算 lane_notify done 附最终 head）。

## 全流程：资源清单、缺失处理与 PLAN 欠账

### 触碰的资源

- 代码：`cmd/acp-remote/{migrate.go,noalt_suspend.go,migration_classification.go,migration_alert.go,session_checkpoint.go,cred_repo_probe.go,migrate_preserve_source.go,session_git_snapshot.go,session_sync.go}`（后 6 项为 7746 合入语义）。
- 测试：`cmd/acp-remote/{migration_classification_test.go,migration_alert_test.go,migrate_exhausted_terminal3_test.go,migrate_noalt_suspend_test.go,migrate_noalt_recovery_test.go,session_checkpoint_test.go,main_split_test.go}`。
- 文档/报告：`docs/lifecycle-registry.md`、`reports/migration-exhausted-terminal-20261222.md`（随 7746 合入）、本报告；`reports/pool-collapse-colabh-20261221.md` 及验收脚本/testdata（随 7746 合入）。
- 运行期资源（沿用既有契约，本次仅在隔离 t.TempDir 实测）：`<BRIDGE_STATE_DIR>/migration-alerts.json(+.lock)`、`session-git/<trace>.json`、远端 `refs/heads/wip/<lane>`、目标 `.bridge-preserve/<trace>/` + `.bridge-workspace-manifest.json`、逃杀/配置环境变量 `BRIDGE_SESSION_NOALT_SUSPEND`/`BRIDGE_SESSION_SUSPEND_TTL`/`BRIDGE_MIGRATION_ALERT_*`。
- 工作树/临时物：隔离 worktree `/work/wt-migration-terminal-rebase-beta`；临时二进制 `/tmp/acp-remote-smoke-mtr`；日志 `/tmp/mtr_*.log`（无凭据）。

### 不存在怎么办 / 缺失处理

- 告警状态文件不存在/不可写：自动创建 0600；写失败只记日志不阻断迁移主路径；删除等价重置计数。
- 控制面会话快照不存在：回退远端 `refs/heads/wip/<lane>` checkpoint；若 checkpoint 也不存在或恢复被真实脏目标（exit 12）拒绝，则保留 `.bridge-preserve` 现场与 warning，不伪报已恢复。
- 目标 `.bridge-preserve`/manifest 缺失：迁移 preserve/推送按需重建；checkpoint 守卫仅排除这两个 bridge 元数据并继续拒绝真实脏树。
- 远端 broker 瞬时 522：重试获取 refs 后继续；若持续不通则按 Gate0 blocked 零写停（本次重试恢复）。
- 新分支首次推送：`git push origin HEAD:refs/heads/fix/migration-terminal-rebase-beta-20261222` 创建远端分支，未触碰 `beta`/`main`。

### PLAN 欠账（仓库无独立 PLAN 文件，登记于此）

1. **P2（登记未修）**：checkpoint fingerprint 截断为 16 hex（64-bit），存在哈希碰撞/误判 current 的理论风险；后续可升级为完整 sha256 或带长度/版本字段的指纹格式并兼容旧快照。
2. **P3（登记未修）**：多 repo 顶层 checkpoint 元数据仅取首个 repo（`break`），且缺失控制面快照时恢复扫描按单一 lane/trace ref 处理；后续需定义每 repo checkpoint 元数据与多 repo 恢复策略后再扩修，当前只保证单 repo 主路径。
3. `acp-migration-alert-15m-3` 的 15m/3 与 suspend TTL 2h 仍为 `source=estimate`，需真实事故/延迟数据调参（registry 复核 2027-01-04）。
4. 告警状态仍为小 JSON 文件（flock+0600），未并入统一 DB/供应告警表；跨控制面聚合为后续事项。
5. `TestEnvPairsForSessionTmpFallback` 依赖 runner 未设置 `BRIDGE_SESSION_TMP`，本分支全部测试命令显式 `env -u BRIDGE_SESSION_TMP`；建议测试内自隔离。
6. 临时 worktree/二进制/日志需常规清理，未写入任何凭据。

## 新问题节

1. **broker 首次 `ls-remote` 瞬时 522**：`fatal: unable to access ... The requested URL returned error: 522`；等待后重试 rc=0，未在失败时进行任何写入，随后正常 fetch/merge/push。未记录/复制任何凭据值。
2. **7746 审计遗留两测试缺口**：已在本分支补齐（`suspend=false` 日志断言、真实脏目标 exit 12 单测），并有上述定向命令 rc=0 原文。
3. **P2/P3 审计项**：按任务要求只登记入 PLAN 欠账，未扩大改动；无其他新问题。
