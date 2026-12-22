# train_changes wiring debt（2026-12-22）

Marker: `TRAIN-CHANGES-WIRING-DONE`

- Task branch: `fix/train-changes-wiring-20261222`
- Repo: `bridge`（仅推本支；未合 main，未合 beta，未部署）
- Baseline: `616fa1cae511c79266b11dbd1e20c9e122363aa7` (`616fa1c`, main)
- Checkpoint head: `8812a26242824e14d5bfd9afc22a151a3b30554e` (`8812a26`)
- Remote: `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`

## 0. Gate0 正面落点

```text
hostname=e3ecd5f984fe                 # != 控制面 hcss-ecs-47d5
/work                                 # 存在；/work/bridge 为 git work tree
git rev-parse --show-toplevel          # /work/bridge
origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
global insteadOf: https://github.com/ -> https://code.stickland.top/v1/cred/v1/git/git/github/
                  git@github.com:     -> https://code.stickland.top/v1/cred/v1/git/git/github/
$ df -h /work | tail -1
overlay         108G  4.5G  104G   5% /
credential.helper=!cred-git-helper; BRIDGE_CRED_TOKEN present (value never read/copied)
```

未匿名直连 github.com；凭据只由 capability broker / credential helper 提供，未读值、未复制、未写入日志/报告/提交。未使用 `--unshallow` / `--no-filter` / `--find-object`。

## 1. 设计真相：没有独立的 `train_changes` 表

### 1.1 检索证据（改动前，针对 main）

```text
$ git grep -n train_changes main -- .
main:reports/pipeline-wiring-20261222.md:103:| Dual-write | PASS | 本 lane 不写 `changes/trains/train_changes/pipeline_events`；...
main:reports/pipeline-wiring-20261222.md:105:| Schema/tables | PASS | 未新增表/迁移/schema 版本（仅读既有 `trains` 表；`changes/trains/train_changes/pipeline_events` 结构不变）...
GIT_GREP_RC=0

$ git grep -n train_changes main -- internal cmd deploy scripts docs
GIT_GREP_SCOPE_RC=1        # 生产代码/deploy/脚本/设计文档零命中
```

那两行只是既有 lane 报告里的“本 lane 不写这些表”和“schema 不变”表述，不是表定义，也没有任何 migration、DDL、writer/reader 引用 `train_changes`。

```text
$ rg -li 'pipeline-final|e2e-speedup|e2e_speedup' --hidden -g '!.git' .
RG_RC=1                   # 仓库内没有这两份规格文本
$ git ls-remote --heads origin | grep -Ei 'pipeline-final|e2e-speedup'
                          # 无输出：远端也没有同名分支
```

**UNKNOWN 不等于 PASS**：任务书提到的 `pipeline-final` / `e2e-speedup` 规格不在本仓库、也不在远端同名分支，无法直接引用。结论只建立在仓内 source-of-truth 的代码、schema 与设计文档上；如果这两份规格在仓外另有正文，需要再审计。

### 1.2 仓内设计真相

- `internal/bridgedb/migration_20261221214736_pipeline_tables.go:9,28,49` 只建 `changes`、`trains`、`pipeline_events` 三表。
- `internal/bridgedb/schema.go:887-892`：`pipelineTablesSchemaVersion = 14`，`CurrentSchemaVersion` 指向它；迁移 id 是时间戳形式 `20261221214736_pipeline_tables`。
- `internal/bridgedb/schema_verify.go:55-89` 把三表及其索引逐项钉在 v14。
- `scripts/acceptance-next-train-20261222.py:83`：`PIPELINE_TABLES = ("changes", "trains", "pipeline_events")`。
- 关系由列表达：`changes` 是 lane 当前 change，`trains.change_id` 指向 `changes.change_id`，`pipeline_events` 是 append-only 历史并同时携带 `change_id`/`train_id`。
- 真实 writer/reader 已存在：`internal/lanelledger/pipeline.go:22` `materializePipeline` → `:66` `RecordPipelineObservation`；`:72` `ReconcilePipeline` 回读对账。`internal/bridgedb/pipeline.go:359-363` 是 writer，`:748-752` 是 reader/reconciler。
- 逃生开关：`BRIDGE_OWNER_PIPELINE=0` 只停 pipeline 投影，登记在 `docs/lifecycle-registry.md:65`。

**结论**：`train_changes` 从未是设计中的独立表；设计把 train↔change 关系并入 `trains.change_id`，把历史并入 `pipeline_events`。因此本 lane **不新造表、不新增 migration、不写 shadow-only 投影**；只补设计/登记面说明和一条关系回归测试。现有投影是真实行（见 §3 冒烟），不是 shadow-only，并且有 `BRIDGE_OWNER_PIPELINE=0` 逃生开关。

## 2. 登记面清单：registry / env / 双写 / 冲突 / schema 版本

| 面 | 结论 | 证据 |
|---|---|---|
| registry | reconciler-owner 行补明 `changes 1:1 lane, trains.change_id -> changes.change_id, pipeline_events append-only; no separate train_changes table` | `docs/lifecycle-registry.md:65`；`python3 scripts/validate-lifecycle-registry.py` → `GREEN ... rows=104 ... REGISTRY_RC=0` |
| env | 无新增 env；既有 `BRIDGE_OWNER_PIPELINE`、`BRIDGE_OWNER_MATERIALIZE`、`BRIDGE_RECONCILER_ENABLED`、`BRIDGE_LANE_SINK_MODE`、`PIPELINE_ENABLED` 均已登记 | `docs/lifecycle-registry.md:38,54-55,65,186` 等；本支未改 env 解析代码 |
| 双写面 | 生产路径只有 reconciler-owner 的 `materializePipeline`；change/train upsert 与 `pipeline_events` append 在同一事务里。没有第二个生产 writer，没有并行影子写 | `internal/lanelledger/pipeline.go:22-72`；`internal/bridgedb/pipeline.go:359-363,748-752`；冒烟 DB 计数见 §3 |
| 冲突面：merge 批 1230 | 有 1 处文本重叠：`docs/lifecycle-registry.md` 的 `disk-retention-dryrun-owner` 行。1230 已把该行改成 2026-12-28 hard expiry 并补证据，语义上应取 1230 的整行；本支的 reconciler 行映射改动与 1230 不重叠。其余本支文件不在 1230 diff 中 | `git fetch --depth=20 ...` → `origin/merge-batch-1230=614132b`；`git diff --name-status main origin/merge-batch-1230`（23 文件）；该 branch 报告点名 7800/7799/7796/7793/7798 |
| 冲突面：在飞 7801 | **UNKNOWN**：远端 249 个 head 中没有可映射到 7801 的 branch/ref，也没有 7801 的 payload 可读；不把它当 PASS | `git ls-remote --heads origin` 全量清单；merge 报告 `grep 7801` → `GREP_7801_RC=1` |
| schema 版本撞号 | 无新增 migration，`CurrentSchemaVersion=14` 不变；时间戳迁移 id 与旧整数版本分离；重复 ledger 身份有测试兜底 | `internal/bridgedb/schema.go:887-892`；`go test ./internal/bridgedb -run 'TestSchemaV13FreshAndV12Upgrade|TestTimestampMigrationIDValidation|TestLegacyDuplicateIntegerVersionRejected' -count=1` → PASS, rc=0 |

Registry 基线本来有一条既存 RED（与本支无关）：`disk-retention-dryrun-owner` 的 Expires `2026-12-29` 比 base `2026-12-21` 晚 8 天，超过 shadow 7 天上限。本支把该行的 review deadline 收紧到 `2026-12-28`（cutover target 仍是 2026-12-29），validator 转 GREEN；merge 批 1230 对同一行有更完整的独立修复，合并时以 1230 为准即可。

## 3. 冷启空库真跑冒烟 + 真行证据

```text
$ cd /work/bridge
$ bash scripts/pipeline-tables-realrows-coldstart-smoke.sh
...
fixture_work=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.Wyp3UL
db_before=ABSENT
owner_round1_rc=0
round1_count_changes=1
round1_count_trains=1
round1_count_pipeline_events=2
round2_count_changes=1
round2_count_trains=1
round2_count_pipeline_events=4
round3_count_changes=1
round3_count_trains=1
round3_count_pipeline_events=4
round4_count_changes=1
round4_count_trains=1
round4_count_pipeline_events=4
read_status_counts={'changes': 1, 'dynconc_metrics': 16, 'dynconc_state': 1, 'dynconc_ticks': 4, 'lane_bindings': 1, 'lane_events': 1, 'lane_queue': 1, 'lanes': 1, 'pipeline_events': 4, 'trains': 1}
healthcheck_rc=0
escape_command=deploy/docker/entrypoint-reconciler-owner.sh with BRIDGE_OWNER_PIPELINE=0
escape_rc=0
escape_count_lanes=1
escape_count_lane_queue=1
escape_count_lane_bindings=1
escape_count_changes=0
escape_count_trains=0
escape_count_pipeline_events=0
escape_switch=PASS
escape_healthcheck_rc=0
RESULT=PASS pipeline_tables_realrows_coldstart
SMOKE_RC=0
```

空库启动后直接查询冒烟留下的真实 DB（只读）：

```text
$ python3 - "$WORK/state/bridge.db" "$WORK/escape/state/bridge.db"  # sqlite3 read-only
main_pipeline_tables=['changes', 'pipeline_events', 'trains'] train_changes_table_count=0
main_counts={'changes': 1, 'trains': 1, 'pipeline_events': 4} trains_join_changes=1 events_join_change_train=4
escape_pipeline_tables=['changes', 'pipeline_events', 'trains'] train_changes_table_count=0
escape_counts={'changes': 0, 'trains': 0, 'pipeline_events': 0} trains_join_changes=0 events_join_change_train=0
QUERY_RC=0
```

这同时证明：空库从 ABSENT 起、真实 owner 进程写入、幂等重跑不重复 append、`trains` 能 join 到 `changes`、`pipeline_events` 能 join 到 change+train，且 `BRIDGE_OWNER_PIPELINE=0` 时 pipeline 三表为 0 而行/队列/绑定仍保留。

## 4. 整树门与测试 rc

```text
$ cd /work/bridge
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0

$ go test ./internal/bridgedb ./internal/lanelledger ./cmd/bridge -count=1
ok github.com/stickland1101/bridge/internal/bridgedb      17.781s
ok github.com/stickland1101/bridge/internal/lanelledger     5.987s
ok github.com/stickland1101/bridge/cmd/bridge             78.666s
GO_TEST_PACKAGES_RC=0

$ go test ./internal/bridgedb -run 'TestPipeline' -count=1 -v
--- PASS: TestPipelineObservationIdempotentAndImmutableHistory (0.10s)
--- PASS: TestPipelineReconcileDetectsMissingAndStateMismatch (0.09s)
--- PASS: TestPipelineSchemaHasNoSeparateTrainChangesTable (0.08s)
GO_TEST_RC=0

$ go test ./internal/bridgedb -run 'TestSchemaV13FreshAndV12Upgrade|TestTimestampMigrationIDValidation|TestLegacyDuplicateIntegerVersionRejected' -count=1 -v
--- PASS: TestLegacyDuplicateIntegerVersionRejected
--- PASS: TestTimestampMigrationIDValidation
--- PASS: TestSchemaV13FreshAndV12Upgrade (0.26s)
GO_TEST_SCHEMA_RC=0

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=104 cap=42 dead-code=7 dual-write=13 kill-switch=20 shadow=14 workaround=8
REGISTRY_RC=0
```

## 5. 全流程

### 5.1 资材 / 资源 touched

- 代码/文档：`docs/bridge-unified-db-design.md`、`docs/lifecycle-registry.md`、`internal/bridgedb/pipeline_test.go`、`reports/train-changes-wiring-20261222.md`。
- DB：只读/临时冒烟库（`/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.Wyp3UL`），未改生产 `bridge.db`，无 migration，无新表。
- 分支：只推 `fix/train-changes-wiring-20261222`；未合 main/beta，未部署。
- Lane inbox：start 一条；done 在最终 push 后发。
- 凭据：只用 helper/broker，未读取或记录值。
- 其他 worktree：只读检查，未改动。

### 5.2 缺了会怎样（failure surface）

- 若缺 `trains.change_id` 关系：train 无法归属 change，`trains JOIN changes` 为 0，验收脚本的 pipeline 表检查与对账会失败。
- 若缺 `pipeline_events`：历史不可追溯，幂等/去重与事件 join 测试失败。
- 若缺 `BRIDGE_OWNER_PIPELINE=0`：只能停整个 reconciler，无法单独回退 pipeline 投影；冒烟已验证该开关只停三张 pipeline 表。
- 若 `train_changes` 被误加：本支新增回归测试会直接失败，提示先改设计/registry 而不是默默双写。

### 5.3 债务进 PLAN

仓库里没有 `PLAN` 文件（`find` 只找到其他 plan 文档），因此债务记在这里：

1. **生产 DB 行数无法在本 lease 复核**：没有挂载部署侧的 `bridge.db`，任务书提到的 2517/5116/9 行只能用冷启冒烟和 schema/writer 证据间接支撑；下次部署/运维应在真实 DB 上跑 `sqlite3 <db> '.tables'` 和 `SELECT COUNT(*)`，确认 `train_changes` 不存在、三表行数与事件数一致。未复核前是 UNKNOWN，不是 PASS。
2. **7801 载荷未知**：远端没有可映射的 branch/ref；合并负责人应在 7801 落地后重跑冲突检查。
3. **与 merge 批 1230 的 registry 行重叠**：`disk-retention-dryrun-owner` 行需要语义合并，取 1230 的最终行，保留本支的 reconciler 行说明。
4. **`pipeline-final` / `e2e-speedup` 规格不在仓内**：若仓外确有正文，需要把相关表关系段落带进来再审计一次。
5. **checkpoint 节拍**：首个 checkpoint `8812a26` 在 `2026-12-22T04:37Z` 推送；先做只读设计审计导致未严格按“15 分钟内首个 checkpoint”的节拍，记为流程债。最终 push 在本节拍之后继续。

### 5.4 新问题

- 基线 registry 已有 RED（disk-retention shadow 8 天 > 7 天）；本支已收紧为 7 天并转 GREEN，merge 批 1230 也有同一行的更完整修复。
- 调查期间 merge 批 1230 从 `9b9a9b9` 前进到 `614132b`，早先“树与 main 相同”的观察已过期；最终冲突结论按 `614132b` 重算。
- 没有新的阻断问题。

## 6. 结论

在仓内 source-of-truth 语义下，`train_changes` 不是应存在的独立表：train↔change 关系是 `trains.change_id`，历史是 `pipeline_events`。本支补了登记面说明和关系回归测试，冷启真实行冒烟、逃生开关、整树 build/vet、相关包测试均 PASS；未新造表，未改 schema 版本，未部署。生产 DB 行数复核与 7801 载荷仍是 UNKNOWN，已列入 §5.3。

`TRAIN-CHANGES-WIRING-DONE`
