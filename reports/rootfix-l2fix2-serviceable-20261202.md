# ROOTFIX-L2FIX2：serviceable 可达口径 + 端口迁移探活 + 同因告警限频

- 日期：2026-12-02（UTC）
- 验收来源：L5R2（conv 1849）第 1 项失败；第 6 项（可达口径 min_serving≥3 占比约 51%）同源
- 分支：`rootfix-l2fix2-serviceable-20261202`
- 修复提交：`7ef3336`
- 合并提交（main）：`6d2684f`（父 `9e21c9f`）
- 远端：`origin/main` 已推送 `9e21c9f..6d2684f`；分支也已推送
- 范围：**只改 colab-lab 层**；bridge 仓未改；预算数值语义未改；未在本地 docker build

---

## 1. 三处根因

### (a) `capacity.serviceable` 为何把不可达租约计入

`harness/rotation.py::serviceable_leases()` 原来只有两个条件：

```python
if lease.status == ACTIVE and lease.role in SERVING_ROLES   # active / warm / pool
```

没有任何可达性判定。而同一份 `rotation.json` 里 `weight_inputs.colab-a =
{"weight": 0.0, "unreachable": true}` 已经由 `_dynamic_weight()`/`_backend_load()`
判成不可达——两套口径互相矛盾：

- `serviceable` 把 `colab-a:19006`（ECONNREFUSED）算进去 → `serviceable=4`；
- 实际可达只有 `colab-f` + `colab-d` = 2；
- `_capacity_actions()` 用 `serving = len(serviceable_leases(...))` 与
  `min_serving` 比较 → 永远“满足” → 不再补位；
- L5R2 现场 `capacity={accounts:6, min_serving:3, max_serving:5, serviceable:4}`
  就是这个矛盾的直接证据；第 6 项“可达口径 serviceable>=3 只占 51%”是同一根因
  （不可达被计入使指标虚高/补位失效，实际可服务时长不达标）。

### (b) primary 端口迁移到 19006 后，监听由谁创建、为何从未建立

**监听由 bridge relay 创建，端口由 relay 的 `-policy-dir` 下
`<backend>.json` 的 `listen.backend` 决定。** colab-lab 侧只改了自己的
`account-backends.json`（状态侧映射），从不改策略文件，所以：

1. `_activate_pending_migrations()`（旧实现）在 primary 没有 holding 租约时
   直接 `migration["state"]="done"` + `activated_at=now` + 告警
   `primary_port_migrated`，**没有任何监听/健康校验**；
2. 它也没有把 `19006` 写进 `~/.config/bridge/executors/colab-a.json`
   （该文件仍是 `listen.backend=19002`，与通用 `colab` 同端口，relay 直接跳过）；
3. 于是 `colab-a` 从未在 19006 起监听，而控制器与代理都以为它在 19006：
   `bridge exec -backend colab-a` → connection refused，`sched` 报
   `backend_unhealthy`、`admit=false cooldown`，`colab-proxy` 目标集缩到
   `[colab-d]`；
4. 同时租约本身 `status=active`，按 (a) 的口径被计入 `serviceable`。
5. 另有一条部署侧佐证：部署环境 `executors/` 里 `colab-e=19007`、
   `colab-f=19008`，与仓库模板 `colab-e=19006`/`colab-f=19007` 不一致——
   说明“策略端口靠人工对齐”本来就不可靠；而迁移目标端口恰好也取到 19006，
   模板端口与迁移目标存在撞车风险（relay 会因端口冲突跳过其中一个）。

**根因归属**：colab-lab 侧（未写策略 + 未校验即记 done）。bridge 侧行为
（按 `listen.backend` 监听、端口冲突时跳过）符合其文档，**不需要改 bridge**。
若要 bridge 更早暴露问题，可选改动（另派监督，不在本次范围）：
relay 在策略端口冲突/绑定失败时输出一次结构化 warn 并暴露在
`relay-status.json`，便于控制面区分“没配置”和“配置了但绑不上”。

### (c) 52 条 `successor_failed` 是否与 (a) 同源

是同一根因的下游症状，但触发链是独立的：

- `_plan_rotation()` 每 tick 只要 `latest_failed_warm(leases)` 非空就产出
  `Alert("successor_failed", f"warm {lease.id} {lease.status}")`；
- 控制器旧去重只跟“上一条告警”比 `message`：中间只要插入任何别的告警
  （`lease_unreachable`、`bringup_failed`、`budget_warning`…），下一条
  `successor_failed` 就会重新追加；而每次补位用的租约 id 不同，message
  天然不同 → 约每 30s 一条，17 分钟 52 条；
- 补位之所以反复失败/反复触发，正是因为 (a)：不可达租约占着 `serviceable`，
  容量判断与实际不符，warm 反复建/反复丢。

---

## 2. 改动

| 文件 | 改动 |
| --- | --- |
| `harness/rotation.py` | `serviceable_leases(leases, unreachable=())`：不可达不计入；`plan(..., unreachable_backends=())` 贯穿 `_capacity_actions`、`_pool_scale_in/_pool_scale_out`（扩容上限同口径） |
| `harness/rotation_controller.py` | 新增 `read_backend_health()` / `probe_backend_reachable()` / `make_reachability_provider()`；`unreachable_backends()`（与 `weight_inputs.unreachable` 同源：快照 `unreachable`/`source=proxy` 或真实 `/v1/health` 拨不通）；`capacity.serviceable` 只计可达、新增 `capacity.unreachable`、记 `lease_unreachable`；迁移状态机 `pending → verifying → done`（先下发策略再探活，失败每 `MIGRATION_RETRY_S=60s` 重试 + `primary_port_migration_unverified` 告警，绝不静默 done）；`_record_alert` 同因 900s 窗口限频（游标持久化 `alert_repeat`），`Promote` 成功后清游标 |
| `harness/relay_policy.py`（新） | 策略端口以状态侧映射为准：`account-backends.json` + `rotation.json` + 迁移 `to_port` 覆盖 `relay-backends/*.json` 模板的 `listen.backend`；内容相同不重写（避免 relay 反复重载）；模板端口与映射撞车时模板侧顺移到下一个空闲端口；`--dry-run` 只打印 |
| `harness/keepalive.sh` | 每分钟调用 `relay_policy.py`（失败退回静态模板安装并记日志），替代原来的“原样 install 模板” |
| `harness/admin_app.py` | 控制器注入 `reachability_provider=make_reachability_provider()`、`relay_policy_dir`（存在才启用） |
| `tests/test_rotation_reachability.py`（新） | 10 个用例（先红后绿） |
| `tests/test_rotation_dual_lease.py` | 夹具默认“端口可达”；迁移断言同步“探活通过才 done” |
| `docs/LEASE-ROTATION.md`、`docs/EXECUTOR.md` | 新口径、状态机、部署接线 |

关键行为（可直接对照验收项 2/3/4）：

- 不可达租约**不伪造 status**（仍 `active`），只是不计入 `serviceable`；
  `capacity.unreachable` 列出后端名，`min_serving` 按可达数判定 → 当 tick 补位。
- 迁移在验证通过前**不切端口**（upstream 仍指旧端口），所以失败无需回滚；
  失败表现为 `state=verifying` + `attempts` 递增 + 限频告警。
- 告警保留首次与状态变化（窗口过期 / 交接成功清游标），不再刷屏。

---

## 3. 测试

命令与结果：

```bash
# 新增用例
python3 -m pytest tests/test_rotation_reachability.py -q
# → 10 passed

# 相关回归
python3 -m pytest tests/test_rotation.py tests/test_rotation_controller.py \
    tests/test_rotation_dual_lease.py tests/test_pool_scaleout_optimizations.py \
    tests/test_rotation_executor_events.py -q
# → 220 passed

# 全量（合并后 main）
python3 -m pytest tests -q
# → 25 failed, 802 passed

# 基线（main 9e21c9f，独立 worktree 全量跑）
# → 25 failed, 792 passed
```

失败集合**逐条一致**（`diff` 为空），全部为环境相关（`ModuleNotFoundError` /
本地缺可选依赖 / 网络），与本改动无关：

| 文件 | 失败数 |
| --- | --- |
| `tests/test_admin_app.py` | 1 |
| `tests/test_colab_auth.py` | 7 |
| `tests/test_config.py` | 1 |
| `tests/test_env_report.py` | 2 |
| `tests/test_login_finish.py` | 3 |
| `tests/test_login_start.py` | 4 |
| `tests/test_remote_runner.py` | 2 |
| `tests/test_run_remote.py` | 5 |

新增用例覆盖（对应验收 5a–5d）：

1. `test_unreachable_active_not_counted_and_triggers_top_up`：active 但探活失败
   → `serviceable=0`、`capacity.unreachable=['colab-a']`、同 tick 产出
   `CreateLease`（换账号）、`lease_unreachable` 告警。
2. `test_migration_not_done_when_port_not_listening`：探活失败 → `state=verifying`、
   `attempts=1`、端口不切、`primary_port_migration_unverified` 告警，
   **且策略文件已写到目标端口**（19006）。
3. `test_migration_done_only_after_probe_passes`：出现无 holding 租约窗口 +
   探活通过 → `state=done`、`attempts=2`、upstream 切到 19006。
4. `test_repeated_successor_failed_is_rate_limited`：4 个 tick 4 条不同 lease id
   的失败 → 只有 1 条告警；窗口过后再报 1 条（共 2）。
5. `test_alert_window_cleared_after_successful_promote`：先报 `successor_failed`，
   交接成功后游标清空。
6. `test_reachable_leases_still_counted`（d）：active+warm 可达 → `serviceable=2`，
   不补位。
7. `test_backend_load_signal_shares_unreachable_verdict`：负载快照判不可达 →
   容量口径与 `_dynamic_weight` 一致（weight=0, `unreachable=True`）。
8. `RelayPolicyReconcileTest` 三例：映射覆盖旧模板端口、缺失后端派生、
   端口撞车顺移 + 幂等（第二次 `written=[]`）。

另外做了两处非 mock 冒烟（未入库）：

- 真实 `relay_policy.py` 对部署映射（a=19006、b/c/d=19003/4/5、e=19007、
  f=19008）跑一遍：`ports` 与部署拓扑完全一致、无撞车、二次运行
  `written=[] unchanged=6`；
- 起一个真实 `127.0.0.1:19006` HTTP 服务 + `make_reachability_provider()`：
  迁移第一轮即 `done` 且策略写入 `19006`；关掉监听后下一轮
  `capacity.serviceable=0`、`unreachable=['colab-a']`、告警 `lease_unreachable`。

---

## 4. 合并与部署

- 修复分支：`rootfix-l2fix2-serviceable-20261202`（已推送）
- main 合并：`6d2684f merge: ROOTFIX-L2FIX2 serviceable 只计可达 + 迁移探活 done + 告警限频`
- 推送：`origin/main 9e21c9f..6d2684f`（GitHub Actions 负责构建镜像，监督拉取部署；
  本次未在本地 docker build）

部署注意事项（监督执行）：

1. **拉新镜像/更新代码后先跑一次 keepalive**：`harness/keepalive.sh` 会调用
   `relay_policy.py`，按状态侧映射重写 `~/.config/bridge/executors/colab-a.json`
   的 `listen.backend` 到 `19006`（其余 b/c/d=19003/4/5、e=19007、f=19008 不变）。
   验证：
   ```bash
   python3 harness/relay_policy.py --dry-run \
     --policy-dir ~/.config/bridge/executors \
     --mapping ~/.local/state/colab-lab/account-backends.json \
     --rotation-config ~/.config/colab-lab/rotation.json
   ss -ltn | grep -E '1900[2-8]'      # 期望 19006 出现
   cat ~/.local/state/colab-lab/keepalive.log | grep -i 'relay policy'
   ```
2. relay 对策略目录是热加载（约 2s），**不需要重启 relay**；19006 起来后
   `bridge exec -backend colab-a` 应不再 refused，`sched` 的
   `backend_unhealthy` 应消失。
3. 现场 `rotation.json` 的 `account_migrations.primary.state` 已经是 `done`
   （旧逻辑写的）。策略对齐后监听即可恢复；若部署后 19006 仍不监听，
   把该条改成 `"state": "verifying"`（或删除 `migrations.primary` 让控制器
   重新登记），控制器会重新下发策略 + 探活：**失败会保持 verifying 并告警，
   不会再静默记 done**。
4. 观察口径：
   - `rotation.json` 的 `capacity.serviceable` 现在只计可达；不可达列在
     `capacity.unreachable`；
   - 告警里出现 `lease_unreachable` / `primary_port_migration_unverified`
     即为真问题（同因 900s 限频，不会刷屏）；`primary_port_migrated`
     只在探活通过后出现；
   - 旧的 52 条 `successor_failed` 历史告警仍在状态文件里（`MAX_ALERTS=20`
     已截断），部署后同一根因最多 15 分钟一条。
5. 无需改 compose：没有新增挂载或环境变量；`COLAB_RELAY_POLICY_DIR` 只是
   可选的覆盖项（默认 `~/.config/bridge/executors`，即容器内已有挂载）。
6. 预算相关字段与判定（70% 阈值、`max_starts_24h-1`）一个都没动；
   `budget_warning` 语义不变。

---

## 5. 结论

三处缺陷同属一个“口径不一致”家族：状态侧认为可服务/已完成，执行侧从未真正
就绪（不可达仍计数、迁移未验证就 done、同因告警无限追加）。修复把三处都改成
**以执行侧可观测事实为准**（`/v1/health` 探活 + relay 策略端口落地），并在失败
时保持可观测（`unreachable` 字段、`verifying` 状态、限频告警），不再静默成功。

ROOTFIX-L2FIX2-DONE
