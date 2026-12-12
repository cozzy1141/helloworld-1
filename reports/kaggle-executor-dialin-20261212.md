# Kaggle executor 拨入 / 隧道抖动 / health 日志噪音修复（2026-12-12）

Lane：`fix/kaggle-executor-dialin-20261212`（基线 `main 565b3d9`，合入目标 `beta`）

## 1. 现场与审计结论

线上症状：

- slot 3 的 kernel 活着约 3h，但 executor 从未在 relay 上完成拨入；
  对应端口（19022）持续 503，relay/serve 日志反复出现“空载，拒绝连接”。
- 19020 的 executor 隧道只活 1m58s 就被关闭；relay 侧 host 身份在
  `6b62f6c6012b` / `a68e7d0dd784` 之间分钟级翻转。
- `kaggle-controller.log` 涨到 68M：`health_ok=False` 16748 条 vs
  `health_ok=True` 109 条，而实际发布态几乎全为 True。

代码级根因（均可由本 lane 的测试复现/锁定）：

1. **provider_status 按 `backends[].name` 差分**。5 个槽位都按 P1 注册裸
   `kaggle`，5 条后端在差分层塌成 1 条；每个 tick 的 health 在槽位之间
   翻转，都会生成一条“变化”事件 → 日志噪音主因。日志行也只有展示名，
   无法逐 slot 读。
2. **5 个槽位共用注册名 `kaggle`**。relay 对同名注册是后到顶替
   （`REGISTER-REPLACED`），任一槽位重连都会把其他槽位的隧道踢掉，表现为
   host 身份分钟级翻转、隧道只活 1~2 分钟。多槽位部署时 relay 的
   `kaggle-balsercamps{,-2..-5}` 模板各有独立端口，裸 `kaggle` 只对应其中
   一个监听，其他槽位端口自然长期 503“空载”。
3. **bootstrap 对 serve 启动后立即退出的处理过粗**：直接 `fail()` 判死，
   kernel 烧掉一次 starts 配额，且不重试；同时 kernel 侧看不到 serve 自己
   写的拨入/拒绝/隧道关闭日志，控制面只拿到“没有 relay 配置”或心跳，
   无法定位“kernel 活着、executor 没挂上 relay”。
4. **注册名无法由控制面显式下发**：bootstrap 只能按 claim `lease_id` 派生，
   多槽位部署没有安全的、默认不改变 P1 行为的开关。
5. `main()` 清理旧 serve 进程时未对注册名做正则转义（名字含 `.` 等字符时
   可能误杀/漏杀）。

## 2. 修复内容

### 2.1 `harness/provider_status.py`：逐 lease/slot 追踪 + health 限频

- 新增 `backend_identity()`：`instance_id`（kaggle 为 claim `lease_id`，
  colab 为 runtime id）优先，缺失时退回 `name`（旧文档/旧发布方兼容）。
- `_transition_events()` 改按 identity 差分；事件行在 identity != name 时
  带可选 `instance_id`。5 个同名 `kaggle` 现在各自独立 onboard/health/
  offboard，不再互相塌陷。
- health 事件限频：同一 identity 与“最近一条已记录 health”相同则不重复；
  变化且距上次记录 ≥ `HEALTH_EVENT_MIN_INTERVAL_S`（300s）才写。被限频
  抑制的变化保留在快照里，下一窗口仍会补记最终稳定态；`backends[].health_ok`
  始终实时。
- `prev_by_name` 唯一同名回退：发布方后补 `instance_id` 时按唯一同名旧行
  续接，避免一次性误报 offboard+onboard。
- `make_log_record()` / `emit_log_record()` 增加可选 `instance_id`；旧读方
  忽略未知字段，冻结契约不破坏。

### 2.2 `harness/kaggle_lease.py`：多槽位注册名（默认关）+ 冲突诊断

- 新增 `KAGGLE_PER_SLOT_REGISTER_NAMES`（默认 False）。关闭时仍走
  `register_name_from_lease_id(lease_id)` → 裸 `kaggle`（P1 不回退）；
  开启时每槽位注册 `backend_name(account.slug, slot)`，与
  `harness/relay-backends/kaggle-balsercamps{,-2..-5}.json` 的
  `19018 / 19020–19023` 端口一一对应。
- claim 文档可携带 `register_name`，由控制面决定；旧 claim 无此字段时
  bootstrap 仍按 `lease_id` 派生。
- 新增 `register_name_collision` 诊断：按活跃租约聚合同名 backend，冲突
  集合变化时记一行（name/count/slot/id/status），让 relay 侧
  `REGISTER-REPLACED` 在控制面可见，且不刷屏。
- provider 状态行增加 `instance_id`（=租约 ref/claim lease_id），展示名
  `name` 按 slot 唯一（`kaggle-<slug>[-N]`），日志事件透传 `instance_id`。

### 2.3 `kaggle/bootstrap.py`：拨入诊断 + 有界重试

- `start_bridge()` 增加 `__KAGGLE_DIAL__`（attempt/name/relay/lease/
  runtime_id，均为公开值，token 不进 argv/emit）；启动 2s 后若立即退出，
  发 `__KAGGLE_DIAL_FAIL__` 并附脱敏后的 serve 尾部。
- 新增 `start_bridge_with_retry()`：只对“启动后立即退出”做有界指数退避
  （默认 3 次，5s→10s，上限 60s），全部失败才 `fail()`。正常跑起来后的
  退出仍走既有接班路径，不掩盖真故障。
- 新增增量 serve 证据转发：`read_new_serve_evidence()` 用 offset 游标读取
  新日志，过滤 `REGISTER / REGISTER-REPLACED / reject / refused / 空载 /
  lease / tunnel / closed / timeout / error ...`，token 形长串（≥40 字符）
  脱敏；心跳与退出前以 `__KAGGLE_SERVE__` 回显，解决“kernel 侧不可见”。
- `register_name_from_claim()` 优先级：`BRIDGE_NAME` > claim env
  `BRIDGE_CLAIM_REGISTER_NAME` > claim meta `register_name` > lease_id 派生
  > meta backend 映射 > 默认；`acquire_relay()` 把 claim 的
  `register_name` 写进 meta。
- `main()` 的 pkill 对注册名做 `re.escape()`。

## 3. 测试与回测

新增/更新测试（全部离线，不触网）：

- `tests/test_provider_status_tracking.py`：5 个同名 `kaggle` 逐 lease
  追踪；只对翻转的 lease 产生 health；稳定态去重；300s 限频可注入；
  日志记录带 `instance_id`；后补 `instance_id` 不误报 onboard/offboard。
- `tests/test_kaggle_lease.py`：多槽位注册名对齐 relay 模板（slot0 →
  `kaggle-balsercamps`/19018，slot3 → `kaggle-balsercamps-4`/19022）；
  默认仍裸 `kaggle`；`register_name_collision` 只记一次；claim 含
  `register_name`。
- `tests/test_kaggle_bootstrap_register_wiring.py`：claim 显式名压过
  lease_id 派生、env claim 名优先、旧 claim 仍裸 `kaggle`；serve 证据行
  增量/过滤/脱敏/游标；`start_bridge_with_retry` 退避与失败闭环；全程
  token 不出现在 argv/emit。

回测结果：

- 定向：`126 passed`（provider_status / kaggle_lease / bootstrap wiring /
  enospc / plug_admin_ui / tunnel_host）。
- 全量：`25 failed, 1702 passed, 8 skipped, 66 subtests passed`；
  与基线 `25 failed` 逐条 diff **完全一致**（全部 env-only），无新增失败。

## 4. 上线与验收

- 默认部署（不设 `KAGGLE_PER_SLOT_REGISTER_NAMES`）行为不变：仍注册裸
  `kaggle`，仅新增诊断字段/日志与 serve 重试。
- 多槽位部署需同时满足：relay 策略已装入 5 份 slot 模板 + 控制器设置
  `KAGGLE_PER_SLOT_REGISTER_NAMES=1`。
- 部署后线上复验标准（未满足不算落地）：
  1. relay `agents ≥ 2`；
  2. 真实 lane 在 kaggle 后端完成 `CONNECT` + `turn_end`；
  3. `kaggle-controller.log` 的 health 行可按 `instance_id` 逐 slot 读，
     且稳定态不再每 tick 重复；
  4. 若出现 `register_name_collision`，确认是预期同名集合还是配置遗漏。
- 本 lane 无控制面 SSH，不执行部署；以上为交付后的验收清单。
