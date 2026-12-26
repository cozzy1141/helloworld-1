# 子路B rotation desired（2026-12-25，本地骨架，未部署）
术语 session。只本地：未 SSH、未推仓、未接现网 rotation_controller。

## 交付
- `desired.py` — desired 推导分账
- `create_budget.py` — create 预算共享池 + 分 kind 记账 + 指数退避
- `rotation_adapter.py` — rotation_controller tick 适配层 + CLI（plan/状态持久化）
- `test_rotation_b.py` — 35 tests（含 fixtures-acceptance 12 变体原样复跑）
- `fixtures/dual-gap.json`、`green.log`

## 口径（关键裁决）
- **desired 分账**：每账 `desired = max(floor, 队列推导)`；
  session floor=`max(min_session, desired_session?)`，即
  `desired_session = max(min_session, session队列推导)`；
  build floor=`max(min_build?, desired_build?)`，默认 0，靠队列推导。
  队列推导 `depth>0 ? busy+depth : busy`（depth=queued，busy=claiming+running；
  depth=0 只 drain 不新拉）。两账不净额抵销，build 超额不抵 session 缺口。
- **两个 queue 不混账**：`demand[{id,kind,state}]` 是等租约的活（抬 desired）；
  `queue[{id,kind}]` 是已排队的 create 请求（reconciler 语义，算覆盖、降 deficit）。
- **committed** = 本账 starting+active 租约 + 本 kind create-queue + 适配层
  materialize 的 pending starting；failed/draining/lost 不计。
  `deficit = max(0, desired_lower_bound - committed - create_queued)`。
- **create 预算共享、分 kind 记账**：一个滑动窗口池（默认 SPEC 6/600s，
  `None`=显式不限），session 先分配、build 后；emit ensure 即扣预算
  （失败也烧、成功不退，防空转）；ledger 分 kind 记
  attempts/succeeded/failed/deferred/in_window/fail_streak/backoff。
  不足部分进 `deferred[]` 带 `blocked_by=budget|backoff` 与 `retry_after_s`，
  不吞 action。
- **退避**：分 kind fail streak，`min(900, 30*2^(streak-1))`，成功清本 kind；
  默认 scope=kind（build 失败不饿死 session），`backoff_scope="shared"`
  时任一 kind 退避双账都等（provider 级故障模式）。失败无 error_code
  照样退避并标 `error_code_missing`。
- **UNKNOWN**：缺失≠0。leases 缺失/role 缺失/跨账重复 id 双账冻结、计数 null；
  单账字段坏只冻该账；仅队列推导未知时按已知 floor（min_session）下界
  ensure 并标 `partial_unknown`。无配置不发明上限（max_leases 默认 None，
  显式配置才封顶并留 reason）。

## 接 rotation_controller tick
```python
from rotation_adapter import RotationTickAdapter
adapter = RotationTickAdapter(controller=rotation_controller)  # 见下协议
plan = adapter.tick(snapshot)   # 每 tick 一次，同代际快照
# plan: {status, decision, accounts, actions[ensure_*/hold/wait],
#        deferred, dispatch, pending, budget, reasons}
```
controller 协议（任一）：`ensure(kind, count)` 或
`ensure_build(count)/ensure_session(count)`，返回 accepted 数 / bool /
`{accepted, success?, error_code?}`；抛异常=create 失败（记账+退避）。
accepted 的 create 被 materialize 为 pending starting 记录计入后续 tick
committed，直到真租约出现在快照、失败回报或 pending_ttl（默认 600s）过期
——防重复 ensure 的接线纪律。无 controller 时 plan-only（预算仍预扣，
`dry_run=True` 不扣）；真 create 后调用 `confirm_ensure(kind,n)` /
`record_result(kind, success, error_code)` 回填。
状态 `export_state()/import_state()` JSON 可持久化（预算/退避/pending/seq），
CLI `--state` 原子写（tmp+replace）。

CLI：`python3 rotation_adapter.py snapshot.json [--state state.json]
[--dry-run] [--now-ts N]`，exit 0=ok、2=含 UNKNOWN（仍输出 JSON plan）。

## 验证
`python3 -m unittest test_rotation_b` → 35 tests OK（green.log）。
fixtures-acceptance 01–12 以 explicit-desired 模式原样过适配层，
ensure 集合与 ACT/HOLD/UNKNOWN 全对。骨架绿≠生效：真行须接
rotation_controller 后连续 ≥2 tick 对账（ensure 后 starting 出现、
starting→active 补齐、预算/退避 deferred 可见）。

## C2 kind 命名（合入时）
canonical kind 只有 `session`/`build`（单一定义点 `harness/kinds.py`）；
`serving` 只是 session 账的入口别名（`serving -> session`），只在外部
快照字段（`min_serving`/`desired_serving`）、`leases.role`、
`demand.kind`、`queue.kind`、`max_leases` 键、旧 state 导入、旧租约
tag 读取处归一化并留 `alias_mapped` 痕；内部与出口全 canonical，
内部 API 收到 serving 按未知 kind fail-closed。公式：
`desired_session = max(min_session, session 队列推导)`，其中
`min_serving` 为既有外部配置名的入口别名。别名退出条件：真树生产者
grep 零 serving 产出 + shadow tick 窗口内 `alias_mapped` 零命中后，
删别名表与归一化；在此之前不许把别名扩散到新代码。
