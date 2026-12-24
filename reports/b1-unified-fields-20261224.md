# B1-UNIFIED-FIELDS-DONE
marker: B1-UNIFIED-FIELDS-DONE
分支(拟): feat/b1-unified-fields-20261224 | 本地实现成包，未 push/未合/未部署（禁 SSH 禁 push）
基线: tmp-task13/integrated（§1.3 三切片合并树，PLAN 记 beta 9ae4fcc1；本地副本无 .git，基线 SHA 以 PLAN 为准 UNKNOWN 复核）
验收脚本: internal/bridgedb/b1_fields_test.go sha256=72e5ea3bdb01726077edfca778e47f38f6e0c77049b24ad5fb14fc32c2943bae

## 偏差（先说）
1. taskbook 称 model_registry 为「唯一新表」、attempts 为「加字段」——实仓无 attempts 表（task=attempt 合一，§1.3 残余）。本包新建 attempts 表（expand、空表、全可空），否则任务二无落点。合并时主会话裁决。
2. banned 预置行 provider 未知者（muse-ember/gemini-4-neon）以 provider='unknown' 落行，subq-savant-1.5 以 provider='subq' 落行——派发/合并时按 MEMORY 定版复核。
3. 硬前置「§1.3 三切片已部署+真行」未过（PLAN: 已合 beta 未部署）。本包仅本地字段切片，部署顺序须在三切片真行验收之后，不因本包提前。

## 复用/新增对照
复用不双写: claim_epoch=tasks.epoch、owner=tasks.claim_owner、deadline=tasks.sla_deadline_at、state=tasks.state、seq=task_events.event_id、reason=task_events.reason（reason_code 新增并行，B2 收敛）。
新增 tasks 41 列（全可空）: parent_task_id/kind/phase/state_since/version/dedup_key/successor_of/superseded_by/blocked_reason/unblock_condition/waiting_since/decision_ref/parked_checkpoint_ref/dead_letter_reason/redrive_count/trust_grade/topology/fact_class/stopping_kind/guardrail_class_json/guardrail_refs_json/last_handle_at/last_handle_event_id/stall_count/stall_policy/budget_json/acceptance_ref/rubric_ref/rubric_hash/eval_gate_kind/eval_return_state/verifier_required/fingerprint/prev_incident_id/recurrence_count/observation_until/weight/weight_table_ver/intent_at/task_class/reuse_refs_json。数组字段以 *_json 文本落（SQLite 无数组型）。
新增 attempts 表 27 列、task_events 6 列（attempt_id/handle/evidence_refs_json/reason_code/actor/idempotency_key）、model_registry 表+7 预置行（6 banned+1 pinned 待令）。
守卫: dedup_key 活跃态部分唯一索引（NULL 不冲突）、intent_at 不可改触发器、idempotency_key 唯一索引、events append-only 沿用既有触发器。
代码 internal/bridgedb/b1_fields.go: B1EventKinds 冻结集（stall_detected 定版名，loop_stall_detected 不留；含既有 7 kind）、AppendB1Event（幂等回既有 seq、未知 kind 拒+decision 留痕）、ValidateWeightSplit、ClassifyModelError 单点分类、UpsertModelRegistry（cred_ref 只收 cred://）、SelectableModels（banned 永不选）、AutoEnableModel（user-pinned/banned 拒）、RecordAttemptModel（mismatch 记 model_mismatch 幂等）、B1ShadowIntake（只记 intake_rejected 不拦截）、ReplayTaskState、B1Completeness（完整率 reader，token 保持 NULL）。
schema_verify 新增 4 条 requirement（tasks/attempts/task_events/model_registry 列清单）。
未做（按 taskbook 边界）: transition 单入口(B2)、claim CAS/outbox(B3)、enforce(B4)、writer 顺带填充接线（现有路径未接 B1 字段填充，shadow 计数靠 AppendB1Event/B1ShadowIntake 调用方——接线属合并后 shadow 认领）、stall 检测器、detector 写权权限实现（仅字段）、settings.json 不动、零新 cron、零 flag 翻转。

## fail-first 证据
红: 先写 b1_fields_test.go 后 go test -run TestB1 → build failed undefined B1EventInput/AppendB1Event/... rc=1（go 闸 slot-2 flock）。
DDL 预验: python sqlite3 对最小 tasks/task_events 跑 migration SQL 全通，旧行四列 NULL，registry 7 行。
绿: go vet ./internal/bridgedb/ rc=0；go test -vet=off ./internal/bridgedb/ -run 'TestB1|TestTask|TestStandaloneInit' → 10/10 B1 PASS（①旧行 NULL+旧 reader ②幂等单 seq+UPDATE/DELETE 拒 ③未知 kind 拒+decision ④dedup 活跃冲突/NULL 不冲突 ⑤weight 守恒+intent_at 改写拒 ⑥banned 不可选/pinned 自动启用拒/明文 cred_ref 拒 ⑦分类 7 例 ⑧mismatch 事件+token NULL ⑨shadow intake 只记不拦 ⑩replay=投影+完整率）+ PASS_TO_PASS TestStandaloneInitIdempotentAndAllTables、TestTaskStateMachineClaimFencingAndEvents、TestTaskReapExpiredClaimsAndPlanExport、TestTaskObservationIdempotentMonotonicAndReconcile 全 PASS，ok 20.987s GATE_RC=0。
未跑: bridgedb 全包、整树 build+vet、验收 S1 fixture、真冒烟起服务——UNKNOWN，合并门补（go 闸≤2 约束）。

## shadow 出口/回滚/认领单
部署后（主会话认领，部署+30min）: 真 task 行新字段读回；events 重放抽样≥20 与投影一致；shadow≥20 真实任务误红=0 才进 B2/B4 enforce 讨论，误红≥1 降纯记录修判据；完整率<95% 不报 QAT 率。
回滚: 停调用 shadow 记录即回滚行为面；schema expand 不回滚（字段留置无害）；model_registry 停读即可，settings 不受影响。contract 另行认领。
验收逐项: 任务一~五 PASS（本地 L1+L2 临时 DB 真行）；任务六 shadow 真行 UNKNOWN（未部署）；整树门 UNKNOWN。
