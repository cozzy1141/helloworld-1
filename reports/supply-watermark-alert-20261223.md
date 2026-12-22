# Supply watermark alert（Lane 20261223）

- Lane：`fix/supply-watermark-alert-20261223`
- 分支：`fix/supply-watermark-alert-20261223`（只推该 fix 分支）
- 代码 checkpoint：`80051ac`（`fix(rotation): sample supply watermark from real relay agent rows`）
- Marker：`SUPPLY-WATERMARK-ALERT-DONE`
- 状态：**已结算待合**（merge 后才算完成；本 lane 未合并，未推 main/beta）

## Gate0

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 容器/overlay 宿主，`hostname=6e0505822068` | 只作条件之一；12 位 hex 不单独证明沙箱 |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true`，`main @ 7fd7cee` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.*.insteadOf` 覆盖 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` | PASS |
| 磁盘 | `df -h /work` → 108G，约 104G free | PASS（≥20G） |
| 隔离目录 | `/work/colab-watermark-8982f5b7`（唯一后缀 `8982f5b7`） | PASS |
| 会话专属 /tmp | `/tmp/.pi/agent/sessions/tmp/watermark-8982f5b7`（smoke 用 `TMPDIR` 指到这里） | PASS |
| 凭据 | capability broker 下发；日志/报告不打印 token | PASS |

没有使用共享 checkout 做写入；`/work/colab-lab` 只用于读 remote/config 证据。

## 本路改了什么

1. 新增 `harness/supply_watermark.py`：
   - `relay_agents` 是供给主口径：`relay-status.json` 的 group `agents` 可以是 bridge
     写出的整数，也可以是 `/v1/agents` 风格的真实 agent 行列表（按行数计）。
   - 按 pool 归属：members 排序后先各占 1，剩余按 backends 的池权重分配；
     没有名字的剩余归 resident；pool 没被 group 指名就是未知，不写成 0。
   - **缺失不等于 0**：relay 文件缺失/过期、group 缺 `agents`、类型坏掉 →
     `relay_agents=None` / `relay_observed=False`。`agents: []` 且 group 指名后端
     才是“测到的 0”。
   - `WatermarkState`：有界样本（120 条 / 2h）+ 打开的告警；`<2` 立即告警，
     `<3` 持续 10 分钟告警，恢复才关闭；未知样本不打开也不关闭。
   - `watermark_inventory` / `replenish_from_watermark`：有实测行用实测台数，
     没有则回退租约可服务数（绝不回退成 0），再交给现有 `supply_policy`
     补台计划。
2. `harness/rotation_controller.py` 最小接线：
   - 每 tick 采样一次，`SupplyPolicy` 复用 `RELAY_STATUS_MAX_AGE_S=180s`；
   - 只在告警边沿写 `supply_watermark` alert；
   - 样本/打开告警持久化到 `rotation.json` 的 `supply_watermark` 段；
   - `last_plan.pool_state.supply_watermark` 暴露最近样本，便于巡检。
   - **不改变本 tick 的租约调度**：是否让 `relay_agents` 直接触发 CreateLease 属于
     keeper 决策（relay 短时低报可能造成过度扩容），本 lane 只做观测/告警和
     纯函数闭环验证。

## 先失败夹具（fail-first）

实现前，同一夹具跑在朴素口径（`int(group.get("agents") or 0)`，只接受 int）上：

```text
FAILED tests/test_supply_watermark_alert_20261223.py::RelayAttributionTest::test_missing_agents_is_unknown_not_zero
FAILED tests/test_supply_watermark_alert_20261223.py::RelayAttributionTest::test_real_agent_rows_are_counted_as_rows
...
AssertionError: True is not false
...
TypeError: int() argument must be a string, a bytes-like object or a real number, not 'list'
2 failed in 0.23s
```

即：缺 `agents` 时旧口径把 pool 标成已观测的 0；真实 agent 行列表直接 TypeError。
实现后两条均通过。

## 测试

相关测试（本路模块 + 轮转控制器 + pool + supply policy）：

```bash
TMPDIR=/tmp/.pi/agent/sessions/tmp/watermark-8982f5b7 python3 -m pytest -q \
  tests/test_supply_watermark_alert_20261223.py \
  tests/test_rotation_controller.py \
  tests/test_pool_scaleout_optimizations.py \
  tests/test_supply_policy.py
# 301 passed in 36.12s
```

语法检查：

```bash
python3 -m py_compile harness/supply_watermark.py harness/rotation_controller.py \
  tests/test_supply_watermark_alert_20261223.py tests/smoke_supply_watermark_alert_20261223.py
# rc=0
```

全量套件有 2527 条，超过本工具单轮 420s 上限，未取得完整 summary；不把未跑完
当成通过。上面的 301 条是相关面，另加下面的冒烟。

## 冒烟节

- 模块/路径：`harness/supply_watermark.py` + `RotationController.tick` 的
  `_observe_supply_watermark`（真实 tick、真实临时 `rotation.json` /
  `relay-status.json` 落盘，不是只跑 unit/build）。
- 确切命令：

```bash
TMPDIR=/tmp/.pi/agent/sessions/tmp/watermark-8982f5b7 \
  python3 tests/smoke_supply_watermark_alert_20261223.py
```

- 结果原文（脱敏；无 token/凭据），rc=0：

```text
SMOKE_OK
{"missing_agents": {"actions": [], "alerts": [], "creates": [], "open_alerts": {}, "plan_reason": "healthy, remaining=21600s", "pool_state_colab": {"pool": "colab", "relay_agents": null, "relay_observed": false}, "watermark": {"colab": {"pool": "colab", "relay_agents": null, "relay_observed": false}, "errors": ["group[0] 缺 agents：未知，不按 0 计"], "observed_pools": {}, "relay_fresh": true, "unknown_groups": 1}}, "thin_real_rows": {"actions": ["CreateLease"], "alerts": [{"at": 2000000.0, "kind": "supply_watermark", "message": "供给水位告警 SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN: colab relay_agents=1（<2 立即，或 <3 持续600s）", "pool": "colab", "rule": "pool_agents_low", "state": "open"}], "creates": [{"account": "cozzy1141", "role": "warm"}], "open_alerts": {"pool_agents_low:colab": {"marker": "SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN", "opened_at": 2000000.0, "summary": "colab relay_agents=1（<2 立即，或 <3 持续600s）"}}, "plan_reason": "healthy, remaining=21600s + min_serving unmet 1/2（缺口 1）, warm 创建中，错峰放行（低于 min_serving 先补缺口）", "pool_state_colab": {"pool": "colab", "relay_agents": 1, "relay_observed": true}, "watermark": {"colab": {"pool": "colab", "relay_agents": 1, "relay_observed": true}, "errors": [], "observed_pools": {"colab": 1}, "relay_fresh": true, "unknown_groups": 0}}}
```

冒烟覆盖两点：真实 agent 行显示 colab=1 时开 `pool_agents_low:colab` 并在缺口
tick 建租约；`agents` 缺失时是 `null`/未观测，不打开低水位告警，也不因水位多建
租约。

## 登记面清单

| 面 | 结果 |
| --- | --- |
| registry | **无**。没有新增 provider/account/port/pool/zone 注册；`harness/__main__.py` 的 `TOOLS` 也未加条目（`supply_watermark.py` 可直接脚本运行，本路未把它变成统一入口）。 |
| env | **无**。没有新增环境变量；沿用控制器已有的 `relay_status_path`（`BRIDGE_RELAY_STATUS`）和 `RELAY_STATUS_MAX_AGE_S`。 |
| 双写面 | **无**。`rotation.json` 的 `supply_watermark` 是唯一持久化点；`last_plan.pool_state.supply_watermark` 只是同一采样的派生投影，不是第二次写。`relay-status.json` 只读。 |
| 冲突面 | **无新增**。不写 `relay-status.json`、不改 account map / proxy control；`rotation.json` 仍由控制器单写。 |
| schema | `rotation.json` 新增 `supply_watermark: {version:1, samples:[], open_alerts:{}}`；`last_plan.pool_state` 新增瞬态 `supply_watermark`。旧状态缺失 → 空状态；条目损坏由 `WatermarkState.from_dict` 忽略；样本有界（120 条/2h）。无需迁移。 |

## 新问题

1. **未合分支里的 canary 仍有旧口径**：`fix/colab-7496-deploy-prep2-20261221`
   的 `harness/replenish_canary.py` 用 `group.get("agents", 0)`，缺字段会变 0，
   且只接受 int，不接受真实 agent 行列表。本 lane 的新模块已按正确口径实现；
   那个分支未合，后续要么清理要么弃用。证据：该分支 `relay_colab_agents` 实现。
2. **水位尚未进入调度**：`relay_agents` 现在只观测/告警，补台闭环在
   `replenish_from_watermark` 纯函数层验证；是否让 relay 实测直接驱动
   CreateLease 需要 keeper 决策，避免 relay 短时低报导致过度扩容。
3. **全量测试的偶发 F 待查**：一次在被杀进程之后的全量重跑在约 11% 处出现 7 个 F；
   随后同一 300 条前缀重跑为 `299 passed, 1 skipped`，未复现。未归因本 lane，
   建议后续排查是否是端口/全局状态耦合。

## 结算

- 只推了 `fix/supply-watermark-alert-20261223`；未推 main/beta，未删分支。
- 代码 checkpoint 已推：`80051ac`；本报告 commit 后再次 `ls-remote` 自核。
- Marker：`SUPPLY-WATERMARK-ALERT-DONE`
- **已结算待合**：需要 keeper 合并后才算完成。
