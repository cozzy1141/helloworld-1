SCHEDULE-SINK-CUTOVER-READY-DONE

# schedule/sink cutover 代码侧就绪（C4，2026-12-24）

默认启用状态不变：schedule 默认 off、sink 默认 shadow。合并≠部署≠启用，启用决策归主会话。

## 调查结论
- shadow ledger 已存在（scheduler would_* JSONL），但 shadowEntry 无 prompt_ref/working_dir/判据：would_claim 票即使缺 prompt_ref（sink 硬拒）也看不出来，cutover 无据。
- real 三件套（BRIDGE_LANE_SINK_MODE=real + BRIDGE_LANE_ALLOW_REAL=1 + CODEG_TOKEN）只写在注释，代码从不查 ALLOW_REAL：设 MODE=real+CODEG_TOKEN 即真派，无显式 allow 门。

## 改动
- internal/lanelledger/scheduler.go：shadowEntry 加 prompt_ref/working_dir/dispatchable/criteria{prompt_ref_present,working_dir_present,attempts_within_max}；ScheduleResult 加 would_dispatchable/would_blocked（would_claim 按可派性分拆）。
- internal/laneqsink/sink.go：Config.AllowReal；real 且无 ALLOW_REAL=1 → 启动显形报错，拒绝真派也不静默 shadow。shadow 行为不变。
- 测试：scheduler_cutover_test.go、sink_real_precheck_test.go（新增）。

## 模式矩阵
| 模式 | 预期 |
|---|---|
| schedule off（默认） | 不 claim 不写 shadow |
| schedule shadow | would_* 行含 prompt_ref/目标/criteria，would_dispatchable/blocked 分拆，零真实写 |
| sink shadow（默认） | 不需 ALLOW_REAL，行为不变 |
| sink real 缺 ALLOW_REAL | 启动报错显形 |
| sink real 三件套齐 | 正常构造（真派仍须部署启用） |

## 指标差值
- shadow 可观测可派票数（夹具 6 票，其中 1 缺 prompt_ref）：改前可判 0/6 → 改后 dispatchable 5 + blocked 1，逐票 criteria 可见。
- frames/eth：UNKNOWN（未部署，未测）。

## 红→绿
- 红 rc=1：WouldDispatchable/WouldBlocked undefined；real without ALLOW_REAL err=nil。
- 绿：见 green.log（vet+定向测试）。

## 登记面
无新表/新 flag 默认翻转；shadow ledger JSON 加字段（向后兼容）；ALLOW_REAL 为既有文档化 env，现代码强制。回滚=两生产文件 revert。

## 未闭环
启用决策（schedule shadow→single、sink real）归主会话，须部署后 shadow 真行观察 would_blocked=0 再翻；现网 env 值 UNKNOWN（禁 SSH 未查）。
