# §1.1 ACP 派发即时 cancelled 最小切片

marker: ACP-DISPATCH-CANCEL-DONE

基线: `~/workspace/tmp-spawn11-int3b/bridge`；独立副本 `~/workspace/tmp-spawn11-acpcancel/bridge`。禁 SSH、禁派 session。合并≠部署≠启用；本包未改 push-queue，未合 beta、未部署、未启用。

## 改动清单（sha256）

| 文件 | sha256 |
|---|---|
| internal/lanelledger/reconcile.go | 152310e75736800dee1dcc157b9ee73c4e55faae088294d7ee1634eba771ac5f |
| internal/lanelledger/spawn_acpcancel_test.go（新） | bbfc905ee3ed45a244c045361c7983b82c37c43b2d16b5d3b4013b499b7bc689 |
| internal/lanelledger/interrupt_s2_test.go（仅 dispatch_id 期望加 :g1） | baf521d3e3a281baaef6bdf29f8260c4d3e87313891040ba971d044d921d87cc |
| internal/lanelledger/spawn_promptonly_test.go（仅 dispatch_id 期望加 :g1） | aaaad4b5b07b794fc57f96eae25fd00cb228b53c6b9f14369f5805b0fd5fe13f |

注: 任务书限定只动 reconcile.go + 新测试；dispatch_id 带代际 g<n> 后两个既有测试的精确字符串期望必然失效，故最小同步其期望（各 1-2 处 :g1），无其他扩散。legacy dispatch_id（无 :g 后缀）解析为 g1，已重排 session 不会重复入队。

## 实现

A) 结构化 error_code allowlist 精确匹配（task_error_code/error_code/FailureClass，-/空格归一 _）: coldstart_timeout、spawn_budget_exhausted、agent_probe_failed、checkout_not_ready、capability_unavailable、spawn_candidate_unavailable、no_available_backend、all_backends_unavailable、deferred_bind_failed、adapter_start_failed、connect_failed、backend_unavailable + 现有 needle 码（dispatch_repo_probe_failed、repo_probe_failed、spawn_cancelled、spawn_no_ext、queue_exhausted、prompt_only）。子串表保留兜底；自由文本仅提及码名不命中。裸 cancelled 不单独命中，但 cancelled + 有界 prompt-only 扫描无 agent 输出命中（现码此前要求先命中 needle 才扫描，此路为新增武装，判定仍靠扫描 verdict；有 agent 输出的 operator cancel 守住 terminal）。

B) 代际+退避: dispatch_id=`spawn-cancelled-requeue:<lane>:g<n>`，evidence 记 generation/streak/backoff_ms/not_before_ms。EnqueueLane 已支持 NotBeforeMS（bridgedb LaneEnqueueInput.NotBeforeMS → lane_queue.not_before_at，claim 过滤 not_before_at<=now），无需加字段。退避 g1=30s、g2=60s、g3+=180s 封顶。幂等: 当前代 ticket queued/granted/dispatched 或缺失/已消费不重复入队；仅 successor ticket 自身终局 cancelled/failed/abandoned/dead/expired（且 last_error 非 operator）才进下一代；上限对齐 MaxAttempts=5（lanequeue.DefaultMaxAttempts），超限停并写 evidence `spawn_cancelled_requeue_exhausted` + event 同名可见行（只写一次）。

C) 连串处置: 每轮 reconcile 按开始时间算尾部连串 spawn-cancelled（与 spawn canary ConsecutiveSpawnCancelled 同口径；裸 cancelled 须 prompt-only verdict，有 agent 输出断串）。连串≥3 时重排退避升一档（30→60、60→180、180 封顶），写 evidence streak + event `spawn_cancelled_streak` 处置行。

## 红→绿

fail-first: 新测试先行，红 rc=1（4 测全红: coldstart_timeout 不识别、终局 terminal 不重排、裸 cancelled prompt-only 判 live、三连不重排）。

绿（go=tmp-capsfix/go，flock go-gate 双锁任一，缓存全在副本父目录）:
- 新测 4/4 PASS rc=0: allowlist 全码+裸 cancelled/未知码/自由文本提及反例；coldstart_timeout 终局重排 g1 NotBefore=now+30s+幂等二轮不重复；裸 cancelled+prompt-only 重排、operator 有 agent 输出不重排；三连 NotBefore 升档 60s+streak evidence/event、代际 g2..g5 递增 180s 封顶、g6 超限停+可见行只写一次。
- vet ./internal/lanelledger/ rc=0。
- 定向 -run 'TestSpawn|TestInterrupt|TestReconcile' rc=0；全包 ./internal/lanelledger/ rc=0（11.260s）。

## S3 合 beta 回读判据

合 beta 后回读: beta head ancestry 含本包提交、beta 树内上述 4 文件 sha256 与本清单一致、定向测试在 beta 树复跑绿；未回读不算 S3。合并≠部署≠启用。

## S7 真行判据

部署+启用后: 连续 3 个 probe session 均有 external_id、转录双快照字节增长、正常结算，且零即时 cancelled（≤30s cancelled/external=null/无 agent 输出为 0）；重排 ticket 可见 g<n> dispatch_id 与 not_before_at 退避行。任一 probe 即时 cancelled 则 S7 不成立、回查 error_code 是否在 allowlist 外。

## 总门 20 双口径

最近 20 session 窗口双口径同时满足才算过门: (1) spawn canary ConsecutiveSpawnCancelled=0；(2) 即时 cancelled 计数=0 且 external+双快照字节增长口径无 prompt-only 终局。单口径绿不算过门。
