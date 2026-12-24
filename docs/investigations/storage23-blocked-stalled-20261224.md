# storage §2.3 blocked→stalled 状态机根治（2026-12-24）

## 现象与根因
生产 lane_events illegal_transition 1,518,573 行、约 390 行/min 在涨，207 个 session 卡 blocked。
根因：`classifyLaneWithPrev` 对一切非终态 quiet/stopped session（repetition / silent_length /
stall_zombie 两档）无条件 wantState=stalled；blocked→stalled 不在 transitions 表（types.go），
reconcile 每轮 Register 被拒，register 与 reconcile 各记一行 illegal_transition（双记，
fail-first 夹具 5 session 一轮 rows=5/repeats=10 实证）。db-events 聚合包只把同
(session,kind,from,to) 折成一行 repeat_count，不解状态机：repeat_count 仍每轮涨、207 永无终态。

## 二选一裁决：停重试 + 终态处置（不合法化 blocked→stalled）
- blocked 是显式失败/人工状态（queue failed/expired、inbox blocked），语义强于 stalled
  （running 但 quiet），且可经 blocked→running 恢复。合法化是降级：抹掉 blocked 原因、
  207 挪到非终态 stalled 继续无限挂（disposition=abandon 只落 evidence、从不执行），
  不满足终态判据。
- 停重试+终态：blocked quiet < ZombieAfter（默认 90m，既有 stall_zombie abandon 阈值）
  保持 blocked、不请求任何转换（class/disposition 照旧落盘）；quiet ≥ ZombieAfter 直达
  abandoned（blocked→abandoned 本就合法，终态），与 disposition=abandon 一致。
  207 个生产 session 已卡数十小时，部署后首轮 reconcile 全部进终态。

## 改动（3 文件，零 schema 变更）
1. `internal/lanelledger/reconcile.go`：新增 `stalledWantState(state, stopped, opts)`，
   四个 stalled want 点（repetition/silent_length/stall_zombie×2）统一走它：
   非 blocked→stalled（不变）；blocked+≥zombie→abandoned；blocked+<zombie→""（停重试）。
2. `internal/lanelledger/store.go`：register 守卫（与既有 queued 降级守卫同处）——
   blocked 收到 stalled hint（queue mirror "unknown"、滞后 reconciler、任意调用方）
   静默忽略而非拒绝记行；人工显式移动走 blocked→running/settled/abandoned 不受影响。
   注意 SetState(blocked→stalled) 由此变 no-op（与 queued 守卫同语义）。
3. `internal/lanelledger/blocked_stalled_rootfix_test.go`：冻结验收 4 测试。

同 session 同转换只记一行/聚合：沿用 db-events 包 aggregate upsert（本包不改 events.go/schema），
PASS_TO_PASS 夹具 settled→running×7 → rows=1/repeat=7 实证；blocked 路径则直接零行。

## 验收（fail-first 红→绿，go 经 tmp-go-gate 双槽闸，-p=1 -parallel=1）
- 红 RC=1：老 blocked 一轮 rows=5/repeats=10；年轻 blocked rows=1/repeats=2；
  register hint 报 invalid transition；PASS_TO_PASS 预绿。
- 绿 RC=0：新 4 测试 + aggregate/interrupt/state-machine 相关全 PASS（10.5s）；
  全包 lanelledger ok 16.4s；go vet RC=0。

## S7 判据（部署后真行验收，非本包自证）
1. 增速=0：部署后 ≥2 个 reconcile 周期，lane_events illegal_transition
   COUNT(*) 与 SUM(repeat_count) 双快照不变（聚合包先行时看 repeat_count；
   本包单独先行时看 COUNT(*) 不涨）。
2. 207 有终态：原 207 个 blocked session 首轮后 state=abandoned（quiet≥90m 者），
   evidence.disposition=abandon；若有个别 quiet<90m（近期仍有活动）保持 blocked 属预期，
   须逐个列名+quiet 时长，90m 后复查进终态，不得静默留在 blocked。
3. 无回归：running quiet 仍→stalled；blocked 有 transcript 增长仍→running（live 分支在前）。

## 冲突面 / 与 db-events 包关系
- 基线：tmp-storage-db-events/bridge 副本（已含 db-events 聚合包改动），独立副本
  tmp-storage23-fix/bridge。集成时以文件 sha 对齐（基线 head 不可考，同 db-events 包口径）。
- 本包文件与 db-events 包文件清单零重叠（db-events: events.go/bridgedb×5/credevents×3/
  events_aggregate_test.go/docs；本包: reconcile.go/store.go/新测试/docs），可任意顺序合入。
- schema 关系：本包零 schema 变更、不依赖聚合列（repeat_count 等）；两包独立可部署，
  合并部署时 S7 判据 1 按 repeat_count 口径。单独部署本包即止血增速，存量 1.5M 行
  仍需 db-events 迁移聚合回收。
- 已知残留（非本包范围）：reconcile 对其它非法转换仍与 register 双记（聚合后一行、
  repeat_count 2×/轮）；lease_migration_terminal 的 blocked session 仍无终态转换；
  年轻 blocked 的 stall_zombie disposition=abandon 在 10m 档即落盘（既有冻结 SLA 语义，未改）。
