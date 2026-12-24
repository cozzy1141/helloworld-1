SPAWN-CANARY-WIRING-DONE
# C5 successor：spawn canary 接线口径五项（2026-12-25）

基线 c5 副本（pkg sha 19bf87a0），独立副本 tmp-spawn11-c5b。合并≠部署≠启用；未 SSH、未派 session。

1. writer opt-in：`DisableSpawnCanaryProbe`（默认开）→ `MaterializeSpawnCanary`（默认关，仿 Materialize 三件套）；reconciler-owner `-materialize-spawn-canary` 默认开（env `BRIDGE_OWNER_SPAWN_CANARY=0` 逃生）；CLI reconcile-lanes/--watch 不设 opt-in，不竞写。env `BRIDGE_SPAWN_CANARY_PROBE=off` kill switch 保留。
2. prompt-only 分母：三态扫描 `transcriptPromptOnlyChecked`（agent 输出 positively observed=checked/false；oversize/不可读/空=UNKNOWN）；行/样本带 `PromptOnlyChecked`；probe 存 `prompt_only_checked_count`/`prompt_only_unknown_count`，rate=prompt_only/checked，checked=0 时 rate=nil UNKNOWN（不写 rate 维度，reader 回 nil）。
3. pending_excluded：未成熟（<DefaultSpawnAfter）queued/dispatching 样本记 `pending_excluded_count`，不进 external 分母也不进分子；old queued 仍 mature 计数。`pending_count` 同值保留兼容。
4. partial：dispatch_ledger 源不可用（sync error）或 lane List 截断（≥5000）→ probe `partial=true`+`partial_reason`（labels 持久化，reader 回读），计数保留但不得读作完整窗判定。
5. writer 不变式：`validateSpawnCanary`——Known=true 任一必填计数/window/external_rate 为 nil 拒绝（ErrInvalid，不 clobber 旧行）；计数对账（mature+pending_excluded=n、checked+unknown=n、prompt_only≤checked）；rate 与计数一致，checked=0 时 rate 必须 nil、checked>0 时必须非 nil。旧行缺新维度 reader 读 UNKNOWN（pre-wiring row）。

fail-first：新测试 spawn_canary_wiring_test.go 六例先红 rc=1（新字段 undefined）→绿。指标差值（fixture）：prompt_only_rate 1/6=0.167→1/4=0.25（checked 分母）；external_rate 含 immature dispatching 时 3/3=1.0→2/3=0.667（pending_excluded 出分子分母）；frames/eth 无（本地计数口径，无现网流量样本，UNKNOWN 不填 0）。

测试：go 闸 flock 双锁，缓存副本内。
- 红：`go test ./internal/lanelledger/ -run TestSpawnCanaryWriterOptIn|...` rc=1
- 绿：`-run TestSpawnCanary|TestReconcileWritesSpawnCanary|TestSpawnPromptOnly|TestSpawnOperator` 17 PASS rc=0，ok 10.511s
- vet：`go vet ./internal/lanelledger/ ./cmd/bridge/` rc=0；gofmt 干净

登记面：无新表/迁移（metrics_samples 新维度 checked/unknown/pending_excluded/partial）；新 env BRIDGE_OWNER_SPAWN_CANARY；shadow/双写无。未闭环：部署后 owner tick 真行（known/checked/partial 维度出现）、CLI --watch 不写现网核、20 路零 cancelled 判定读 partial=false 窗。
