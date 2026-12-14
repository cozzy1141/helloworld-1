# 旧租约 bridge 刷新 + capability fail-closed 根因修复（2026-12-15）

## 现象

- canary v6/v7 blocked：旧租约仍跑 bridge `30bf976`（sha `9ed8b09585e0`），
  远端无 `BRIDGE_CRED_*`、无 `cred-git-helper`，日志报
  `gitcred_capability_failed ... helper missing`，但 lane 仍经 staged
  `store --file=/work/gitcred-stage/.git-credentials` 正常 clone/派发。
- 控制面 artifact 已是 `6f9dc9a`，admin 已刷新 `lease_config.bridge_sha256`。

## 根因

1. **旧租约不会刷新 bridge artifact**：`ensure_bridge()`（sha 校验/下载）与
   `ensure_bridge_cred_shims()`/`bridge cred install` 只存在于 bootstrap 模板，
   仅在 create/bootstrap 时执行一次。`LeaseManager._monitor_loop` 只有探活、
   TTL/轮换、workspace sync 等，没有比较 `cfg.bridge_sha256` 与本 lease
   `bridge_sha256`，也没有检查 `/v1/health` 的 `bridge_version`/`cred_plane`/
   `cred_helper`。admin 的 `_refresh_bridge_sha()` 只更新控制面 lease_config
   和后续 bootstrap 用的 URL/sha，不会推送到已 live 的旧租约，因此旧租约
   永久停在旧二进制。
2. **capability fail-closed 失败后仍落回 staged**：旧 bridge 无 `cred`
   子命令时 `ensure_bridge_cred_shims()` 走 continue-and-degrade，只打印
   `bridge cred install degraded` 并继续启动；旧 lease 的 `/work/gitcred-stage`
   与 `~/.gitconfig` store 指针未清。之后 capability 注入因 helper 缺失在
   `ensure_git_cred_capability()` 写配置/scrub 之前抛错，调用方只把异常抛出，
   未把 active 租约标成 `degraded`/`draining`，发布视图仍健康；bridge 继续把
   新会话派到该租约，而远端 staged 文件与 store helper 仍在，于是静默使用
   staged PAT。
3. **ensure_bridge/refresh 何时发生**：原先只在 create/bootstrap（provider
   kernel-blocking / Colab 模板）与重启 bootstrap 中发生；现在增加 monitor
   探活前的显式漂移刷新：sha 变化，或 capability 模式下 `/v1/health` 报旧
   bridge 字段（缺 `bridge_version` / `cred_plane` 无 `dispatch-env` /
   `cred_helper=false`）。刷新复用 `_restart_serve`（有界 timeout `[1,300]`、
   单飞、恒 `include_blocking_wait=False`），先注入七值并 scrub staged
   （`require_helper=False`），再重跑 bootstrap 校验 sha、下载新 bridge、执行
   `bridge cred install`，最后校验 cred marker 与刷新后 `/v1/health`。

## 修复

- `harness/executor_lease.py`
  - `_maybe_refresh_bridge()`：检测 `bridge_sha_drift` 与
    `capability_health:*`；能力缺失/无 live kernel 直接显式失败，不走 PAT。
  - `_prime_gitcred_capability_for_refresh()`：七值校验 + `injection_code(require_helper=False)`
    + scrub；缺键/注入失败 `capability_missing:*`/`capability_prime_failed:*`。
  - `_verify_bridge_refresh_stdout()`：校验 `__BRIDGE_CRED_INSTALL__`
    （degraded 即失败）、`__BRIDGE_CRED_READINESS__`、`__BRIDGE_CRED_DOCTOR__`、
    `__BRIDGE_GITCRED__` 必须为 capability。
  - 任一步失败 → `_mark_bridge_refresh_failed()`：经 `_update_if` 写
    `degraded=True`、`draining=True`、`drain_reason=bridge_refresh_failed`、
    `bridge_refresh_state=failed`、error/drift/from/to，发布给 bridge 停接新
    会话；lease 仍 active 供探活/轮换，探活成功也不会清掉 fail-closed 标记。
  - capability 注入失败统一 `_mark_gitcred_capability_fail_closed()`：
    `degraded=True`、`draining=True`、`drain_reason=gitcred_capability_missing`、
    `capability_fail_closed=True`，并额外执行纯 scrub（删 staged 副本 + store
    指针，不依赖 helper/不读凭据内容），彻底断掉回退路径。
  - 成功后写回 `bridge_sha256`/`bridge_version`/`bridge_refresh_*`，清
    degraded/error，并记 `lease_bridge_refreshed`；默认关的 PAT/staging 路径
    逐字节保持不变（原代码路径未改，新逻辑仅在 sha 漂移或 capability 模式触发）。
- `tests/test_lease_bridge_refresh_20261215.py`：10 个离线回归用例覆盖 sha 漂移
  经 `_probe_active` 刷新、刷新失败 degraded+draining 且发布文件同步、capability
  先注入/scrub 再 bootstrap + 凭据值不进日志/state、cred install degraded
  fail-closed、缺键 fail-closed（无 bootstrap 且仍 scrub）、旧 `/v1/health`
  同 sha 触发刷新、刷新后 health 仍旧 fail-closed、staging capability 失败标
  drain、刷新复用有界 timeout、重启在途单飞跳过。

## 验证

- `python3 -m pytest -q tests/test_lease_bridge_refresh_20261215.py` → 10 passed
- `tests/test_executor_lease.py tests/test_gitcred_capability.py
  tests/test_colab_cred_helper_install_20261215.py` + 新用例 → 217 passed
- `tests/test_rotation_controller.py tests/test_claim.py
  tests/test_bootstrap_sha_hardfail.py` → 271 passed
- 相关合集（含新增 10 用例）：488 passed, 23 subtests passed。

## 隔离与限制

- 隔离树：`/work/cred-lease-refresh-20261215-184515-333245/`；tmp：
  `/tmp/lane-cred-lease-refresh-20261215-184515-333245`
- Gate0 hostname：`b51f99380cf3`（≠ `hcss-ecs-47d5`）
- 仅推分支 `fix/lease-bridge-refresh-20261215`，未合并 beta/main，未部署。
