SPAWN-PROMPTONLY-NONEEDLE-DONE
# C2: prompt-only 转录证据本身触发 successor（去 error 文本针依赖）

基线：tmp-spawn11-merged/bridge overlay C3 pkg（reconcile.go 流式扫描+verdict cache）后改分类；未动入队点（C1 路）。

## 改动
- `internal/lanelledger/reconcile.go` 两处去针：
  1. 转录扫描触发（原约555行）：`StateAbandoned`+有转录即扫描，不再要求 `spawnCancellationEvidence` 针命中；重复扫描由 C3 verdict cache 有界。
  2. 分类分支（原约643行）：terminal abandoned+hasTranscript+promptOnly 即 `spawn_no_ext`，不再要求针；reason summary 为空时回退 LastError/FailureClass/"no error text"。
- `internal/lanelledger/spawn_promptonly_noneedle_test.go` 新增 fail-first 矩阵：无针（LastError="cancelled"）prompt-only 补派带 metadata prompt_ref；空 error prompt-only 补派带原票 fallback prompt_ref；通用 cancelled+agent 输出不补派。二轮幂等（successor count=1）。

## 反例守卫
- operator cancel+agent 输出：promptOnly=false，仍 terminal（既有 TestSpawnOperatorCancelledWithAgentOutputNotRequeued PASS，含 error 顺带提 queue_exhausted 的强反例）。
- 通用 cancelled 无 prompt-only：不补派（新矩阵 lane-generic-agent）。
- 政策注记：operator cancel+prompt-only（零 agent 输出）按本交付口径会补派——转录证据决定性；如需 operator 否决须另行裁决加排除。

## 红→绿
- 红 rc=1：`lane-noneedle class="terminal" tickets=0 reason="terminal state" want spawn_no_ext/1`
- 绿 rc=0：TestSpawnPromptOnly* + TestSpawnOperator* 共 6 PASS（NoNeedle/LargeTranscriptStream/LargeCancelledRequeued/LargeAgentOutputGzNotRequeued/CancelledRequeuedWithPromptRef/OperatorCancelledWithAgentOutputNotRequeued），ok 15.798s
- `go vet ./internal/lanelledger/` rc=0。go 闸 flock 双锁、缓存副本内。

## 指标差值
- 分类覆盖形态：修复前 prompt-only 补派仅 error 带针形态（1 类）；修复后 +无针通用 cancelled、+空 error（共 3 类正例形态），反例 2 类仍不补派。
- frames/eth/增速：UNKNOWN（未部署，未测；合并≠部署≠启用）。

## 登记面
无新表/新 flag/schema；kill switch BRIDGE_SPAWN_CANCELLED_REQUEUE 不变；入队点未动。
