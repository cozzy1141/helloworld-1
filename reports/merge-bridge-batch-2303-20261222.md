# Merge Bridge Batch 2303-20261222 结算报告

- Lane: `fix/merge-bridge-batch-20261222-2303`
- Marker: `MERGE-BRIDGE-BATCH-2303-DONE`
- 目标基线：`origin/beta` = `358e4f7937e6c7479b6f30b808e1e6ba461d8ba0`
- 合后代码头（报告提交前）：`0908f10979d8d75bffd9ac08c134f591d8b3bf91`
- 状态：隔离树内已合入、整树门/相关测试/owner 冷启冒烟/ schema 回滚验证通过；本报告提交后仅对 `beta` 做一次普通推送，不推 `main`。最终远端 head 以推送后独立 `git ls-remote` 自核并记录在 `lane_notify done` 与结算回复。

## Gate0 与隔离环境

- 主机：`b1b16cbe50ee`（仅作环境标识，不单独作为租约证明）。
- 租约：`BRIDGE_CRED_LEASE=lease-cred-prod-20261214`，`BRIDGE_TRACE_ID=96f8cd4d`；`BRIDGE_CRED_URL` 指向能力代理 `https://code.stickland.top/v1/cred`，凭据由 `cred-git-helper` / capability broker 提供，未复制、未记录凭据值。
- 仓库：`/work/bridge` 为有效 git 仓库（`git rev-parse --is-inside-work-tree` 为 true）；`df` 可用约 `107G`，满足 `>=20G`。
- 远端改写：本机 local/global `insteadOf` 将 `https://github.com/` 改写为 `https://code.stickland.top/v1/cred/v1/git/git/github/`（cnb 同样走代理）；实际 `git ls-remote` / push 均走代理，无直连凭据。
- 隔离：独立 clone `/work/bridge-merge2303`（`git clone --filter=blob:none --no-checkout https://github.com/stickland1101/bridge.git`，rc=0，无既有目录复用），会话临时目录 `/tmp/bridge-merge2303-96f8cd4d/`；未使用共享 checkout，未触碰生产状态/DB。
- 未使用 `--no-filter` / `--unshallow` / `--find-object`。

## 合前远端复核（ls-remote + 唯一提交）

| PR | 源分支 | 任务给定 head | 实测远端 head | 相对 beta 唯一提交 | 结论 |
|---|---|---|---|---|---|
| 7985 | `fix/lane-interrupt-s2-r2-20261222` | `78bcbab` | `78bcbab0ce573fd81ebf16b6482c56da852a743c` | 9（含 S1 `89125c3`） | 合入 |
| 7992 | `fix/schema-v14-unify-20261222` | `a1bed28` | `a1bed2845af65d5c68aee486cee433ce10157dcc` | 8 | 合入 |
| 7983 | `fix/schema-verify-f1-20261222` | `6a011fa` | `6a011fa5ec748ea8783b8d71910371d35cb582ef` | 1 | 合入 |
| 7954 | `fix/branch-metrics-cli-envelope-20261222` | `135caeb` | `135caeb374a42e990558cd3dc5b9cf41246abe8e` | 7 | 冲突跳过 |
| 7946 | `fix/lane-interrupt-s1-20261222` | `89125c3` | `89125c3061329e6e44de7fa96564e9bda5d7aabc` | 6 | 已经由 7985 历史包含 |

- 合前 `beta` 实测仍为 `358e4f7937e6c7479b6f30b808e1e6ba461d8ba0`，本 lane 分支推送前不存在于远端。
- `7986` merge-bridge-2148 已被 xhigh400 于 23:01 拒绝/取消，未合入；`7959` broker-http400 延后到下一批，未触碰。

## 合入清单（`--no-ff --no-edit`）

1. 合入 `7985` `fix/lane-interrupt-s2-r2-20261222` → merge commit `f39dde2929d9f966eaa7e103715ce97f167179c8`（无冲突）。
2. 合入 `7992` `fix/schema-v14-unify-20261222` → merge commit `b3c8aa0f9a8919c1714672f0b3fb5eb63d13239b`（无冲突）。
3. 合入 `7983` `fix/schema-verify-f1-20261222` → merge commit `7603468c31a71f3f0e913138dbe1c7d9629ff58f`（无冲突）。
4. `7954` `fix/branch-metrics-cli-envelope-20261222`：冲突，按指令跳过并登记；merge 已 abort，未手工解冲突、未删除源支。
5. `7946` `fix/lane-interrupt-s1-20261222`：`Already up to date`；`89125c3` 已是 `7985` 历史祖先（`git merge-base --is-ancestor` rc=0），随 7985 合入。
6. 兼容性最小修复 commit `0908f10979d8d75bffd9ac08c134f591d8b3bf91`：`cmd/bridge` 两个 reconciler-owner 幂等测试改为按 `kind='reconcile'` 计数并允许一次 `disposition` 事件（详见新问题节）。

### 7954 冲突文件清单

`git merge` 冲突并已 `git merge --abort`：

- `cmd/bridge/branch.go`
- `cmd/bridge/reconciler_owner.go`
- `internal/bridgedb/schema.go`
- `internal/bridgedb/schema_v13_test.go`
- `internal/bridgedb/schema_verify.go`
- `internal/bridgedb/store.go`

## 整树门与相关测试（合入树实跑）

| 命令 | 结果原文（脱敏） |
|---|---|
| `go build ./...` | `FINAL_BUILD_RC=0` |
| `go vet ./...` | `FINAL_VET_RC=0` |
| `go test ./internal/lanelledger ./internal/lanequeue ./internal/bridgedb ./internal/dash ./cmd/bridge -count=1` | 首次 `TARGETED_TEST_RC=1`：`lanelledger ok 5.077s`、`lanequeue ok 32.301s`、`bridgedb ok 14.541s`、`dash ok 25.482s`；`cmd/bridge` 失败 2 个已知 S1 owner 幂等测试（见下） |
| 基线对照 `go test ./cmd/bridge -run 'TestReconcilerOwnerMaterializesQueueBindingsDefaultOnAndIdempotent\|TestReconcilerOwnerSingleWriterAndRestartIdempotent' -count=1`（`origin/beta@358e4f7`） | `BASELINE_RC=0`，两测试 PASS |
| 修复后同两测试 | `FIXED_TEST_RC=0`，`ok github.com/stickland1101/bridge/cmd/bridge 35.574s` |
| 修复后 `go test ./cmd/bridge -count=1` | `CMDBRIDGE_FINAL_RC=0`，`ok github.com/stickland1101/bridge/cmd/bridge 223.335s` |
| `GOPROXY=off SCHEMA_V12_WORK=/tmp/bridge-merge2303-96f8cd4d/schema-smoke bash scripts/verify-schema-v12-rollback-20261221.sh` | `SCHEMA_VERIFY_RC=0`，`SUMMARY pass=15 fail=0 unknown=0`；`derive_current_schema: CURRENT_SCHEMA=18 ...`、`real_consumer_smoke: ... rc=0` |

## 冒烟：owner 冷启（真实二进制 + 真实脚本）

- 模块：`cmd/bridge` reconciler-owner + `internal/bridgedb` schema 迁移/owner 影子 tick + `internal/lanelledger`/`internal/lanequeue` 真实落库。
- 构建命令：`go build -o /tmp/bridge-merge2303-96f8cd4d/bin/bridge ./cmd/bridge`（`BRIDGE_BUILD_RC=0`）。
- 确切命令：
  ```bash
  TMPDIR=/tmp/bridge-merge2303-96f8cd4d/smoke \
    BRIDGE_BIN=/tmp/bridge-merge2303-96f8cd4d/bin/bridge \
    bash scripts/reconciler-owner-coldstart-smoke.sh
  ```
- 结果原文（脱敏，`OWNER_COLDSTART_RC=0`）：
  ```text
  fixture_work=/tmp/bridge-merge2303-96f8cd4d/smoke/reconciler-owner-coldstart.79Z95O
  db_before=ABSENT
  entrypoint_default_resident_pid=36776
  resident_alive_after_tick=YES
  healthcheck_rc=0
  entrypoint_terminated_rc=0
  reconciler-owner: starting mode=shadow db=/tmp/bridge-merge2303-96f8cd4d/smoke/reconciler-owner-coldstart.79Z95O/state/bridge.db interval=60s materialize=true pipeline=true
  reconciler-owner shadow tick: db=/tmp/bridge-merge2303-96f8cd4d/smoke/reconciler-owner-coldstart.79Z95O/state/bridge.db lanes=1 lane_events=1 changes=1 trains=1 train_changes=1 pipeline_events=2 tick=dyn-1797953340626-609e67f885ad desired=9 clamped=9 errors=0 mode=shadow schedule= ready=0 cutover=false adopted=0 claimed=0 reclaimed=0 dispatched=0 completed=0 failed=0
  count lanes=1
  count lane_events=1
  count lane_queue=1
  count lane_bindings=1
  count dynconc_ticks=1
  count dynconc_state=1
  count dynconc_metrics=4
  count changes=1
  count trains=1
  count pipeline_events=2
  row lanes=('lane-coldstart-smoke-20261221', 'dispatching', 'external')
  row lane_events=('lane-coldstart-smoke-20261221', 'reconcile', 'reconciler-owner', 'unknown: no decisive evidence')
  row lane_queue=('disp-coldstart-20261221', 'disp-coldstart-20261221', 'lane-coldstart-smoke-20261221', 'dispatched')
  row lane_bindings=('lane-coldstart-smoke-20261221', 'reconciler-owner:lane-coldstart-smoke-20261221', 1, '')
  row dynconc_ticks=('dyn-1797953340626-609e67f885ad', 'shadow', 9, 9)
  row dynconc_state(id,target,breaker_level)=(1, 9, 9)
  rows dynconc_metrics=[('control', 1, 'proc'), ('demand', 1, 'ledger'), ('inflight', 1, 'lanes'), ('supply', 0, 'unknown')]
  row changes=('lane-coldstart-smoke-20261221', 'lane-coldstart-smoke-20261221', 'dispatching', 'reconciler-owner')
  row trains=('train:lane-coldstart-smoke-20261221', 'lane-coldstart-smoke-20261221', 'lane-coldstart-smoke-20261221', 'dispatching', 'reconciler-owner')
  rows pipeline_events=[('owner:change:lane-coldstart-smoke-20261221:observed', 'change_observed', 'lane-coldstart-smoke-20261221'), ('owner:train:train:lane-coldstart-smoke-20261221:observed', 'train_observed', 'lane-coldstart-smoke-20261221')]
  ```

## 源支删除尝试（一次，如实清单）

在 beta 推送前按能力代理权限尝试删除已合入源支，均被代理拒绝；未重试、未放宽权限、未删除任何分支。

| 源支 | 命令 | 结果原文（脱敏） | 远端复核 |
|---|---|---|---|
| `fix/lane-interrupt-s2-r2-20261222` | `git push origin --delete fix/lane-interrupt-s2-r2-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍为 `78bcbab0ce573fd81ebf16b6482c56da852a743c` |
| `fix/schema-v14-unify-20261222` | `git push origin --delete fix/schema-v14-unify-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍为 `a1bed2845af65d5c68aee486cee433ce10157dcc` |
| `fix/schema-verify-f1-20261222` | `git push origin --delete fix/schema-verify-f1-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍为 `6a011fa5ec748ea8783b8d71910371d35cb582ef` |
| `fix/lane-interrupt-s1-20261222`（7946） | `git push origin --delete fix/lane-interrupt-s1-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍为 `89125c3061329e6e44de7fa96564e9bda5d7aabc` |
| `fix/branch-metrics-cli-envelope-20261222`（7954） | 未尝试（冲突跳过，未合入） | — | 仍为 `135caeb374a42e990558cd3dc5b9cf41246abe8e` |
| `7986` / `7959` | 未触碰 | — | 未合入/延后 |

本 lane 分支未删除；未直推 `main`；`beta` 仅在本报告提交后推送一次。

## 登记面清单

- **registry**：合入 `7983` schema-verify F1，校验 manifest 的 identity/version 与 executor ledger 一致；合入 `7992` schema v14 unify，版本/身份由统一 registry manifest 派生，`CURRENT_SCHEMA=18`，未新增第二套 schema 注册表；`7985` 的 S1/S2 lane 中断分类与 disposition 复用既有 `lane_events`/`lane_queue` 注册面，无新外部 registry。
- **env / config**：`7985` 保留 S2 逃生开关 `BRIDGE_SPAWN_CANCELLED_REQUEUE`（off/0/false/no 关闭重派；默认开启新分类/重派），未改其他既有默认值；未新增凭据环境变量。
- **schema / DB**：`CurrentSchemaVersion=18` 与 beta 既有 docs_channel 高水位一致；`7992`/`7983` 改动集中在 `internal/bridgedb/schema_registry.go`、`migration_id.go`、`schema.go`、`schema_verify.go`、`store.go` 及 v13/reform/F1/v14 测试；`scripts/verify-schema-v12-rollback-20261221.sh` 已随 schema 校验逻辑更新并通过 15/15 回滚/升级/坏文件/幂等真实消费冒烟。
- **CLI / 入口**：`7985` 更新 `cmd/bridge/lanelledger.go` 与 `internal/lanelledger` 的 `claim`/`reconcile-lanes`/读模型；`7983`/`7992` 更新 `bridge-schema`/`bridge db` 校验路径；未新增未注册入口。
- **双写 / 影子面**：`7985` 在 shadow reconcile 中记录 `disposition`/`requeue` 事件与队列重派，`7986` 未合入；无生产部署、无生产配置切换、无 `main` 推送。
- **冲突面**：`7954` 的 6 个冲突文件已登记并跳过（`cmd/bridge/branch.go`、`cmd/bridge/reconciler_owner.go`、`internal/bridgedb/schema.go`、`schema_v13_test.go`、`schema_verify.go`、`store.go`）；其余合入支无冲突；`cmd/bridge` 测试断言兼容性由 `0908f10` 最小修复。

## 新问题

- **7985 合入后暴露既有 S1 owner `lane_events` 幂等断言问题（已通知、已最小修复）**：
  - 现象：合入树执行 `go test ./cmd/bridge -count=1` 时，`TestReconcilerOwnerMaterializesQueueBindingsDefaultOnAndIdempotent` 在 round 2 报 `events=2`（期望 1），`TestReconcilerOwnerSingleWriterAndRestartIdempotent` 在 restart 报 `lane_events:2`（期望 1）；新增事件为 lane 进入 `stall_zombie` 后写入的一次 `kind=disposition`（`action=abandon`），不是首条 `kind=reconcile` 被重复写入。
  - 证据：`origin/beta@358e4f7` 基线对照同两测试 `BASELINE_RC=0`；合入树首次 `TARGETED_TEST_RC=1`；`7985` 自带结算文档 `docs/lane-interrupt-s2r2-settlement-20261222.md` 已记录该既有 S1 基线问题。
  - 影响：合后 `cmd/bridge` 相关测试不绿；不影响 owner 冷启冒烟与真实落库行为。
  - 建议 executor：后续测试按 `kind='reconcile'` 校验首轮去重，并将 `kind='disposition'` 作为合法的一次性状态事件单独校验。本 lane 已通过 `lane_notify milestone seq=1` 上报，并在 `0908f10` 按此最小修复两测试；修复后同两测试 `FIXED_TEST_RC=0`、整包 `CMDBRIDGE_FINAL_RC=0`。
- **7954 冲突跳过**：源支 `135caeb` 与当前 beta 在 6 个文件冲突，按指令不手工解冲突、不删除源支，登记待下一批处理。
- **7986 / 7959**：`7986` 已被拒绝/取消未合入；`7959` broker-http400 延后下一批，均无新增动作。
- 其余无未决新问题。

`MERGE-BRIDGE-BATCH-2303-DONE`
