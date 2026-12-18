# COLAB-OKX-SWEEP-WS404-RECHECK-20261218

- 分支：`fix/colab-okx-sweep-ws404-recheck-20261218`
- 基线：`origin/beta` @ `1ae3378`（`docs(kaggle): shaping pushgap 4h report + marker KAGGLE-SHAPING-PUSHGAP-DONE`）
- 工作目录：`/work/colab-lab-ws404-2233`（隔离 clone；broker rewrite + `!cred-git-helper` 已现场核对）
- marker：`COLAB-OKX-SWEEP-WS404-RECHECK-DONE`

## 1. 结论

`801d508`（`fix(lease): stop re-hitting dead kernel on heartbeat/okx sweep`）**已经是 beta 祖先**，因此本任务走“已含 → 定位仍刷屏接缝”的路径，不做语义移植。

祖先核查（clone 内原文，rc=0 即祖先）：

```text
$ git merge-base --is-ancestor 801d508 origin/beta; echo rc=$?
rc=0
$ git log --oneline origin/beta | grep -m1 801d508
b52773c Merge fix/okx-sweep-dead-lease-20261217 (801d508) into beta
```

`ef6ad3c`（gitcred dead-lease 修复）同样已是 `origin/beta` 祖先。

## 2. 残留接缝（根因）

`801d508` 让 heartbeat/okx sweep 在落盘 404 证据后只做“复核推进”，不再重发网络请求；但 gitcred 注入/scrub 路径（`_note_gitcred_remote_failure` / `_gitcred_remote_skip`）仍是**限时指数退避**：

- 404 证据按 `(lease_id, kernel_id)` 记 `until = now + min(1800s, 300s * 2^(n-1))`；
- `until` 到期后，同一死 kernel 会被再次注入/scrub，继续产生 WS404，且上限 1800s 意味着**永久循环**；
- 该 404 证据没有进入 heartbeat/okx sweep 共用的 `kernel_dead_streak`，因此永远不会触发租约注销（`successor_needed`）。

复现测试在修复前原文（`1ae3378` + 新增测试）：

```text
$ python3 -m pytest -q tests/test_gitcred_dead_lease_20261218.py
>       self.assertEqual(len(self.remote), 1, "同一死 kernel 不得因退避到期再次 WS404")
E       AssertionError: 2 != 1 : 同一死 kernel 不得因退避到期再次 WS404
>       self.assertEqual(out.get("kernel_dead_streak"), 1)
E       AssertionError: None != 1
>       self.assertEqual(self.mgr.get("L1").get("kernel_dead_streak"), 0)
E       AssertionError: None != 0
3 failed, 4 passed in 0.57s
```

## 3. 修复（单机制）

只改 `harness/executor_lease.py` 的 dead-kernel 证据机制，并补回归测试：

1. **明确 404/kernel-missing 对同一实例是终态证据**：`until = inf`，不再因时间到期重打同一 kernel；只有换 kernel、租约复活，或一次成功执行证明 kernel 活着才作废。
2. **共享证据**：gitcred 的 404 也进入 heartbeat/okx sweep 共用的 `kernel_dead_streak`（`source=gitcred`），达到阈值由既有复核路径注销租约（`status=lost`、`successor_needed=True`）。
3. **成功即复活**：`_note_gitcred_remote_ok` / 换 kernel / 成功维护调用会清理该实例的 gitcred 熔断与共享 strike，避免误杀健康 kernel。

## 4. 验收

相关测试（修复后）：

```text
$ python3 -m pytest -q tests/test_gitcred_dead_lease_20261218.py tests/test_executor_lease.py
209 passed, 23 subtests passed in 23.37s
```

更大范围回归（所有 lease/rotation/gitcred 相关用例）：

```text
$ python3 -m pytest -q tests/test_*lease*.py tests/test_rotation*.py tests/test_gitcred*.py tests/test_executor_lease.py tests/test_admin_ensure_rotation_gate.py
1142 passed, 2 warnings, 39 subtests passed in 171.17s (0:02:51)
```

## 5. 冒烟（真实启动监控线程 + 公共接口）

脚本：`reports/colab-okx-sweep-ws404-recheck-20261218-smoke.py`（随本报告入分支）。
使用真实 `LeaseManager.start()` 监控线程、真实 `StateStore`、真实 worker/复核线程；仅远端 transport 为离线 stub（无真实 Colab 可用）。两个阶段：

- 阶段一：heartbeat 收到一次离线 WS404 → 复核注销；
- 阶段二：真实公共接口 `ensure_lease_staging()` 连续调用 → 同 kernel 第二次零远端请求 → 成功证据后恢复。

```text
$ timeout 60 python3 reports/colab-okx-sweep-ws404-recheck-20261218-smoke.py; echo rc=$?
lease_heartbeat_failed lease_id=SMOKE1 error=RuntimeError: execute failed: websocket 404 not found
lease_kernel_dead_pending lease_id=SMOKE1 source=heartbeat evidence=404 streak=1/2 (retire_at_threshold=2)
lease_retired_kernel_dead lease_id=SMOKE1 account=primary source=heartbeat evidence=404 streak=2/2 reason=kernel_dead_404 successor_needed=1
remote_calls=1 kernels=['kernel-smoke']
final_status=lost lost_reason=kernel_dead_404 successor_needed=True kernel_dead_streak=2 kernel_dead_source=heartbeat
inflight_after=heartbeat:[] sweep:[]
SMOKE_OK
gitcred_remote_dead_backoff lease_id=CRED1 kernel_id=kernel-cred evidence=404 failures=1 retry_in_s=never suppressed=0
lease_kernel_dead_pending lease_id=CRED1 source=gitcred evidence=404 streak=1/2 (retire_at_threshold=2)
gitcred_codes=['git_credentials_capability_unavailable', 'git_credentials_capability_skipped', 'ok_after_alive'] remote_calls=2 ['capability', 'capability']
gitcred_after_404 streak=1 source=gitcred; after_alive streak=0
GITCRED_SMOKE_OK
rc=0
```

## 6. 新问题

无。

## 7. 环境说明

本次执行期间发生两次会话迁移，前一主机上的隔离目录未保留；本报告的全部证据均来自迁移后在本机重建的 clone，并以已推送分支为准。
