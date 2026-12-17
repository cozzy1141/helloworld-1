#!/usr/bin/env python3
"""existing-lease cred refresh 离线测试（tests/test_cred_existing_lease_refresh_20261215.py）。

覆盖：旧租约 shim 安装、已最新 no-op/幂等、退避/限速/force、与租约年龄无关的
分发前七值注入、缺 capability fail-closed 不回退 PAT/staged、在飞 lane 时
不强重启/不回收租约。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import scheduler as sch  # noqa: E402

TOKEN = "ya29.refresh-test-account-token"
RELAY_TOKEN = "relay-token-refresh-test"
PROXY_TOKEN = "proxy-token-refresh-test"
EXPECTED_VERSION = "br-20261215"
CRED_ENV = {
    "BRIDGE_CRED_URL": "https://cred.invalid/broker",
    "BRIDGE_CRED_TOKEN": "cbt_placeholder-not-a-real-token-0001",
    "BRIDGE_CRED_EXPIRES": "2099-01-01T12:00:00Z",
    "BRIDGE_CRED_MAX_EXPIRES": "2099-01-01T20:00:00Z",
    "BRIDGE_CRED_ID": "cap-placeholder-1",
    "BRIDGE_CRED_LANE": "lane-placeholder",
    "BRIDGE_CRED_LEASE": "lease-placeholder",
}
CAPABILITY_MARKER = "__GITCRED_CAPABILITY__"
SCRUB_MARKER = "__GITCRED_SCRUB__"
REFRESH_MARKER = "__CRED_REFRESH__"
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_NODE__ 22.23.4\n"
    "__BRIDGE_PI__ 1.8.0\n"
    "__BRIDGE_STATE__ cached\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)


def healthy_doc(**overrides):
    doc = {
        "ok": True,
        "bridge_version": EXPECTED_VERSION,
        "cred_plane": ["dispatch-env", "git-helper", "lease"],
        "cred_helper": True,
        "cred_lease": True,
        "active": 0,
        "queued": 0,
        "sessions": 0,
        "resumable_sessions": 0,
        "suspended": 0,
    }
    doc.update(overrides)
    return doc


class RefreshRuntime:
    def __init__(self):
        self.execs: list[str] = []
        self.refresh_codes: list[str] = []
        self.injections: list[str] = []
        self.allocate_calls: list[tuple] = []
        self.unassigns: list[tuple] = []
        self.endpoint = "m-s-refresh"
        self.serve_doc = healthy_doc()
        self.refresh_ok = True
        self.mutate_on_refresh = True
        self.refresh_calls = 0
        self.report_override: dict | None = None

    def allocate(self, token, accelerator, notebook_hash=None):
        self.allocate_calls.append((token, accelerator, notebook_hash))
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
        }

    def allocate_existing(self, token, accelerator, notebook_hash=None, *, endpoint=""):
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "reused": True,
        }

    def start_keepalive(self, token, endpoint):
        return threading.Event()

    def create_session(self, proxy_url, proxy_token):
        return "kernel-1"

    def serve_health(self, name):
        return dict(self.serve_doc)

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        self.execs.append(code)
        if "ensure_bridge_cred_shims" in code and REFRESH_MARKER in code:
            self.refresh_calls += 1
            self.refresh_codes.append(code)
            if not self.refresh_ok:
                return "", "refresh failed", 1
            if self.mutate_on_refresh:
                self.serve_doc["bridge_version"] = EXPECTED_VERSION
                self.serve_doc["cred_helper"] = True
                self.serve_doc["cred_lease"] = True
                self.serve_doc["cred_plane"] = ["dispatch-env", "git-helper", "lease"]
            report = {
                "ok": True,
                "bridge_version": EXPECTED_VERSION,
                "bridge": {"state": "cached"},
                "install": {"state": "installed"},
                "helper_found": True,
                "lease_found": True,
            }
            if self.report_override is not None:
                report = dict(self.report_override)
            return (
                REFRESH_MARKER + " " + json.dumps(report, sort_keys=True),
                "",
                0,
            )
        if CAPABILITY_MARKER in code:
            self.injections.append(code)
            return (
                CAPABILITY_MARKER
                + " "
                + json.dumps(
                    {
                        "mode": "capability",
                        "keys": sorted(gc.CAPABILITY_KEYS),
                        "helper": "!cred-git-helper",
                        "configs": ["/root/.gitconfig", "/tmp/.gitconfig"],
                        "scrub": {
                            "removed": ["/work/gitcred-stage"],
                            "absent": [],
                            "helper_unset": ["/root/.gitconfig"],
                        },
                    },
                    sort_keys=True,
                ),
                "",
                0,
            )
        if SCRUB_MARKER in code:
            return (
                SCRUB_MARKER
                + " "
                + json.dumps(
                    {"removed": [], "absent": [], "helper_unset": []},
                    sort_keys=True,
                ),
                "",
                0,
            )
        if "__BRIDGE_PI_PROBE__" in code:
            return (
                'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, '
                '"output": "bridge serve"}\n'
                "__BRIDGE_PI_PROBE__ "
                + json.dumps(
                    {
                        "ok": True,
                        "missing": False,
                        "version": "1.8.0",
                        "expected": "1.8.0",
                        "warning": "",
                        "repair_attempted": False,
                        "repair": "",
                        "repair_ok": False,
                    },
                    sort_keys=True,
                )
                + "\n",
                "",
                0,
            )
        if "__BRIDGE_PROBE__" in code:
            return (
                'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, '
                '"output": "bridge serve"}\n',
                "",
                0,
            )
        return OK_STDOUT, "", 0

    def unassign(self, token, endpoint):
        self.unassigns.append((token, endpoint))


class CredExistingLeaseRefreshTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        tracked = (
            gc.CAPABILITY_ENV,
            gc.LEASE_ENV_FILE_ENV,
            gc.LEASE_BOOTSTRAP_ENV,
            *gc.LEASE_SPEC_ENVS,
            "BRIDGE_CRED_REQUIRED_VERSION",
            "FAKE_BRIDGE_CFG",
            "FAKE_BRIDGE_LOG",
            "FAKE_HOME_MAP",
            *gc.CAPABILITY_KEYS,
        )
        self._saved_env = {k: os.environ.get(k) for k in tracked}
        self._saved_path = os.environ.get("PATH")
        for key in tracked:
            os.environ.pop(key, None)
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.base / "missing.env")
        os.environ.update(CRED_ENV)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = RefreshRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            bridge_version=EXPECTED_VERSION,
            gitcred_capability=True,
            cred_refresh_backoff_s=300.0,
            cred_refresh_max_per_round=4,
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            workspace_src_root=str(self.base),
        )
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
            serve_health=self.rt.serve_health,
        )

    def tearDown(self):
        try:
            self.mgr.shutdown()
        except Exception:  # noqa: BLE001
            pass
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if self._saved_path is not None:
            os.environ["PATH"] = self._saved_path
        gc.reset_renew_backoff()
        self._tmp.cleanup()

    def _fake_bridge(self, cfg=None):
        from test_cred_refresh_resign_20261217 import FakeBridge

        fake = FakeBridge(self.base / "fakebridge", cfg or {})
        fake.save_env()
        self.cfg.bridge_install_path = str(fake.bridge)
        return fake

    def _expire_environ(self):
        os.environ["BRIDGE_CRED_TOKEN"] = "cbt_old-expired-token-0001"
        os.environ["BRIDGE_CRED_EXPIRES"] = "2020-01-01T00:00:00Z"
        os.environ["BRIDGE_CRED_MAX_EXPIRES"] = "2020-01-01T06:00:00Z"
        os.environ["BRIDGE_CRED_ID"] = "cap-old-expired-1"
        gc.reset_renew_backoff()

    def _create(self):
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.rt.refresh_calls = 0
        self.rt.refresh_codes.clear()
        self.rt.injections.clear()
        self.rt.allocate_calls.clear()
        self.rt.unassigns.clear()
        return rec

    def test_old_lease_refresh_installs_shims_and_injects(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        res = self.mgr.refresh_active_leases()
        self.assertEqual(len(res), 1)
        item = res[0]
        self.assertEqual(item["lease_id"], rec["id"])
        self.assertEqual(item["result"], "ok")
        self.assertEqual(item["action"], "refresh_shims")
        self.assertEqual(item["new_version"], EXPECTED_VERSION)
        self.assertEqual(self.rt.refresh_calls, 1)
        code = self.rt.refresh_codes[0]
        self.assertIn(REFRESH_MARKER, code)
        self.assertIn("ensure_bridge_cred_shims", code)
        self.assertIn(EXPECTED_VERSION, code)
        # 刷新脚本不含任何 capability 值，也不落盘 staged PAT。
        self.assertNotIn(CRED_ENV["BRIDGE_CRED_TOKEN"], code)
        self.assertNotIn("/work/gitcred-stage/.git-credentials", code)
        self.assertGreaterEqual(len(self.rt.injections), 1)
        for value in CRED_ENV.values():
            self.assertIn(value, self.rt.injections[-1])

    def test_already_latest_is_noop_idempotent(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc()
        res = self.mgr.refresh_active_leases()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["result"], "noop")
        self.assertFalse(res[0]["attempted"])
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertEqual(self.rt.injections, [])
        # 重复调用（含 force）也零副作用。
        self.assertEqual(self.mgr.refresh_active_leases()[0]["result"], "noop")
        self.assertEqual(self.mgr.refresh_lease_credentials(rec["id"], force=True)["result"], "noop")
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertEqual(self.rt.injections, [])
        self.assertEqual(self.rt.unassigns, [])

    def test_version_mismatch_restarts_serve_when_idle(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(bridge_version="old-ver", active=0)
        self.rt.execs.clear()
        res = self.mgr.refresh_lease_credentials(rec["id"])
        self.assertEqual(res["result"], "ok")
        self.assertEqual(res["action"], "refresh_restart")
        self.assertEqual(res["new_version"], EXPECTED_VERSION)
        self.assertEqual(self.rt.refresh_calls, 1)
        self.assertTrue(any("__BRIDGE_BOOTSTRAP__" in code for code in self.rt.execs))
        self.assertEqual(self.rt.unassigns, [])
        self.assertGreaterEqual(len(self.rt.injections), 1)

    def test_rate_limit_backoff_and_force(self):
        rec = self._create()
        extra = dict(rec)
        extra["id"] = "lease-extra"
        extra["name"] = "primary"
        self.store.add_lease(extra)
        # 版本不匹配需要重启，但 active>0：本轮跳过且不重启；先验证单轮上限。
        self.rt.serve_doc = healthy_doc(bridge_version="old-ver", active=1)
        first = self.mgr.refresh_active_leases(max_refreshes=1)
        self.assertEqual(len(first), 1)
        self.assertEqual(first[0]["reason"], "lanes_in_flight")
        self.assertTrue(first[0]["attempted"])
        # 同一租约退避期内跳过；另一个租约不被第一条的退避阻塞。
        second = self.mgr.refresh_active_leases(max_refreshes=5)
        self.assertEqual(second[0]["lease_id"], rec["id"])
        self.assertEqual(second[0]["result"], "skipped")
        self.assertEqual(second[0]["reason"], "backoff")
        self.assertFalse(second[0]["attempted"])
        self.assertEqual(second[1]["lease_id"], "lease-extra")
        self.assertEqual(second[1]["reason"], "lanes_in_flight")
        # force 绕过退避但不绕过在途/在飞判定，且不重启。
        forced = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertTrue(forced["attempted"])
        self.assertEqual(forced["reason"], "lanes_in_flight")
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertEqual(self.rt.unassigns, [])

    def test_env_injection_independent_of_age(self):
        rec = self._create()
        # 把租约改老，健康面已最新：分发前仍必须现注入/校验七值。
        self.store.update_lease(rec["id"], created_at=1.0, updated=1.0)
        self.rt.serve_doc = healthy_doc()
        prepared = self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertEqual(prepared["mode"], gc.MODE_CAPABILITY)
        self.assertEqual(prepared["capability_keys"], 7)
        self.assertFalse(prepared["pat_staging"])
        self.assertTrue(prepared["injected"])
        self.assertIsNone(prepared["refresh"])
        self.assertEqual(len(self.rt.injections), 1)
        code = self.rt.injections[-1]
        for key, value in CRED_ENV.items():
            self.assertIn(key, code)
            self.assertIn(value, code)
        self.assertNotIn("/work/gitcred-stage/.git-credentials", code)
        self.assertEqual(self.rt.refresh_calls, 0)

    def test_missing_capability_fails_closed_no_pat_fallback(self):
        rec = self._create()
        for key in gc.CAPABILITY_KEYS:
            os.environ.pop(key, None)
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        self.rt.execs.clear()
        with self.assertLogs(el.logger, level="INFO") as cm:
            with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
                self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_MISSING_CODE)
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertFalse(
            any("/work/gitcred-stage/.git-credentials" in code or "store --file=" in code for code in self.rt.execs)
        )
        self.assertFalse(any(CRED_ENV["BRIDGE_CRED_TOKEN"] in line for line in cm.output))
        self.assertTrue(any("lease_cred_refresh" in line for line in cm.output))
        self.assertTrue(any("failed" in line and "cred" in line for line in cm.output))

    def test_inflight_lane_never_restarts_or_reclaims(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(bridge_version="old-ver", active=2)
        self.rt.execs.clear()
        with self.assertLogs(el.logger, level="INFO") as cm:
            res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "skipped")
        self.assertEqual(res["reason"], "lanes_in_flight")
        self.assertTrue(res["attempted"])
        self.assertEqual(self.rt.unassigns, [])
        self.assertEqual(self.rt.allocate_calls, [])
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertFalse(
            any("__BRIDGE_BOOTSTRAP__" in code and "kill" in code for code in self.rt.execs)
        )
        self.assertFalse(any(CAPABILITY_MARKER in code for code in self.rt.execs))
        joined = "\n".join(cm.output)
        self.assertIn("lease_cred_refresh", joined)
        self.assertIn("lanes_in_flight", joined)

    def test_inflight_prepare_gate_fails_closed_without_restart(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(bridge_version="old-ver", sessions=1)
        self.rt.execs.clear()
        with self.assertRaises(el.GitCredCapabilityMissing):
            self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertEqual(self.rt.unassigns, [])
        self.assertEqual(self.rt.allocate_calls, [])
        self.assertEqual(self.rt.refresh_calls, 0)


    # —— trigger root-cause hardening (2026-12-15) ——

    def test_expected_version_env_overrides_stale_config(self):
        rec = self._create()
        self.cfg.bridge_version = "old-local-version"
        os.environ["BRIDGE_CRED_REQUIRED_VERSION"] = EXPECTED_VERSION
        # Lane already at env-pinned version: must be treated as current, not
        # forced to downgrade/restart to the stale local config version.
        self.rt.serve_doc = healthy_doc(bridge_version=EXPECTED_VERSION)
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "noop")
        self.assertEqual(self.rt.refresh_calls, 0)
        # Lane at old local version must be stale relative to env pin.
        self.rt.serve_doc = healthy_doc(bridge_version="old-local-version")
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "ok")
        self.assertEqual(self.rt.refresh_calls, 1)

    def test_unknown_expected_version_triggers_refresh_not_current(self):
        rec = self._create()
        self.cfg.bridge_version = ""
        os.environ.pop("BRIDGE_CRED_REQUIRED_VERSION", None)
        self.rt.serve_doc = healthy_doc(bridge_version=EXPECTED_VERSION)
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "ok")
        self.assertEqual(self.rt.refresh_calls, 1)
        self.assertIn("expected_version_unknown", res["stale_reason"])

    def test_post_refresh_still_stale_fails_closed(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(bridge_version="old-ver")
        self.rt.mutate_on_refresh = False
        with self.assertLogs(el.logger, level="INFO") as cm:
            res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "failed")
        self.assertTrue(res["reason"].startswith("post_refresh_stale:"))
        self.assertEqual(self.rt.refresh_calls, 1)
        self.assertIn("post_refresh_stale", "\n".join(cm.output))
        # Dispatch gate must also fail closed (not silently inject/fall through).
        with self.assertLogs(el.logger, level="INFO") as cm2:
            with self.assertRaises(el.GitCredCapabilityMissing):
                self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertTrue(any("lease_cred_refresh" in line for line in cm2.output))

    def test_refresh_report_degraded_old_bridge_fails_closed(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        self.rt.report_override = {
            "ok": False,
            "reason": "cred_install_cred-subcommand-unavailable",
            "bridge_version": "30bf976",
            "install": {"state": "degraded", "reason": "cred-subcommand-unavailable"},
            "helper_found": False,
            "lease_found": False,
        }
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "failed")
        self.assertIn("cred_install_cred-subcommand-unavailable", res["reason"])
        self.assertFalse(res["injected"])

    def test_refresh_report_doctor_and_install_output_visible_redacted(self):
        rec = self._create()
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        fake_token = CRED_ENV["BRIDGE_CRED_TOKEN"]
        doctor_output = (
            "[FAIL] env 1/7 keys missing=BRIDGE_CRED_TOKEN token=" + fake_token
        )
        self.rt.report_override = {
            "ok": False,
            "reason": "cred_doctor_failed",
            "doctor": {"ok": False, "output": doctor_output},
            "install": {"state": "installed"},
            "helper_found": False,
            "lease_found": False,
        }
        with self.assertLogs(el.logger, level="INFO") as cm:
            res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "failed")
        self.assertIn("env 1/7 keys missing=BRIDGE_CRED_TOKEN", res["reason"])
        self.assertNotIn(fake_token, res["reason"])
        joined = "\n".join(cm.output)
        self.assertIn("env 1/7 keys missing=BRIDGE_CRED_TOKEN", joined)
        self.assertNotIn(fake_token, joined)
        self.assertIn("lease_cred_refresh_doctor_output", joined)

        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        install_output = "[FAIL] install shim conflict token=" + fake_token
        self.rt.report_override = {
            "ok": False,
            "reason": "cred_install_cred-subcommand-unavailable",
            "install": {
                "state": "degraded",
                "reason": "cred-subcommand-unavailable",
                "output": install_output,
            },
            "helper_found": False,
            "lease_found": False,
        }
        with self.assertLogs(el.logger, level="INFO") as cm2:
            res2 = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res2["result"], "failed")
        self.assertIn("cred_install_cred-subcommand-unavailable", res2["reason"])
        self.assertIn("[FAIL] install shim conflict", res2["reason"])
        self.assertNotIn(fake_token, res2["reason"])
        joined2 = "\n".join(cm2.output)
        self.assertNotIn(fake_token, joined2)
        self.assertIn("lease_cred_refresh_install_output", joined2)

    def test_prepare_dispatch_fails_closed_on_unreachable_or_bad_health(self):
        rec = self._create()
        # Injected health returns None -> unreachable; old code silently skipped
        # stale check and injected anyway.
        self.mgr.serve_health = lambda name: None
        with self.assertLogs(el.logger, level="INFO") as cm:
            with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
                self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertIn("serve_unreachable", str(ctx.exception))
        self.assertTrue(any("serve_unreachable" in line for line in cm.output))
        # Valid doc with ok=false -> fail closed too.
        self.rt.serve_doc = healthy_doc(ok=False)
        self.mgr.serve_health = lambda name: dict(self.rt.serve_doc)
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx2:
            self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertIn("serve_not_ok", str(ctx2.exception))

    def test_prepare_dispatch_fails_closed_when_health_surface_unavailable(self):
        rec = self._create()
        # serve_exec wired but no health source: _cred_serve_wired True while
        # _serve_health_doc says unavailable.
        self.mgr.serve_health = None
        self.mgr.serve_url_for = None
        self.mgr.serve_exec = lambda *a, **k: ("", "", 0)
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
            self.mgr.prepare_lane_dispatch(rec["id"])
        self.assertIn("serve_surface_unavailable", str(ctx.exception))
        self.assertEqual(self.rt.refresh_calls, 0)

    def test_refresh_active_disabled_returns_explicit_reason(self):
        self._create()
        os.environ[gc.CAPABILITY_ENV] = "0"
        res = self.mgr.refresh_active_leases()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["result"], "skipped")
        self.assertEqual(res[0]["reason"], "capability_disabled")
        # No remote side effects in staged mode.
        self.assertEqual(self.rt.refresh_calls, 0)
        self.assertEqual(self.rt.injections, [])

    def test_refresh_script_does_not_hardcode_ok_true(self):
        code = gc.refresh_code(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            expected_version=EXPECTED_VERSION,
        )
        compile(code, "<cred-refresh>", "exec")
        self.assertNotIn('_report["ok"] = True', code)
        self.assertIn('_report["ok"] = not _reason', code)
        self.assertIn("cred_install_", code)
        self.assertIn("bridge_version_mismatch", code)

    def test_expired_capability_renews_injects_then_refreshes(self):
        rec = self._create()
        fake = self._fake_bridge({})
        self._expire_environ()
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        self.rt.execs.clear()
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "ok", res)
        self.assertEqual(res["action"], "refresh_shims")
        self.assertIn("capability_renew", res.get("stale_reason", ""))
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        pre_idxs = [
            i
            for i, code in enumerate(self.rt.execs)
            if CAPABILITY_MARKER in code
        ]
        refresh_idxs = [
            i
            for i, code in enumerate(self.rt.execs)
            if "ensure_bridge_cred_shims" in code and REFRESH_MARKER in code
        ]
        self.assertTrue(pre_idxs and refresh_idxs, self.rt.execs)
        self.assertLess(pre_idxs[0], refresh_idxs[0])
        self.assertIn("2099-01-01T00:00:00Z", self.rt.injections[-1])
        self.assertEqual(self.rt.refresh_calls, 1)
        self.assertNotIn(os.environ["BRIDGE_CRED_TOKEN"], self.rt.refresh_codes[-1])
        self.assertNotIn("cbt_old-expired-token-0001", self.rt.refresh_codes[-1])

    def test_expired_capability_renews_during_create_precheck(self):
        fake = self._fake_bridge({})
        self._expire_environ()
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        self.assertGreaterEqual(len(self.rt.injections), 1)
        self.assertIn("2099-01-01T00:00:00Z", self.rt.injections[-1])

    def test_expired_capability_renew_failure_fails_closed_clear_reason(self):
        rec = self._create()
        fake = self._fake_bridge(
            {
                "renew_rc": 2,
                "renew_stderr": "cred-lease: renewal refused token="
                + "cbt_old-expired-token-0001",
            }
        )
        self._expire_environ()
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        with self.assertLogs(el.logger, level="INFO") as cm:
            res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "failed")
        self.assertEqual(res["action"], "renew")
        self.assertEqual(res["error_code"], gc.CAPABILITY_RENEW_FAILED_CODE)
        self.assertIn("renewal refused", res["reason"])
        self.assertIn("[REDACTED]", res["reason"])
        self.assertNotIn("cbt_old-expired-token-0001", res["reason"])
        self.assertEqual(self.rt.refresh_calls, 0)
        joined = "\n".join(cm.output)
        self.assertIn("gitcred_capability_rotation_required", joined)
        self.assertNotIn("cbt_old-expired-token-0001", joined)
        # 30s 退避窗口内强制刷新也不重复打 renew，明确返回退避原因。
        res2 = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res2["result"], "failed")
        self.assertEqual(res2["action"], "renew")
        self.assertIn("退避中", res2["reason"])
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        # 切回未过期 capability：不受失败退避影响，直接 noop 不重签。
        os.environ.update(CRED_ENV)
        gc.reset_renew_backoff()
        self.rt.serve_doc = healthy_doc()
        res3 = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res3["result"], "noop")
        self.assertFalse(res3.get("attempted", False))
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)

    def test_expired_capability_renew_failure_does_not_affect_fresh_lease(self):
        rec = self._create()
        fake = self._fake_bridge(
            {"renew_rc": 2, "renew_stderr": "cred-lease: renewal refused"}
        )
        self._expire_environ()
        failed = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(failed["result"], "failed")
        self.assertEqual(failed["action"], "renew")
        os.environ.update(CRED_ENV)
        gc.reset_renew_backoff()
        self.rt.serve_doc = healthy_doc()
        ok = self.mgr.refresh_active_leases()
        self.assertEqual(len(ok), 1)
        self.assertEqual(ok[0]["result"], "noop")
        self.assertFalse(ok[0].get("attempted", False))
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)

    def test_missing_capability_still_fails_closed_without_renew(self):
        rec = self._create()
        fake = self._fake_bridge({})
        for key in gc.CAPABILITY_KEYS:
            os.environ.pop(key, None)
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "failed")
        self.assertEqual(res.get("error_code"), gc.CAPABILITY_MISSING_CODE)
        self.assertIn("BRIDGE_CRED_TOKEN", res["reason"])
        self.assertIn("fail-closed", res["reason"])
        self.assertEqual(fake.calls(["cred", "lease", "renew"]), [])
        self.assertEqual(self.rt.refresh_calls, 0)

    def test_lane_env_updated_by_control_plane_refreshes_without_renew(self):
        rec = self._create()
        fake = self._fake_bridge({})
        lane_env = self.base / "lane-renewed.env"
        pairs = {
            "BRIDGE_CRED_URL": CRED_ENV["BRIDGE_CRED_URL"],
            "BRIDGE_CRED_TOKEN": "cbt_laneenv-renewed-token-0002",
            "BRIDGE_CRED_EXPIRES": "2099-01-02T00:00:00Z",
            "BRIDGE_CRED_MAX_EXPIRES": "2099-01-02T06:00:00Z",
            "BRIDGE_CRED_ID": CRED_ENV["BRIDGE_CRED_ID"],
            "BRIDGE_CRED_LANE": CRED_ENV["BRIDGE_CRED_LANE"],
            "BRIDGE_CRED_LEASE": CRED_ENV["BRIDGE_CRED_LEASE"],
        }
        lane_env.write_text(
            "\n".join(f"{k}={v}" for k, v in pairs.items()) + "\n",
            encoding="utf-8",
        )
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(lane_env)
        self.rt.serve_doc = healthy_doc(cred_helper=False, cred_lease=False)
        with self.assertLogs("gitcred_capability", level="INFO") as cm:
            res = self.mgr.refresh_lease_credentials(rec["id"], force=True)
        self.assertEqual(res["result"], "ok", res)
        self.assertIn("capability_lane_env", res.get("stale_reason", ""))
        self.assertEqual(fake.calls(["cred", "lease", "renew"]), [])
        self.assertIn("2099-01-02T00:00:00Z", self.rt.injections[-1])
        self.assertIn("lease_cred_capability_lane_env", "\n".join(cm.output))



if __name__ == "__main__":
    unittest.main()
