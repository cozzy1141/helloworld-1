SPAWN-PROMPTREF-EMPTY-DONE

# successor 票 prompt_ref 三级皆空时不入队、记可见行（2026-12-25，本地实现）

## 问题

`lanePromptRef()` 三级解析（lane Metadata → lane Evidence → lane_queue 最新非空
prompt_ref）全空时，两处 successor 入队点仍无条件 `EnqueueLane`，造出的空
prompt_ref 票会被下游 dispatch sink 拒（sink 要求 prompt/prompt_ref），等于
静默丢任务且多一张死票。

## 改动（只动 requeue 入队点，未动分类器/转录扫描）

- `internal/lanelledger/reconcile.go`
  - `requeueSpawnNoExt`：queued 检查之后、`lanePromptRef` 取值后判空；
    空 → 记可见行、返回 `(false, nil)`，`row.Requeued=false`，不进 Errors。
  - `requeueSpawnCancelled`：kill switch（`BRIDGE_SPAWN_CANCELLED_REQUEUE`）
    与已入队 marker 检查之后判空，同上。故意不写 `spawn_cancelled_requeue`
    marker，prompt_ref 后到时下一轮仍能正常入队。
  - 新 helper `recordSpawnRequeueSkipped`（置于 `requeueSpawnCancelled` 之后，
    避开 C3 转录扫描段）：仿 `persistDisposition` 的 touchLane+AppendLaneEvent
    模式写可见行，不扩 disposition 映射，class 仍为 `spawn_no_ext`。
  - 有 prompt_ref 的路径逐字不变。
- `internal/lanelledger/spawn_promptref_empty_test.go`（新增）：两条路径各一
  用例，含反例与恢复轮（见下）。
- `internal/lanelledger/interrupt_s1_test.go` /
  `interrupt_s2_test.go` / `interrupt_s0_r2_test.go`：现存夹具 `lane-spawn` /
  `lane-spawn-cancelled` / `lane-requeue-loop`
  原为三级皆空却断言入队，给 Register 加 Metadata prompt_ref
  转正例（未放宽守卫）。

基线说明：独立副本 `~/workspace/tmp-spawn11-c1/bridge` 由
`tmp-spawn11-merged/bridge` 复制后 overlay C3 包（清单：
`internal/lanelledger/reconcile.go`、
`internal/lanelledger/spawn_promptonly_stream_test.go`、
`reports/transcript-promptonly-stream-20261224.md`，仓内相对路径无前缀）。
merged 树 tasks.go 的 beta overlay 是本地编译基线，未当差异报。本包的
reconcile.go 因此已含 C3 改动，合并时按整文件取用或与 C2/C3 对账。

## 登记面（可见行，不静默丢）

- lane Evidence：`spawn_requeue_skipped=prompt_ref_missing` +
  `spawn_requeue_skipped_at_ms`。
- `lane_events` 一行：`kind=requeue_skipped`，`source=reconciler`，
  reason=`prompt_ref_missing: successor ticket not enqueued (prompt_ref empty in metadata/evidence/lane_queue)`，
  payload=`{"class":"spawn_no_ext","reason":"prompt_ref_missing","detail":<截断200>,"skipped_at_ms":...}`。
- 未用 lane_inbox（调查路结论：inbox kind 只有 start/milestone/done/blocked，
  且为 session 自报通道；reconciler 决策走 evidence+lane_events）。
- 去重只去可见行、不锁入队：evidence 键已存在则跳过重复写（reconcile 每分钟
  一轮，第二轮仍恰一行、零票）；prompt_ref 后补上，下一轮正常入队 1 票
  （用例第三轮已证）。恢复后 evidence 历史标记保留（带时间戳），
  `spawn_cancelled_requeue`/queued 票为后续状态真相。

## fail-first 红/绿

- 红（改码前，`~/workspace/tmp-spawn11-c1/red.log`，rc=1）：两新用例均 FAIL，
  空 prompt_ref 的 prompt-only cancelled session 与非终态 spawn_no_ext
  session 均 `requeued=true`。
- 绿（改码后，`~/workspace/tmp-spawn11-c1/green.log`，rc=0）：
  `go vet ./internal/lanelledger/` 通过；
  `go test ./internal/lanelledger/ -run 'TestSpawnPromptOnly|TestSpawnOperator|TestInterruptS2|TestInterruptS1Disposition|TestSpawnNoExtEmptyPromptRefNotEnqueued' -count=1 -v`
  11/11 PASS（含 C3 stream 三例、promptonly 正例、operator 反例、
  interrupt_s1/s2 修正夹具、两新用例）。gofmt 干净（interrupt_s2 一处对齐
  空白在绿跑后修正，纯空白未重跑）。
- 补漏绿（`~/workspace/tmp-spawn11-c1/green2.log`，rc=0）：包清单 6 文件（原 5 + `internal/lanelledger/interrupt_s0_r2_test.go`）；`go vet ./internal/lanelledger/` 通过，`go test ./internal/lanelledger/ -run 'TestSpawnPromptRef|TestSpawnNoExtEmptyPromptRef|TestSpawnPromptOnly|TestSpawnOperator|TestInterrupt' -count=1 -v` 15/15 顶层 PASS（另 8 子用例 PASS），含 `TestInterruptS0R2QueueMirrorDoesNotDemoteRequeuedLane`。
- 所有 go 命令经双锁 go-gate（flock 任一锁、CMD 只跑一次），
  GOCACHE/GOPATH/GOTMPDIR 在 `~/workspace/tmp-spawn11-c1/` 内。

## 指标差值（夹具口径）

两用例合计 4 个 session（2 个三级皆空、2 个带 prompt_ref 反例）：

| 指标 | 改前 | 改后（首轮） |
|---|---|---|
| successor 票总数 | 4 | 2 |
| 其中空 prompt_ref 死票 | 2（2/4=50%） | 0（0/2） |
| 入队票可派率 | 2/4=50% | 2/2=100% |
| 空 prompt_ref 可见登记 | 0 行（静默） | evidence 标记 2 + lane_events requeue_skipped 2 |
| 第二轮重复登记 | — | 0（仍各 1 行） |
| 补 prompt_ref 后恢复入队 | — | 1 票（cancelled 路径第三轮实证） |

frames/eth：无数据源，UNKNOWN（不填 0）。

## 未闭环

- 合并 ≠ 部署 ≠ 启用：本包仅本地实现+定向测试，未合并、未部署、未真行验收。
- schedule/sink cutover 未拍板：本守卫只保证不再造空 prompt_ref 死票；
  被记 `prompt_ref_missing` 的 session 仍需有人补 prompt_ref（或上游修复
  prompt_ref 注入）才会恢复派发，无自动恢复来源。
- 全包测试未跑（只跑 vet + 上述定向集）；合并前建议整包
  `go test ./internal/lanelledger/` 一次。
- C2 路同改 reconcile.go 分类段：本包只动两入队点与文件尾部 helper，
  合并时与 C2/C3 三方对账 reconcile.go。
