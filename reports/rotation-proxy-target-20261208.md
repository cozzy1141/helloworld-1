# rotation proxy target 选择修复（2026-12-08）

状态：进行中（分支-only；不合 main、不部署、不重启线上 proxy）

- 分支：`fix/rotation-proxy-target-20261208`
- 基线：`main` @ `577345d08fd1dde24b9c6793bb4deb4bad8a52c1`
- 远端：`https://github.com/stickland1101/colab-lab.git`（Gate0 `ls-remote HEAD` rc=0）
- 工作目录：`/tmp/rotation-proxy-target-20261208`（独立 sparse clone）
- 完成标记待写：`ROTATION-PROXY-TARGET-DONE`

## 1. 根因

- 2026-12-08 06:20-06:31 CST 实查：control `colab-proxy.json` generation=8664
  target=`colab-a`（05:39 应用），19006 无执行端（503 空响应），proxy19000 从
  05:50 起 503；临时人工写 generation=8665 target=`colab-i` 后根 200 恢复。
- relay group 18881 agents=2，执行端实际连在 `colab`(19002) 与 `colab-i`(19017)，
  bridge `/v1/health` 均 200；`rotation.json` active lease 9090012ba196 status=active ok、
  warm `colab-i` ok，capacity.serviceable=2，但 proxy 视图仍 `colab-a`/8664。
- 两个叠加缺陷：
  1. `_ensure_proxy_target()` 只按 lease.status 与账号映射选 target；
     `_resolve_proxy_target()` 把实际 serve 注册名 `colab` 映射回 `colab-a`，
     即使 19006 已无执行端也不 retarget。
  2. 控制器内存 proxy 视图只在启动时读 control；人工写 8665 后仍持
     8664/`colab-a`，draining 交接时可能把坏 target 写回并 bump generation。

## 2. 改动文件

- `harness/rotation_controller.py`：
  - 新增 `read_relay_target_evidence()`：解析 relay-status 的 backend_states/agents，
    `connected` 三态（True/False/未知），过期或缺失返回 None（fail-safe）。
  - 新增 `_refresh_proxy_view_from_control()`：每 tick 同步更高 generation 的
    控制文件写入，避免覆盖人工修复。
  - 新增 `_load_target_evidence()` / `_backend_executor_verdict()`：把租约实际
    backend 补进代理上游表，relay 证据 + `/v1/health` 探活联合判活。
  - 改写 `_ensure_proxy_target()`：当前 target 明确无执行端时，按 active → warm
    顺序切到有连接执行端的 backend；target 健康且 generation 已确立时不写。
  - `proxy_upstreams()` 合并 relay 证据补名；未知 target 校验允许已写入 control
    的名字（relay 证据短暂过期不抖动）。
- `tests/test_rotation_proxy_target.py`：新增 4 个离线确定性用例（见 §3）。
- 本报告 `reports/rotation-proxy-target-20261208.md`。

<!-- SECTIONS-PENDING -->
