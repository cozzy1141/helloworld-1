#!/usr/bin/env python3
"""GITCRED-DEAD-LEASE-20261218：终态/kernel-404 租约的 gitcred 熔断与退避。

现场：lease 94e8e5f3577f 于 2026-12-17 23:31 retired 后，rotation 的 staging
复审仍每 tick 对同一 kernel 注入/scrub，80 分钟 ``gitcred_capability_failed``
与 ``gitcred_staging_scrub_failed`` 各 116 条 WS404。约束：

- retired/lost 租约零远端请求（不注入、不 scrub、不再刷同租约日志）；
- 同一 kernel 的 404 指数退避；实例键控：同 lease 换 kernel、同名新 lease、
  租约复活都立即恢复，不误杀；
- 活租约行为不变。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import rotation_controller as rc  # noqa: E402
import scheduler as sch  # noqa: E402

NOW = 1_000_000.0
ACCOUNT_TOKEN = "account-token-placeholder"
PROXY_TOKEN = "proxy-token-placeholder"
RELAY_TOKEN = "relay-token-placeholder"
#: 明显占位 capability，不是任何真实凭据。
CRED_ENV = {
    "BRIDGE_CRED_URL": "https://cred.invalid/broker",
    "BRIDGE_CRED_TOKEN": "cbt_placeholder-not-a-real-token-0001",
    "BRIDGE_CRED_EXPIRES": "2026-12-18T12:00:00Z",
    "BRIDGE_CRED_MAX_EXPIRES": "2026-12-18T20:00:00Z",
    "BRIDGE_CRED_ID": "cap-placeholder-1",
    "BRIDGE_CRED_LANE": "lane-placeholder",
    "BRIDGE_CRED_LEASE": "lease-placeholder",
}
CAPABILITY_MARKER = "__GITCRED_CAPABILITY__"
SCRUB_MARKER = "__GITCRED_SCRUB__"
WS404 = "execute failed: websocket 404 not found"


class GitCredDeadLeaseManagerTest(unittest.TestCase):
    """LeaseManager 层：终态零请求 + 404 退避 + 实例键控边界。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._saved_env = {
            k: os.environ.get(k) for k in (gc.CAPABILITY_ENV, *gc.CAPABILITY_KEYS)
        }
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        self.store = sch.StateStore(self.base / "state.json")
        self.clock = [NOW]
        self.remote: list[tuple[str, str]] = []
        self.fail_remote = False

        def execute(
            proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
        ):
            if CAPABILITY_MARKER in code:
                kind = "capability"
            elif SCRUB_MARKER in code:
                kind = "scrub"
            else:  # pragma: no cover - 本测试只应触发两种 gitcred cell
                kind = "other"
            self.remote.append((kind, kernel_id))
            if self.fail_remote:
                raise RuntimeError(WS404)
            if kind == "capability":
                return (
                    CAPABILITY_MARKER + ' {"mode": "capability", "helper": "!cred-git-helper"}',
                    "",
                    0,
                )
            return (
                SCRUB_MARKER + ' {"removed": [], "absent": [], "helper_unset": []}',
                "",
                0,
            )

        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: ACCOUNT_TOKEN,
            relay_token=RELAY_TOKEN,
            config=el.LeaseConfig(
                bridge_url="https://colab.example/dl/bridge/deadbeef",
                bridge_sha256="deadbeef",
                ttl_s=3600,
                monitor_interval_s=0.02,
                sync_workspace=False,
                workspace_src_root=str(self.base),
            ),
            allocate=lambda *a, **k: {
                "endpoint": "m-s-test",
                "proxy_url": "https://proxy.invalid",
                "proxy_token": PROXY_TOKEN,
            },
            start_keepalive=lambda *a, **k: None,
            create_session=lambda *a, **k: "kernel-1",
            execute_code=execute,
            unassign=lambda *a, **k: None,
            allocate_existing=lambda *a, **k: {},
            now=lambda: self.clock[0],
        )

    def tearDown(self):
        self.mgr.shutdown()
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def _seed(
        self,
        lease_id: str = "L1",
        *,
        status: str = el.LEASE_ACTIVE,
        name: str = "colab",
        kernel_id: str = "kernel-1",
    ) -> None:
        now = self.clock[0]
        self.store.add_lease(
            {
                "id": lease_id,
                "account": "primary",
                "status": status,
                "accelerator": "CPU",
                "name": name,
                "role": "active",
                "created": now - 100,
                "started": now - 90,
                "updated": now - 90,
                "expires_at": now + 3600,
                "endpoint": "m-s-test",
            }
        )
        self.mgr._live[lease_id] = {
            "token": ACCOUNT_TOKEN,
            "endpoint": "m-s-test",
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "kernel_id": kernel_id,
            "keepalive": None,
        }

    def _inject(self, lease_id: str = "L1") -> bool:
        live = dict(self.mgr._live.get(lease_id) or {})
        try:
            return bool(
                self.mgr._inject_gitcred_capability(
                    lease_id, live, backend_name="colab"
                )
            )
        except el.GitCredCapabilityMissing:
            return False

    def _scrub(self, lease_id: str = "L1") -> dict:
        live = dict(self.mgr._live.get(lease_id) or {})
        return self.mgr.scrub_gitcred_staging(
            lease_id, live, backend_name="colab"
        )

    # —— FAIL_TO_PASS：retired/lost 后不再 WS404 ——

    def test_retired_lease_makes_no_remote_gitcred_calls(self):
        self._seed(status=el.LEASE_LOST)
        self.assertFalse(self._inject())
        self.assertFalse(self._inject())
        self.assertFalse(self._scrub().get("ok"))
        self.assertEqual(self.remote, [], "retired 租约不得再发注入/scrub cell")

    def test_404_backoff_suppresses_same_kernel_then_recovers(self):
        self._seed()
        self.fail_remote = True
        self.assertFalse(self._inject())
        # 首次 404 只发一个注入 cell；失败后的 scrub 被同一退避挡下。
        self.assertEqual(len(self.remote), 1)
        self.assertFalse(self._inject())
        self.assertEqual(len(self.remote), 1, "退避窗口内不得重复 WS404")
        # 明确 404 证据对同一 (lease, kernel) 实例是终态的：时间越过最大
        # 退避也不得再打同一死 kernel（旧实现 30min 后会无限重试）。
        self.clock[0] += el.GITCRED_DEAD_BACKOFF_MAX_S * 10
        self.assertFalse(self._inject())
        self.assertEqual(len(self.remote), 1, "同一死 kernel 不得因退避到期再次 WS404")
        # 只有“证明还活着”（心跳/探活成功）或换 kernel 才恢复。
        self.fail_remote = False
        self.mgr._note_kernel_alive("L1", source="heartbeat")
        self.assertTrue(self._inject())
        self.assertEqual(len(self.remote), 2)
        self.assertTrue(self._inject(), "成功后应清零退避")
        self.assertEqual(len(self.remote), 3)

    def test_404_feeds_shared_kernel_dead_and_recheck_retires(self):
        """gitcred 的 404 证据进入共享 strike，复核只推进判定不再发请求。"""
        self._seed()
        self.fail_remote = True
        self.assertFalse(self._inject())
        out = self.mgr.get("L1")
        self.assertEqual(out.get("kernel_dead_streak"), 1)
        self.assertEqual(out.get("kernel_dead_source"), "gitcred")
        self.assertEqual(out.get("kernel_dead_reason"), "404")
        self.clock[0] += el.KERNEL_DEAD_RECHECK_S + 1
        rec = self.mgr.get("L1")
        self.assertTrue(self.mgr._maybe_okx_sweep(rec, self.clock[0]))
        deadline = time.time() + 5.0
        while time.time() < deadline and "L1" in self.mgr._sweeping:
            time.sleep(0.01)
        out = self.mgr.get("L1")
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertTrue(out.get("successor_needed"))
        self.assertEqual(len(self.remote), 1, "复核不得再发 WS404")

    def test_revived_lease_clears_terminal_skip(self):
        self._seed(status=el.LEASE_LOST)
        self.assertFalse(self._inject())
        self.assertEqual(self.remote, [])
        self.store.update_lease("L1", status=el.LEASE_ACTIVE)
        self.assertTrue(self._inject(), "复活（terminal→active）不得被旧记录误杀")
        self.assertEqual(len(self.remote), 1)

    # —— 边界：实例键控，不误杀新 kernel/新租约同名 ——

    def test_new_kernel_on_same_lease_is_not_suppressed(self):
        self._seed()
        self.fail_remote = True
        self._inject()
        self.assertEqual(len(self.remote), 1)
        self.mgr._live["L1"]["kernel_id"] = "kernel-2"
        self.fail_remote = False
        self.assertTrue(self._inject())
        self.assertEqual(self.remote[-1], ("capability", "kernel-2"))
        # 换 kernel 后旧实例的共享 dead 证据也必须作废，不能误杀新 kernel。
        self.assertEqual(self.mgr.get("L1").get("kernel_dead_streak"), 0)

    def test_new_lease_with_same_name_is_not_suppressed(self):
        self._seed("L1")
        self.fail_remote = True
        self._inject()
        self.fail_remote = False
        self._seed("L2", kernel_id="kernel-2")
        self.assertTrue(self._inject("L2"), "同名新实例必须按 lease_id 独立放行")
        self.assertEqual(self.remote[-1], ("capability", "kernel-2"))


class _RotationLeaseManager:
    """rotation 复审用的最小 manager：记录 staging 复审调用。"""

    def __init__(self, rows):
        self.rows = [dict(r) for r in rows]
        self.calls: list[tuple] = []
        self.staging_error: Exception | None = None

    def list(self):
        return [dict(r) for r in self.rows]

    def ensure_lease_staging(self, lease_id):
        self.calls.append(("ensure_lease_staging", lease_id))
        if self.staging_error is not None:
            raise self.staging_error
        return {"lease_id": lease_id, "ls_remote_rc": 0}


class RotationDeadStagingRetryTest(unittest.TestCase):
    """RotationController 层：blocked 复审不得对 lost 租约反复跑 gitcred。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.config_path.write_text(json.dumps({"enabled": True}))

    def tearDown(self):
        self._tmp.cleanup()

    def _controller(self, mgr):
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.dir / "state" / "rotation.json",
            proxy_control_path=self.dir / "state" / "colab-proxy.json",
            proxy_status_path=self.dir / "state" / "colab-proxy-status.json",
            now=lambda: NOW,
        )

    def test_retry_blocked_staging_drops_lost_lease(self):
        row = {
            "id": "L2",
            "account": "cozzy1141",
            "name": "colab-b",
            "status": el.LEASE_LOST,
            "role": "warm",
            "created": NOW - 100,
            "started": NOW - 90,
            "expires_at": NOW - 10,
            "draining": False,
            "finished": NOW - 5,
        }
        mgr = _RotationLeaseManager([row])
        mgr.staging_error = el.LeaseError(
            "WS404 kernel not found", "git_credentials_kernel_backoff"
        )
        ctl = self._controller(mgr)
        ctl._staging_blocked = {"colab-b": "L2"}
        ctl._retry_blocked_staging(NOW)
        self.assertEqual(mgr.calls, [], "lost 租约不得再进 staging/gitcred 复审")
        self.assertEqual(ctl._staging_blocked, {})


if __name__ == "__main__":
    unittest.main()
