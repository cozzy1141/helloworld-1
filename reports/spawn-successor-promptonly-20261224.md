SPAWN-SUCCESSOR-PROMPTONLY-DONE

# PLAN §1.1 A 路：prompt-only cancelled successor 补派（8554–8563 形态）

本地副本 `~/workspace/tmp-spawn11-a/bridge`（cp -a 自 tmp-capsfix），未 SSH、未派 session、未 push/merge。未碰 failureclass*。

## 根因（与审计一致，另补一处）

1. `classifyLaneWithPrev` 终局 spawn 分支要求 `!hasTranscript && ExternalID=="" && size==0`，有 external+转录的 prompt-only cancelled 落 terminal，不 requeue。
2. 证据针表无 `queue_exhausted`/prompt-only。
3. 两处 `EnqueueLane` 不传 PromptRef，sink 硬要求 prompt/prompt_ref，票派不出去。
4. 补：首轮 reconcile 时转录字节增长分支（`size>prevBytes` → live）还会遮住终局 cancelled 一轮；新分支置于 growth 分支之前。
5. 纠正审计一处：`Lane` 结构体无 `PromptRef` 字段（types.go:181 是 `QueueEntry.PromptRef`）。真实来源：SyncQueue 把票 prompt_ref 镜像进 lane Metadata["prompt_ref"]（store.go:610），原 lane_queue 票为兜底。故实现 `lanePromptRef()` 三级解析：Metadata → Evidence → lane_queue 最新非空 prompt_ref。

## 改动（仅 2 文件）

- `internal/lanelledger/reconcile.go`
  - 证据针新增 `queue_exhausted`/`queue exhausted`/`排队耗尽`/`prompt-only`/`prompt_only`/`prompt only`（通用 cancelled 故意不匹配，operator cancel 不误触发）。
  - `transcriptPromptOnly(path)`：有界扫描（8MiB，支持 .gz），无 agent_message_chunk/agent_thought_chunk/tool_call/tool_call_update 才算 prompt-only；超限/不可读=UNKNOWN 返回 false，绝不凭缺证据补派。仅对 abandoned+有取消证据的 lane 扫描，避免每轮全扫。
  - `classifyLaneFull(..., promptOnly, ...)` 新分支：terminal abandoned + 有转录 + promptOnly + 取消证据 → `spawn_no_ext`，走现成 `requeueSpawnCancelled` 幂等路径（确定性 dispatch_id + evidence marker + kill switch `BRIDGE_SPAWN_CANCELLED_REQUEUE=off` 不变）。旧 `classifyLaneWithPrev` 保留为 wrapper（promptOnly=false），既有调用/测试不变。
  - 两处 `EnqueueLane`（requeueSpawnNoExt、requeueSpawnCancelled）补 `PromptRef: lanePromptRef(...)`，payload_json 同步带 `prompt_ref`。
- `internal/lanelledger/spawn_promptonly_test.go`（新增）
  - `TestSpawnPromptOnlyCancelledRequeuedWithPromptRef`：两条 lane（Metadata 带 prompt_ref / 仅原 cancelled 票带 prompt_ref）均断言 class=spawn_no_ext、Requeued=true、successor 票 prompt_ref 非空且正确、state=queued；二轮 reconcile 不重复入队。
  - `TestSpawnOperatorCancelledWithAgentOutputNotRequeued`：operator cancel 且有 agent 输出（error 文本甚至含 queue_exhausted）→ terminal、零票。

## fail-first 红 / 绿（日志在 ~/workspace/tmp-spawn11-a/logs/）

红 `fail-first-red.log` rc=1：
```
spawn_promptonly_test.go:100: lane-8554 row class="live" requeued=false reason="transcript bytes 138->139 (growth overrides DB status)" want spawn_no_ext/true
--- FAIL: TestSpawnPromptOnlyCancelledRequeuedWithPromptRef (2.20s)
--- PASS: TestSpawnOperatorCancelledWithAgentOutputNotRequeued (5.38s)
```
（注：首跑因 /tmp tmpfs 满 vet.cfg 写失败，改 GOTMPDIR/TMPDIR 指本目录 + -vet=off 重跑得上行行为红；vet 单独跑。）

绿 `green-final.log` rc=0：TestInterruptS2 三例 + TestSpawn 两例全 PASS（5.394s）。
全包 `full-package.log`：`go test -vet=off ./internal/lanelledger/ -count=1` → ok 79.215s，test_rc=0。
`vet.log`：`go vet ./internal/lanelledger/` vet_rc=0。
冒烟 `smoke-interrupt.log`：`-run 'TestInterrupt|TestSpawn' -v` 10 例全 PASS，smoke_rc=0（原文见日志）。

环境：go1.27.5（tmp-capsfix/go），GOCACHE/GOPATH/GOTMPDIR 在 tmp-spawn11-a 下，GOMODCACHE 复用 tmp-capsfix，GOPROXY=off，GOFLAGS=-p=2。

## 登记面清单（合并时核对）

- 分类：`spawn_no_ext`（failure 同名），counts 走既有 deriveCountsFromRows 的 no_external/abnormal，无新 class 名。
- 票：dispatch_id `spawn-cancelled-requeue:<lane_id>`（既有幂等键），lane_queue.prompt_ref + payload_json.prompt_ref。
- lane evidence：既有 `spawn_cancelled_requeue`/`_ticket_id`/`_at_ms` marker + requeue event，未新增字段。
- kill switch：`BRIDGE_SPAWN_CANCELLED_REQUEUE=off|0|false|no` 仍可关停补派（分类仍报 spawn_no_ext、Requeued=false，既有 S2 测试覆盖）。
- 无 schema 变更、无新表、无新 flag。

## 未闭环（不假装闭环，须主会话拍板/合并后实测）

1. schedule/sink cutover：successor 票入 lane_queue 后由谁消费派发（scheduler Schedule 选项是否在 resident reconciler 打开、sink 是否切到新票流）本路未验，UNKNOWN。合并后须真行验收：造/等一条 prompt-only cancelled → 票 queued 且 prompt_ref 非空 → 被 claim 派发 → 新 external 产生。
2. prompt_ref 三级解析都为空时票仍入队但 sink 会拒（prompt or prompt_ref required）；是否改为无 prompt_ref 时不入队+报 UNKNOWN 待拍板，本路保持既有入队行为只补传值。
3. 8554–8563 存量 lane 的 LastError/Evidence 是否真含 queue_exhausted/prompt-only 针未实测（无控制面访问）；若存量文本不含针，仍落 terminal——合并后须抽查存量文本，必要时补针或以 tail stopReason=cancelled+promptOnly 为据（本路故意未用该据，防 operator 误补派）。
4. 转录 >8MiB 的 prompt-only（大任务书回显）返回 UNKNOWN 不补派，属保守取舍，待实测数据再调。
