# Kaggle provider-status `sessions.max` 采集侧修复（KAGGLE-PROVIDER-MAX-1226-DONE）

Lane：`fix/kaggle-provider-sessions-max-20261215`
隔离目录：`/work/kaggle-provider-max-1226/colab-lab`
临时目录：`/tmp/lane-kaggle-provider-max-1226/`
目标：仅 `colab-lab` provider 采集侧；build 基于 `beta` (`dab7ddf`)，不动调度语义、不动 `bridge`。

## 0. Gate0

- 宿主：`9bba4e84493d`（lease host，非控制面 `hcss-ecs-47d5`）；`/work` 存在，`df /work` 可用 108G（≥20G）。
- staged 凭据经 `store --file=/work/gitcred-stage/.git-credentials` 可读
  `colab-lab`：`beta=dab7ddf2e41fa9badc2f254b84d1fbbeea49c52a`、
  `main=a3364534b5b8f5c06f7e7b36f5fe81d494129206`。
- 临时目录 `/tmp/lane-kaggle-provider-max-1226/`；凭据值未读取/未回显。

## 1. 根因

`harness/kaggle_lease.py` 的 `_publish_provider_status` 把每个 Kaggle 槽位的
`sessions.max` 硬编码为 `0`：

```python
"sessions": {"active": active or 0, "max": 0}
```

因此 `provider-status/kaggle.json` 永远上报 `max=0`，bridge dash 概览里
provider-only 的 kaggle 卡片会话分母恒为 0。另 `harness/provider_status.py`
的 `normalize_backend` 与 `admin_pools` 都会把缺失/`None` 的 `max` 兜底成 `0`，
同样把“未知容量”伪装成 0。

## 2. 修复

### 2.1 `harness/kaggle_lease.py`

新增真实容量解析（无来源返回 `None`，绝不造 0）：

1. `relay_sessions_max()`：读该槽位执行端 relay `/v1/health` 的
   `max_sessions`（回退 `max_sessions_cap`），即当前生效的真实会话上限；
2. `policy_sessions_max()`：读 `harness/relay-backends/` 注册模板的
   `sessions.max`（当前 5 个 `kaggle-balsercamps*` 模板均为 2；动态槽位
   `slot>=5` 回退同账号 slot0 模板）；
3. 账号调度配置 `max_concurrent`（正整数时）作为最后兜底；
4. 以上都拿不到 → `max=None`（JSON `null`）。

`_publish_provider_status` 并行调用 `_sessions_max_map`，只改上报字段，
不改任何租约调度/`max_concurrent`/`_ensure_pool`/stagger/lead 行为。

### 2.2 `harness/provider_status.py`

- `normalize_backend` 保留 `max=None`；旧发布方写的 `max<=0` 也归一化为
  `null`，不再输出 `max=0` 冒充容量。
- 更新契约注释说明 `sessions.max` 未知时为 `null`。

### 2.3 `tests/test_kaggle_provider_sessions_max_20261215.py`

新增 6 个定向用例：

- 执行端 `/v1/health.max_sessions=7` → 上报 `max=7`（真实健康源优先）；
- relay 不可达时 → 模板 `sessions.max=2`；
- 无模板/健康源时 → 账号 `max_concurrent=4`；
- 无任何真实来源 → `sessions.max is None` 且不是 0；
- `provider_status` 归一化：缺失/旧 `0` → `null`，真实 `6` 保留；
- 既有字段（name/state/health_ok/lease/balance/instance_id/load/mem_pct/
  region/size/events 逐槽命名）无回归。

## 3. 验证

```
python3 -m pytest -q tests/test_kaggle_provider_sessions_max_20261215.py
# 6 passed

python3 -m pytest -q tests/test_provider_status_tracking.py \
  tests/test_kaggle_lease.py tests/test_plug_admin_ui.py
# 131 passed
```

分支：`fix/kaggle-provider-sessions-max-20261215`，只 push 该分支，不合并 beta/main；
push 后以 `git ls-remote` 校验远端 branch head。
