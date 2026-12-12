# provider-status 的 health 口径（逐槽位 `/v1/health`）

适用范围：`<state>/provider-status/kaggle.json` 里的 `backends[].health_ok`，以及
控制器 stderr 上的 `"event": "health"` 日志行（`[kaggle-lease ...]` / 契约 JSON）。
口径实现在 `harness/kaggle_lease.py`（`_health_ok_for` / `relay_health_probe` /
`probe_relay_health`），抑制与计数在 `harness/provider_status.py`。

## 1. 探的是哪个 URL / 端口

**URL**：`http://127.0.0.1:<slot 端口>/v1/health`（本机 relay 后端，不走出网）。

**端口**（只读现有事实，不新增/改动端口分配语义）：

1. `relay-status.json` 里该 backend 的 `addr` 端口（本机 relay 每 5s 刷盘，
   读取入口是 `rotation_controller.read_relay_target_evidence`）；
2. 否则 `harness/relay-backends/kaggle*.json` 模板的 `listen.backend`
   （`kaggle-balsercamps`→19018，`-2`→19020，`-3`→19021，`-4`→19022，`-5`→19023）；
3. 否则配置覆盖 `health_backend_ports`。

三路都拿不到端口 → `health_ok=null`（未知），**不写 False**：把"测不到"写成
"不健康"正是 19020 明明 200 却被记上万条 `health_ok=False` 的错位来源。

## 2. 判定表

| 租约/探针事实 | `health_ok` |
| --- | --- |
| 租约 `active` 未排空 + `GET /v1/health` 返回 200（JSON 对象） | `true` |
| 同上但 503 / 拒连 / 超时 / 空响应 / 非 JSON | `false` |
| 租约 `active` 但 `draining`（仍占端口、不接新会话） | `false`（不探端口） |
| 租约非 `active`（queued/starting/终态） | `null`（由 `state` 说明原因） |
| 刚变 `active` 的 `health_probe_grace_s`（默认 60s）内 | `null`（REGISTER 可能还没挂上） |
| 端口解析不到 / 探针自身异常 | `null` |

超时 `health_probe_timeout_s`（默认 3s）。探针证据只含 `url=.../v1/health
status=... source=relay-status|relay-backends|override backend=<槽位名>`，不含 token。

注意：`lease.degraded` / `probe_failures` 描述的是 **Kaggle 平台侧**轮询，
它们仍留在租约记录里，但**不再**参与 `health_ok`——平台侧抖动不等于本机 relay
不健康，反之亦然。

## 3. 逐槽位：不按 backend 名塌陷

5 个槽位都注册为裸名 `kaggle`（P1 要求），但状态文档与日志用 `instance_id`
（= claim `lease_id`，逐槽位唯一）作为差分键：`backends[]` 每槽一行，
`backends[].name` 只是展示名（`kaggle-<account>` / `kaggle-<account>-<slot+1>`）。
同名多行不会互相覆盖，health 事件带 `instance_id`，可定位到具体槽位。

## 4. 日志量：同状态抑制 + 计数，翻转立即记

- 新出现的租约/槽位：`onboard` + 一条 `health`（否则健康槽位永远没有 True 行）。
- 状态翻转（`health_ok` true↔false、或 true/false↔null）：**立即**记一条，
  并带出旧状态被压掉的次数 `suppressed`（日志 `msg` 追加
  `（此前 N 次未记录）`）。
- 状态不变：tick（约 60–68s）只累加待上报计数，不写行；距上一条日志
  `max(60s, 300s)=300s` 时汇总一条带计数的行。计数持久化在
  `provider-status/*.json` 的 `health_suppressed`（逐 `instance_id` → N），
  控制器重启不丢。
- 效果：稳态下每槽位约 5 分钟一条 `health`，而不是每 tick 一条；
  `kaggle-controller.log` 不再被 `health_ok=False` 刷爆。

## 5. 怎么验

```bash
# 逐槽位端口与 /v1/health 实际状态
python3 - <<'PY'
import json,sys; sys.path.insert(0,"harness")
import kaggle_lease as kl, rotation_controller as rc
ports = kl.default_health_backend_ports()
ev = rc.read_relay_target_evidence(None, now=__import__("time").time()) or {}
for b, p in sorted(ports.items()):
    port = (ev.get(b) or {}).get("port") or p
    print(b, port, kl.probe_relay_health("127.0.0.1", port))
PY
# 状态文档里逐槽位 health_ok
python3 -c 'import json,glob;d=json.load(open(glob.glob("**/provider-status/kaggle.json",recursive=True)[0]));[print(b.get("instance_id"),b["state"],b.get("health_ok")) for b in d["backends"]]'
```
