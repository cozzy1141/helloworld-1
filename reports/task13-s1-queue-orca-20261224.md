# PLAN §1.3 任务追踪/queue/keeper 三切片（2026-12-24）

marker: TASK13-S1-QUEUE-ORCA-DONE
基线: beta c3fb279f（合入时 beta 已前进至 903e4e99，改动文件零重叠，GitHub 三方合并）

## 审计结论（四路只读核实）
- 状态机/claim CAS+fencing/events/owner 真写、queue 机器（claim/pause/refill/inflight/sink）已落地有测试；§1.3 四项纯 stale 未勾。
- 真断点：S1 shadow diff 自证（PLAN 侧 LoadRecords 未接线）、SLA 生产不填、claim 过期无人回收；queue 构成校验不存在、dynconc 未接线、供给端无人入队；防丢弃补丁 11 条 0 条完整实现（task=attempt 合一、failed→done、waiting_human/successor/DLQ 缺）；Orca 缺 head CAS/stale_receipt。

## 本批三切片（fail-first 先红后绿）
1. S1 真对账：tasks shadow `-plan` 真读 PLAN/JSON 导出作 diff 左侧，receipt 记 plan_source/path/digest；无 -plan 时 plan_source=authority_self 且 can_exit=false 堵自证。materialize 派生 SLA（settled/merged +2h、queued 按 P0/P1/P2 4h/24h/7d，锚状态进入时间+同态只收紧不推后）；owner tick 先 reap 过期 claim（计数进 TasksReaped）+ running 同态观察续租。
2. queue 准入器：internal/lanequeue/admission.go，类别由 task_class 前缀派生（cred/infra/okx/project/unknown），cred 最高、infra 未达半数且有 infra queued 时非 infra 整 tick 跳过留 queued、okx 达 ceil(limit/3) 跳过、queued >2h 老化升一级不越 cred、limit<=0 不截断。BRIDGE_LANE_ADMISSION=audit|enforce|off 默认 audit（只记 admission_decision 事件），enforce 才真跳过。未翻 real、未动 compose。
3. Orca 一期：changes 观察 head 为已被取代的旧 head 且试图推进 → 不推进、记一条 stale_receipt 事件（同 change 同 stale head 去重）；新 head/无 head 旧行为不变。偏差说明：字面 CAS 会卡死合法 head+state 同 tick 推进，attempt 列二期根治。

## 验证
- go vet 五包 OK；taskshadow/bridgedb(Pipeline|Task)/lanelledger(Materialize|Reconcile)/lanequeue(Admission)/cmd-bridge(ResolveShadowPlanSide) 集成树全绿。
- 各切片真冒烟：shadow 带/不带 -plan exit 0/1 对照；queue enforce 两 tick 构成 cred1+infra3+okx2、余票留 queued 未丢；orca 临时 DB stale_receipt 真行。
- 注：GOTMPDIR 指向 workspace 时 taskshadow 三测因 TempDir 守卫（须在 /tmp 下）失败，默认 /tmp 全绿——守卫跨平台脆弱性另项。

## 未做/残余（不冒充完成）
- 防丢弃结构性大片：task/attempt 分离、blocked/waiting_human/exception/dead_letter 状态、disposition pass（到期必迁移/冻结生 successor）、successor 同型上限、gate 可达性——需 migration，下一刀。
- queue 翻 real/enforce：等 audit 数据核构成 + 单项目 canary，开闸 owner 主会话；dynconc→SlotPolicy applier 未接；供给端 keeper 入队未切。
- Orca 二期：attempt 列、receipts 键 change+attempt+action、lost 门。
- 合并后实测：部署后 owner tick tasks_reaped 真行、settled session sla_deadline_at 非零、shadow 无 -plan can_exit=false、admission_decision 事件（queue serve 启用时）。
