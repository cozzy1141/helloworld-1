"""plan-220774ea red tests: deployment race root-cause fix (deploy readiness).

change_kind=deploy; required test types: integration / acceptance / regression.
Scenarios (Then frozen, green/blue must not edit this file):
  S1 happy      : broker admin.sock ready -> deploy cred-lease first attempt ok,
                  no Restarting, log deploy_race_ok=true / broker_admin_sock_ready.
  S2 boundary   : admin.sock appears at timeout-1s succeeds; at exact timeout and
                  timeout+1s fails fast, non-zero exit, bounded wait.
  S3 error      : sock never appears / missing path / permission error -> bounded
                  timeout error contains sock path + wait duration, no spawn side effect.
  S4 wiring     : production compose/systemd ordering calls readiness check,
                  broker ready before cred-lease.
  S5 regression : old race (cred-lease before broker) no Restarting loop and no
                  fixed 25s sleep anywhere.
  S6 behavior   : dashboard snapshot has identifiable healthy badges for broker and
                  cred-lease, no Restarting red text.
  S7 lifecycle  : only broker process registers sock; removal gives explicit
                  cred-lease degradation text; restore auto-reconnects healthy.

Expected implementation target for green phase:
  scripts/session_actions/deploy_readiness.py
  deploy/docker-compose.yml
  deploy/cred-lease.service
"""
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACTIONS_DIR = os.path.join(ROOT, "scripts", "session_actions")
IMPL_PATH = os.path.join(ACTIONS_DIR, "deploy_readiness.py")
COMPOSE_PATH = os.path.join(ROOT, "deploy", "docker-compose.yml")
SYSTEMD_PATH = os.path.join(ROOT, "deploy", "cred-lease.service")


def load_impl():
    """Import implementation lazily so every red test reports its own failure."""
    if ACTIONS_DIR not in sys.path:
        sys.path.insert(0, ACTIONS_DIR)
    import deploy_readiness  # noqa: PLC0415

    return deploy_readiness


class FakeClock:
    """Deterministic clock/sleep pair so readiness waits never really sleep."""

    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        assert seconds >= 0
        self.sleeps.append(seconds)
        self.now += seconds


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class TestS1HappyDeploy(unittest.TestCase):
    def test_s1_ready_admin_sock_first_attempt_no_restart_deploy_race_ok(self):
        dr = load_impl()
        clock = FakeClock()
        sock = "/run/broker/admin.sock"
        spawn_calls = []

        def spawn(path):
            spawn_calls.append(path)
            return 0

        res = dr.deploy_cred_lease(
            sock,
            timeout_s=10,
            probe=lambda p: True,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=spawn,
        )
        self.assertEqual(res["exit_code"], 0)
        self.assertTrue(res["started"])
        self.assertTrue(res["first_attempt_success"])
        self.assertEqual(res["restarts"], 0)
        self.assertTrue(res["deploy_race_ok"])
        self.assertEqual(spawn_calls, [sock])
        logs = "\n".join(res["logs"])
        self.assertIn("deploy_race_ok=true", logs)
        self.assertIn("broker_admin_sock_ready", logs)


class TestS2BoundaryTimeout(unittest.TestCase):
    def test_s2_ready_one_second_before_timeout_succeeds(self):
        dr = load_impl()
        clock = FakeClock()
        sock = "/run/broker/admin.sock"
        timeout_s = 5.0
        ready_at = timeout_s - 1.0
        res = dr.deploy_cred_lease(
            sock,
            timeout_s=timeout_s,
            probe=lambda p: clock.now >= ready_at,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=lambda p: 0,
        )
        self.assertEqual(res["exit_code"], 0)
        self.assertTrue(res["started"])
        self.assertTrue(res["first_attempt_success"])
        self.assertEqual(res["restarts"], 0)
        self.assertTrue(res["deploy_race_ok"])
        self.assertLessEqual(clock.now, timeout_s)

    def test_s2_exact_timeout_and_plus_one_fail_fast_bounded(self):
        dr = load_impl()
        sock = "/run/broker/admin.sock"
        timeout_s = 5.0
        for ready_at in (timeout_s, timeout_s + 1.0):
            with self.subTest(ready_at=ready_at):
                clock = FakeClock()
                spawn_calls = []
                res = dr.deploy_cred_lease(
                    sock,
                    timeout_s=timeout_s,
                    probe=lambda p, ra=ready_at: clock.now >= ra,
                    clock=clock.time,
                    sleep=clock.sleep,
                    spawn=lambda p: spawn_calls.append(p) or 0,
                )
                self.assertNotEqual(res["exit_code"], 0)
                self.assertFalse(res["started"])
                self.assertEqual(res["restarts"], 0)
                self.assertFalse(res["deploy_race_ok"])
                self.assertTrue(res["timed_out"])
                self.assertEqual(spawn_calls, [])
                self.assertLessEqual(clock.now, timeout_s + 1e-9)
                self.assertIn(sock, res["error"])
                self.assertIn(str(int(timeout_s)), res["error"])


class TestS3Error(unittest.TestCase):
    def test_s3_never_appears_bounded_fail_fast_no_side_effect(self):
        dr = load_impl()
        clock = FakeClock()
        sock = "/run/broker/admin.sock"
        spawn_calls = []
        res = dr.deploy_cred_lease(
            sock,
            timeout_s=3,
            probe=lambda p: False,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=lambda p: spawn_calls.append(p) or 0,
        )
        self.assertNotEqual(res["exit_code"], 0)
        self.assertFalse(res["started"])
        self.assertEqual(res["restarts"], 0)
        self.assertTrue(res["timed_out"])
        self.assertEqual(spawn_calls, [])
        self.assertLessEqual(clock.now, 3 + 1e-9)
        self.assertIn(sock, res["error"])
        self.assertIn("3", res["error"])

    def test_s3_missing_path_error_contains_path_and_duration(self):
        dr = load_impl()
        clock = FakeClock()
        missing = "/nonexistent/broker/admin.sock"
        res = dr.deploy_cred_lease(
            missing,
            timeout_s=2,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=lambda p: self.fail("cred-lease must not spawn when sock missing"),
        )
        self.assertNotEqual(res["exit_code"], 0)
        self.assertFalse(res["started"])
        self.assertIn(missing, res["error"])
        self.assertIn("2", res["error"])
        self.assertLessEqual(clock.now, 2 + 1e-9)

    def test_s3_permission_error_bounded_no_spawn(self):
        dr = load_impl()
        clock = FakeClock()
        sock = "/run/broker/admin.sock"
        spawn_calls = []

        def denied(path):
            raise PermissionError("permission denied")

        res = dr.deploy_cred_lease(
            sock,
            timeout_s=4,
            probe=denied,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=lambda p: spawn_calls.append(p) or 0,
        )
        self.assertNotEqual(res["exit_code"], 0)
        self.assertFalse(res["started"])
        self.assertEqual(res["restarts"], 0)
        self.assertEqual(spawn_calls, [])
        self.assertLessEqual(clock.now, 4 + 1e-9)
        self.assertIn(sock, res["error"])
        self.assertIn("permission denied", res["error"].lower())


class TestS4Wiring(unittest.TestCase):
    def test_s4_production_compose_and_systemd_order_and_readiness_caller(self):
        self.assertTrue(os.path.isfile(COMPOSE_PATH),
                        "missing production compose entry deploy/docker-compose.yml")
        self.assertTrue(os.path.isfile(SYSTEMD_PATH),
                        "missing production systemd unit deploy/cred-lease.service")
        self.assertTrue(os.path.isfile(IMPL_PATH),
                        "missing readiness implementation deploy_readiness.py")

        compose = _read(COMPOSE_PATH)
        unit = _read(SYSTEMD_PATH)
        impl = _read(IMPL_PATH)
        self.assertIn("broker", compose)
        self.assertIn("cred-lease", compose)
        self.assertIn("admin.sock", compose)
        self.assertRegex(compose, r"depends_on")
        self.assertRegex(compose, r"service_healthy")
        self.assertTrue(
            "deploy_readiness" in compose
            or "wait_for_broker_admin_sock" in compose,
            "compose cred-lease entry must call readiness check",
        )
        self.assertNotRegex(compose, r"sleep\s+25\b")

        self.assertRegex(unit, r"After\s*=.*broker\.service")
        self.assertRegex(unit, r"Requires\s*=.*broker\.service")
        self.assertIn("ExecStartPre", unit)
        self.assertIn("admin.sock", unit)
        self.assertTrue(
            "deploy_readiness" in unit
            or "wait_for_broker_admin_sock" in unit,
            "systemd ExecStartPre must call readiness check",
        )
        self.assertRegex(unit, r"timeout", )
        self.assertNotRegex(unit, r"sleep\s+25\b")

        self.assertIn("wait_for_broker_admin_sock", impl)
        self.assertIn("deploy_cred_lease", impl)


class TestS5Regression(unittest.TestCase):
    def test_s5_old_race_no_restart_loop_not_fixed_25s(self):
        dr = load_impl()
        clock = FakeClock()
        sock = "/run/broker/admin.sock"
        broker_ready_at = 2.0
        res = dr.deploy_cred_lease(
            sock,
            timeout_s=10,
            probe=lambda p: clock.now >= broker_ready_at,
            clock=clock.time,
            sleep=clock.sleep,
            spawn=lambda p: 0,
        )
        self.assertEqual(res["exit_code"], 0)
        self.assertTrue(res["started"])
        self.assertTrue(res["first_attempt_success"])
        self.assertEqual(res["restarts"], 0)
        self.assertTrue(res["deploy_race_ok"])
        self.assertIn("deploy_race_ok=true", "\n".join(res["logs"]))
        self.assertIn("broker_admin_sock_ready", "\n".join(res["logs"]))
        self.assertLess(clock.now, 5.0)
        self.assertTrue(all(s < 25 for s in clock.sleeps))

    def test_s5_static_no_fixed_sleep_25_and_readiness_present(self):
        for path in (IMPL_PATH, COMPOSE_PATH, SYSTEMD_PATH):
            self.assertTrue(os.path.isfile(path), "missing " + path)
            text = _read(path)
            self.assertIsNone(
                re.search(r"(?:^|\s)sleep\s+25(?:\b|s)", text, re.I),
                f"fixed sleep 25 remains in {path}",
            )
            self.assertIsNone(
                re.search(r"time\.sleep\(\s*25(?:\.0)?\s*\)", text),
                f"fixed time.sleep(25) remains in {path}",
            )
        impl = _read(IMPL_PATH)
        self.assertIn("wait_for_broker_admin_sock", impl)
        self.assertIn("deploy_cred_lease", impl)


class TestS6BehaviorDashboard(unittest.TestCase):
    def test_s6_dashboard_snapshot_healthy_badges_no_restarting(self):
        dr = load_impl()
        html = dr.render_dashboard_status(
            {"broker": "healthy", "cred-lease": "healthy"}
        )
        expected = (
            '<div class="dash">\n'
            '  <div data-testid="service-broker" data-status="healthy">'
            '<span class="badge healthy">broker: healthy</span></div>\n'
            '  <div data-testid="service-cred-lease" data-status="healthy">'
            '<span class="badge healthy">cred-lease: healthy</span></div>\n'
            '</div>'
        )
        self.assertEqual(html.strip(), expected)
        self.assertEqual(html.count('class="badge healthy"'), 2)
        self.assertNotIn("Restarting", html)


class TestS7LifecycleBrokerSource(unittest.TestCase):
    def test_s7_broker_owns_registration_remove_degrade_restore_reconnect(self):
        dr = load_impl()
        sock = "/run/broker/admin.sock"
        registry = dr.BrokerSockRegistry(sock)

        with self.assertRaises(ValueError):
            registry.register(owner="cred-lease")
        with self.assertRaises(ValueError):
            registry.remove(owner="cred-lease")

        registered = registry.register(owner="broker")
        self.assertEqual(registered["registered_by"], "broker")
        self.assertEqual(registry.registered_by, "broker")
        healthy = registry.cred_lease_status()
        self.assertTrue(healthy["healthy"])
        self.assertEqual(healthy["state"], "healthy")

        registry.remove(owner="broker")
        degraded = registry.cred_lease_status()
        self.assertFalse(degraded["healthy"])
        self.assertEqual(degraded["state"], "degraded")
        self.assertIn("降级", degraded["text"])
        self.assertIn("cred-lease", degraded["text"])
        self.assertNotIn("Error", degraded["text"])

        registry.register(owner="broker")
        recovered = registry.cred_lease_status()
        self.assertTrue(recovered["healthy"])
        self.assertEqual(recovered["state"], "healthy")
        self.assertTrue(recovered["reconnected"])
        self.assertNotIn("Error", recovered["text"])


if __name__ == "__main__":
    unittest.main()
