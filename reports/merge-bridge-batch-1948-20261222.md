# Bridge beta merge batch 1948

- Lane：`fix/merge-bridge-batch-20261222-1948`
- Marker：`MERGE-BRIDGE-BATCH-1948-DONE`
- 目标：以 `origin/beta=9d4b0ad` 为基线，合入 `7916 fix/task-tracking-s0-20261222@07a49b8e` 与 `7900 fix/trunk-gate-rebase-20261222@9cec3ed`；`7922 fix/audit-settle1833-20261222@404cdcb5` 报告附带；`7874` 按指令跳过。仅普通 push `beta` 一次，禁止触碰 `main`；整树 build/vet/test + 受影响模块真冒烟；源支删除尝试一次并如实记录 403。
- 状态：合入完成，已结算待合（本报告随 lane 分支与 beta 一次推送）。

## Gate0 与隔离环境

- `hostname=8b78e84c5112`（12 位 hex 不单独作为沙箱证明）。正面核实：`/work` 与 `/work/bridge` 存在且 `/work/bridge` 是有效 git 仓；`git config --get-regexp 'url\..*\.insteadof'` 确认 GitHub/CNB 均改写至 broker `https://code.stickland.top/v1/cred/v1/git/git/github/` 与 `.../cnb/`；`df -h /work` 可用约 `106G`（>=20G）：Gate0 PASS。
- 隔离克隆：`/work/bridge-merge1948`（`git clone --filter=blob:none --no-checkout https://github.com/stickland1101/bridge.git`，经 insteadOf 走 broker；未改共享 `/work/bridge` checkout，未匿名直连 github.com）。会话临时目录：`/tmp/merge1948-8b78e84c/`。仓库本地提交身份：`bridge-merge-lane <bridge-merge-lane@local>`。
- 凭据由 capability broker 提供，未读取/回显凭据值。

## 合前远端复核

- `git ls-remote origin refs/heads/beta refs/heads/main`：`beta=9d4b0add496dfd9ccbd1006274e4620ca33486f0`，`main=f03de2a5ab5c0cae8c005b2d767db80958872f83`（与任务给定一致）。
- `origin/fix/task-tracking-s0-20261222=07a49b8ef5f45a904e2cf092825cac9bfb96176b`：相对 beta 独有 1 提交，新增 6 个 task-tracking S0 验收/文档文件；无生产代码改动。
- `origin/fix/trunk-gate-rebase-20261222=9cec3ed0c16409d13310b0349fdfdc241c5ec054`：相对 beta 独有 6 提交；beta 已通过 7878/9a20797 含有 trunk 组合门主逻辑，本支相对 beta 的实际净新增为 `internal/trunk/real_runner_smoke_test.go` 与 `reports/trunk-gate-rebase-20261222.md`（外加 schema 冲突面）。
- `7922`：远端不存在 `fix/audit-settle1833-20261222` 分支；`git merge-base --is-ancestor 404cdcb5 origin/beta` rc=0，且 beta 已含 merge commit `d40b953 merge(beta): fix/audit-settle1833-20261222 (7922)`，报告文件已在 beta，故无需重复合入。
- `7874`：按指令不在本批处理，未合并、未删除。

## 合入结果

- 合入 `7916`：merge commit `52a30d1 merge(beta): fix/task-tracking-s0-20261222 (7916)`，无冲突；带入 `docs/investigations/20261222/task-tracking-s0.md` 与 `scripts/acceptance/task-tracking-s0-20261222/*` 共 6 文件。
- 合入 `7900`：merge commit `5f7a595 merge(beta): fix/trunk-gate-rebase-20261222 (7900)`。冲突文件 5 个：`internal/bridgedb/schema.go`、`schema_verify.go`、`store.go`、`schema_v13_test.go`、`schema_v9_test.go`，另有 `pipeline_test.go` 自动合并后与新 schema 不一致。
  - 语义解法：beta 已含 trunk_queue_gate（迁移身份 `20261222000000_trunk_queue_gate`）及更晚的 docs_channel/branch_events，因此 5 个冲突文件与 `pipeline_test.go` 一律保留 beta 侧权威版本（`CurrentSchemaVersion=docsChannelSchemaVersion=18`，校验项含 branch_events/trunk_queue_gate/docs_channel）；丢弃本支为旧 rebase 重命名的 `migration_20261222080000_trunk_queue_gate.go` 与相应 v16/080000 断言，避免与 beta 既有迁移身份/版本冲突。
  - 保留本支唯一净新增：`internal/trunk/real_runner_smoke_test.go`（真实子进程 runner 三态/二分冒烟）与 `reports/trunk-gate-rebase-20261222.md`。
  - 合后相对 `origin/beta` 仅新增 8 个文件：task-tracking 6 文件、`real_runner_smoke_test.go`、`reports/trunk-gate-rebase-20261222.md`。
- 合入测试发现 7916 验收 fixture 硬编码迁移版本导致 self-test 在当前 beta v18 上失败，最小修复 commit `d51ee6e fix(task-tracking-s0): allocate self-test fixture migration version above current ledger`（fixture 改为按当前 ledger `MAX(version)+1` 动态分配）。
- 本批代码头（报告提交前）：`d51ee6e`；本报告提交后最终 head 由 `ls-remote` 自核并记录在 lane_notify done 事件。

## 整树门与相关测试（合入树实跑）

| 命令 | 结果原文（脱敏） |
|---|---|
| `go build ./...` | `BUILD_RC=0` |
| `go vet ./...` | `VET_RC=0` |
| `scripts/merge-gate.sh -C /work/bridge-merge1948` | `MERGE_GATE_BUILD_RC=0`、`MERGE_GATE_VET_RC=0`、`MERGE_GATE=PASS`（rc=0） |
| `go test ./...` | `TEST_RC=0`，全部包通过；`internal/bridgedb ok 8.743s`、`internal/trunk ok 0.186s`、`internal/trunkdocs ok 0.391s`、`cmd/bridge ok 62.179s`、`cmd/acp-remote ok 102.396s` |

最终代码头 `d51ee6e` 上复跑：`go test ./...` 输出 `TEST_FINAL_CODE_RC=0`；`scripts/merge-gate.sh` 输出 `MERGE_GATE=PASS`（`MERGE_GATE_SCRIPT_RC=0`）。

## 冒烟

### 任务跟踪验收 S0（`scripts/acceptance/task-tracking-s0-20261222`）

- 模块：任务跟踪 S0 验收契约（真实二进制 `cmd/bridge` / `cmd/acp-remote`、真实 SQLite 迁移与读写、真实 `laneinbox` 写入探针）。
- 构建：`go build -o /tmp/merge1948-8b78e84c/bin/bridge ./cmd/bridge`（`BRIDGE_BUILD_RC=0`）；`go build -o /tmp/merge1948-8b78e84c/bin/acp-remote ./cmd/acp-remote`（`ACP_BUILD_RC=0`）。
- 确切命令：`TMPDIR=/tmp/merge1948-8b78e84c/tmp BRIDGE_BIN=/tmp/merge1948-8b78e84c/bin/bridge ACP_REMOTE_BIN=/tmp/merge1948-8b78e84c/bin/acp-remote ./scripts/acceptance/task-tracking-s0-20261222/run.sh --self-test`
- 结果原文（脱敏，修复后 rc=0）：
  - phase1：`SUMMARY pass=7 fail=8 skip=0 overall=FAIL rc=1`（8 个 FAIL 即 FAIL_TO_PASS 集，PASS_TO_PASS 全绿，符合 fail-first 预期）
  - `PASS  p2p.db.health  bridge db health rc=0 schema=18 binary=18 status=ok`
  - `PASS  p2p.spawn.entrypoint  real acp-remote startup rc=0 first_line='Usage of acp-remote:'`
  - `PASS  p2p.lane_notify.real_write  internal/laneinbox writer rc=0 done_seq=2 marker=TASK-TRACKING-S0-DONE file=/tmp/merge1948-8b78e84c/tmp/task-tracking-s0-r5mwj6bb/lane-inbox/lane-tt-s0-p2p/2-done-20261222T120614Z.json`
  - phase2：`SUMMARY pass=8 fail=0 skip=0 overall=PASS rc=0`
  - `SELF-TEST current_f2p_fail=8/8 current_p2p_fail=0 target_f2p_fail=0 RESULT=PASS rc=0`
- 修复前失败原文（新问题证据）：`sqlite3.IntegrityError: UNIQUE constraint failed: schema_migrations.version`（fixture 硬编码 version=16 与 beta v16 docs_channel 冲突）。

### trunk 组合门（`internal/trunk` + `cmd/bridge trunk gate` 真 CLI）

- 模块：trunk 组合门（真实子进程 `CommandRunner`、候选树生成、gate 缓存/三态判定、shadow lander 决策）。
- 真实 runner 冒烟命令：`go test ./internal/trunk -run 'TestRealCommandRunnerSwapsOnUnknown|TestRealBisectRedIsolatesOffendingChange' -count=1 -v`
- 结果原文（脱敏，rc=0）：
  - `--- PASS: TestRealCommandRunnerSwapsOnUnknown (0.00s)`
  - `--- PASS: TestRealBisectRedIsolatesOffendingChange (0.00s)`
  - `PASS` / `ok  github.com/stickland1101/bridge/internal/trunk 0.010s` / `TRUNK_RUNNER_SMOKE_RC=0`
- 真 CLI 三态冒烟：隔离仓库 `/tmp/merge1948-8b78e84c/trunk-smoke/repo`（`scripts/merge-gate.sh` 读取 `state.txt` 输出 PASS/RED/UNKNOWN），命令统一为 `BRIDGE_DB=/tmp/merge1948-8b78e84c/trunk-smoke/db.sqlite /tmp/merge1948-8b78e84c/bin/bridge trunk gate -repo /tmp/merge1948-8b78e84c/trunk-smoke/repo -main-ref refs/heads/main -change c1=<branch>`：
  - `c1=b-green`：`TRUNK_GATE=GREEN`、`TRUNK_RUNNER=merge-gate`、`TRUNK_DECISION=denied`、`TRUNK_DECISION_MODE=shadow`、`TRUNK_DECISION_CODE=land-disabled`、`TRUNK_PUSHED=false`，`RC=0`。
  - `c1=b-red`：`TRUNK_GATE=RED`、`TRUNK_RUNNER=merge-gate`，`RC=1`。
  - `c1=b-unknown`：`TRUNK_GATE=UNKNOWN`、`TRUNK_RUNNER=merge-gate`，`RC=2`。
  - `TRUNK_LAND_ENABLED=1` + `c1=b-green`：`TRUNK_GATE=GREEN`、`TRUNK_RUNNER=cache`、`TRUNK_DECISION=would-land`、`TRUNK_DECISION_MODE=shadow`、`TRUNK_PUSHED=false`，`RC=0`。

### `7922`（报告附带）

- 该支已为 beta 祖先（`404cdcb5` 经 `d40b953` 合入），本批无新增代码/无独立冒烟；相关报告 `docs/investigations/20261222/audit-settle1833-20261222.md` 已在 beta。

## 源支删除尝试（一次，如实清单）

| 源支 | 命令 | 结果原文（脱敏） | 远端复核 |
|---|---|---|---|
| `fix/task-tracking-s0-20261222` | `git push origin --delete fix/task-tracking-s0-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍存在 `07a49b8ef5f45a904e2cf092825cac9bfb96176b` |
| `fix/trunk-gate-rebase-20261222` | `git push origin --delete fix/trunk-gate-rebase-20261222` | `DELETE_RC=1`；`error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly` | 仍存在 `9cec3ed0c16409d13310b0349fdfdc241c5ec054` |
| `fix/audit-settle1833-20261222`（7922） | 未尝试（合前即不存在远端 ref） | 已由 beta `d40b953` 合入，分支已不在远端 | 无 ref |
| `7874` | 未触碰（按指令跳过） | — | 未删除 |

未重试、未放宽权限；本 lane 分支未删除。

## 登记面清单

### registry

- 7916：无生产 registry/allowlist 改动；新增的验收脚本与文档位于 `scripts/acceptance/task-tracking-s0-20261222/` 与 `docs/investigations/20261222/task-tracking-s0.md`，由 README/报告登记契约项。
- 7900：beta 已注册 `trunk` CLI 子命令与 `internal/trunk` / `internal/bridgedb/trunk_gate.go`；本批仅新增真实 runner 冒烟测试与报告，无新 CLI/registry 注册。
- 7922：已在 beta，无新增。

### env

- 未新增凭据环境变量；未在报告/日志记录凭据值。
- trunk 相关 `TRUNK_LAND_ENABLED`、`TRUNK_LAND_REAL`、`BRIDGE_DB` 沿用 beta 既有行为：shadow 默认关闭真实落地，CLI 未接 push 能力。

### schema

- 保留 beta 权威 schema 高水位：`CurrentSchemaVersion = docsChannelSchemaVersion = 18`；迁移身份按 beta 现状保留 `20261222000000_trunk_queue_gate`，未采用源支旧 rebase 的 `20261222080000_trunk_queue_gate` / v16。
- 保留 beta `requiredSchemaTables` / `requiredSchemaIndexes`（含 train_changes、branch_events、trunk_queue_gate、docs_channel）与 `schema_v13_test.go` / `schema_v9_test.go` 现有断言。
- `7916` 的 fixture 现按当前 `schema_migrations` 最大版本动态分配（不硬编码），避免后续合层再次碰撞；真实实现仍须走统一 registry 派生身份。

### 双写面

- 未引入双写；未修改 beta pipeline / docs / branch events / trunk gate 的存储写入路径。
- task-tracking 仍仅为 S0 验收契约（`target_task_tracking.sql` 仅 self-test 测试夹具，不是部署产物）；未实现/启用任何新影子状态机。

### 冲突面

- 冲突集中于 7900 的 5 个 bridgedb 文件 + `pipeline_test.go`；全部以 beta 当前权威 schema 语义为准，保留 7900 净新增的真实 runner 冒烟测试与报告。
- 7916 无合入冲突；其验收 fixture 的版本硬编码问题在合入冒烟阶段以最小提交 `d51ee6e` 修复。

## 新问题

- **7916 验收 fixture 版本硬编码与新 beta 冲突（已发现、已通知、已最小修复）**：现象：合入树执行 `run.sh --self-test` phase2 抛出 `sqlite3.IntegrityError: UNIQUE constraint failed: schema_migrations.version`，rc=1；证据：fixture 固定 `VALUES (16,...)`，而 beta v16 已被 `20261222065500_docs_channel` 占用、当前高水位 18；影响：7916 自测在当前 beta 无法通过；建议 executor：fixture/后续实现按 registry 派生版本或动态 `MAX(version)+1`。本 lane 已按建议在 `d51ee6e` 修复并复跑 `SELF-TEST ... RESULT=PASS rc=0`，已通过 lane_notify milestone seq=1 上报现象/证据/影响/建议。
- **7900 相对当前 beta 主体已冗余但可语义合并**：beta 已含 7878 trunk 组合门；本次保留 beta schema/迁移身份，仅合入真实 runner 冒烟测试与报告，无跳支、无整批扣减。
- **7922 分支已不存在于远端**：已是 beta 祖先，属已完成合入状态，非阻塞。
- 其余无。

`MERGE-BRIDGE-BATCH-1948-DONE`
