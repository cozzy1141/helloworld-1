# Lane interrupt root-fix S1 结算（已结算待合）

- lane: `fix/lane-interrupt-s1-20261222`
- marker: `LANE-INTERRUPT-S1-DONE`
- 仓库: `bridge`
- 隔离目录: `/work/bridge-interrupt-s1-1cab4bc9`
- 状态: 已结算待合（仅合并后算完成）
- 规格依据: PLAN `70,7908`，S0 调查报告 `docs/investigations/20261222/lane-interrupt-rootfix.md`（审计 B-，对应 `7915`），以及冻结的失败夹具验收脚本 `scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py`。冻结期内未新增新设计，只落地已有契约。

## 登记面清单

### 代码面

| 模块/文件 | 登记面变更 |
| --- | --- |
| `internal/lanequeue/settle.go` | transcript 尾部证据补齐 `toolName/error/status`；`TailEvidence` 增加 `StopError/StopStatus/GatewayInterrupted/RepeatedToolCalls/RepeatedTool`；新增 gateway 429/504 与重复工具调用证据判定 |
| `internal/lanelledger/reconcile.go` | 7 类中断分类：`spawn_no_ext`、`silent_length`、`repetition`、`stall_zombie`、`lease_migration_terminal`、`gateway_504_429`、`oversize`（默认阈值 10MiB）；停止类 disposition 落库与事件登记；`spawn_no_ext` 自动 requeue；`ReconcileRow` 增加 `disposition/disposition_at_ms/requeued`；分类统计补入新类 |
| `internal/lanelledger/store.go` | 修复 `touchLane` 浅拷贝导致仅改 `evidence` 的写事务被误判为 no-op 的缺陷（写前深拷贝 `before` 的 metadata/evidence） |
| `internal/lanelledger/claim.go` | 新增 lane-level `ClaimLane`：原子写 `claim_owner/claim_token/claim_epoch/claim_active`，同 owner 幂等 200，异 owner/终态冲突 HTTP 等价 409 |
| `internal/lanelledger/types.go` | `Snapshot` 增加 `InterruptReconciliation` 与 `DispositionLatency` 读模型字段 |
| `internal/lanelledger/eval.go` | `Snapshot` 由统一账本同口径派生 `interrupt_reconciliation`（candidates/live/interrupted/interrupt_rate/disposition_latency_ms/reconciled） |
| `cmd/bridge/lanelledger.go` | 新增 `lane-ledger claim <lane_id> -owner OWNER [-json]` 子命令与 `-owner` flag |
| `internal/dash/lane_ledger.go` | 复用统一账本读模型，`GET /api/lane-ledger` 自动返回 `interrupt_reconciliation`，未另起第二套口径 |

### 数据与接口面

- 统一 DB `bridge.db`（单一事实源）：
  - `lanes.evidence_json` 记录 `reconcile_class/reconcile_reason/reconcile_at_ms` 与停止类 `disposition/disposition_class/disposition_at_ms`、claim fence 字段。
  - `lane_events` 追加 `kind='disposition'`，payload 包含 `action`（及 `disposition`/`class`/`disposition_at_ms`）。
  - `lane_queue`：`spawn_no_ext` 幂等补 `state='queued'` 行。
- CLI：`bridge lane-ledger claim`，返回值包含数字 `http_status`（200/409）、`status`、`claim_token`、`epoch`。
- HTTP：`GET /api/lane-ledger` 新增 `interrupt_reconciliation`；空账本仍为 200 空态。
- 未修改验收脚本及冻结断言，未引入第二套状态库或进程外锁。

### 测试面

- 更新 `internal/lanelledger/reconcile_test.go` 既有夹具期望为新类名（`stall_zombie`、`spawn_no_ext`）。
- 新增 `internal/lanequeue/interrupt_evidence_test.go`。
- 新增 `internal/lanelledger/interrupt_s1_test.go`。
- `internal/dash/lane_ledger_test.go` 补齐 `interrupt_reconciliation` 字段断言。

## 相关测试

```bash
go test ./internal/lanequeue ./internal/lanelledger -count=1
# ok github.com/stickland1101/bridge/internal/lanequeue 34.568s
# ok github.com/stickland1101/bridge/internal/lanelledger 17.661s
# rc=0

go test ./internal/dash -run TestLaneLedgerAPIEmptyAndPopulated -count=1 -v
# --- PASS: TestLaneLedgerAPIEmptyAndPopulated (0.63s)
# PASS
# rc=0
```

失败夹具验收（最终二进制）：

```bash
go build -o /tmp/lane-interrupt-s1-1cab4bc9/bridge ./cmd/bridge
python3 scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py \
  --bin /tmp/lane-interrupt-s1-1cab4bc9/bridge --keep-tmp
```

脱敏结果原文（rc=0）：

```text
== prepare sanitized fixtures ==
== register fixture lanes ==
== reconcile-lanes ==
PASS  class.spawn_no_ext                         lane=lane-spawn-no-ext class=spawn_no_ext
PASS  class.silent_length                        lane=lane-silent-length class=silent_length
PASS  class.repetition                           lane=lane-repetition class=repetition
PASS  class.stall_zombie                         lane=lane-stall-zombie class=stall_zombie
PASS  class.lease_migration_terminal             lane=lane-lease-migration class=lease_migration_terminal
PASS  class.gateway_504_429                      lane=lane-gateway class=gateway_504_429
PASS  class.oversize                             lane=lane-oversize class=oversize
PASS  disposition.silent_length                  lane=lane-silent-length action=resume events=1 at=1797945659616
PASS  disposition.repetition                     lane=lane-repetition action=split_race events=1 at=1797945659616
PASS  disposition.stall_zombie                   lane=lane-stall-zombie action=abandon events=1 at=1797945659616
PASS  requeue.spawn_no_ext                       lane_queue queued rows=1 first=('lq-42b450f1-5225-415e-9284-27ae0c984420', 'queued', 0)
PASS  claim.first                                http_status=200 token_present=True
PASS  claim.second_409                           http_status=409 error=lane_already_claimed
== dash /api/lane-ledger reconciliation ==
PASS  dash.candidates                            expected=9 got=9
PASS  dash.live                                  expected=1 got=1
PASS  dash.interrupted                           expected=7 got=7
PASS  dash.interrupt_rate                        expected~=0.7778 got=0.7777777777777778
PASS  dash.disposition_latency                   expected count=7 with p50/p95/max>=0 got={'count': 7, 'p50': 0, 'p95': 7200483, 'max': 7200483}
PASS  dash.reconciled                            expected=true got=True
SUMMARY pass=19 fail=0 overall=PASS rc=0
```

## 快速验证

使用真实编译的 `bridge` 二进制（非仅 unit/build），在隔离临时状态上真实启动 CLI 与 dash 关键路径：

1. 模块：`internal/lanequeue` + `internal/lanelledger` + `cmd/bridge` + `internal/dash`
   - 确切命令：
     ```bash
     python3 scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py \
       --bin /tmp/lane-interrupt-s1-1cab4bc9/bridge --keep-tmp
     ```
   - 关键路径：真实调用 `bridge lane-ledger register`、`bridge lane-ledger scan`、`bridge lane-ledger reconcile-lanes -json`、真实启动 `bridge dash` 并请求 `GET /api/lane-ledger`。
   - 脱敏结果原文：见上方验收输出（`SUMMARY pass=19 fail=0 overall=PASS rc=0`）。
   - rc=0。

2. 模块：`cmd/bridge` + `internal/lanelledger` claim/读模型（对验收保留的隔离 DB 直接执行真实 CLI）
   - 确切命令：
     ```bash
     BIN=/tmp/lane-interrupt-s1-1cab4bc9/bridge
     DB=/tmp/.pi/agent/sessions/tmp/lane-interrupt-s0-g4_czwiz/bridge.db
     "$BIN" lane-ledger claim -db "$DB" -lane-id lane-claim -owner smoke-owner-C -json
     "$BIN" lane-ledger show -db "$DB" lane-silent-length -json
     "$BIN" lane-ledger snapshot -db "$DB" -json
     ```
   - 脱敏结果原文（摘取关键输出）：
     ```json
     {"http_status":409,"status":"conflict","lane_id":"lane-claim","owner":"smoke-owner-C","claimed_by":"owner-A","error":"lane_already_claimed"}
     {"lane_id":"lane-silent-length","state":"stalled","failure_class":"silent_length","reconcile_class":"silent_length","disposition":"resume","disposition_at_ms":1797945659616}
     {"candidates":9,"live":1,"interrupted":7,"interrupt_rate":0.7777777777777778,"disposition_latency_ms":{"count":7,"p50":0,"p95":7200483,"max":7200483},"reconciled":true}
     ```
   - rc=0（三条命令均为 0；409 通过 JSON `http_status` 表达）。

说明：所有验证使用隔离临时 DB/transcript/inbox，不触碰生产或共享状态，未输出凭据。

## 新问题

无（未决新问题为零）。实现过程中发现既有 `touchLane` 浅拷贝导致“仅修改 evidence 的写事务”被误判 no-op 的缺陷，已在本 lane 内修复并补单测；无阻塞、无需额外 executor 后续动作。
