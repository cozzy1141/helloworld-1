#!/usr/bin/env python3
"""depends_on condition=service_healthy waiting in deploy_agent.

Run: python3 deploy/test_deploy_agent_health_wait.py

The spec now carries depends_on (generate_container_spec no longer skips
it), but convergence only followed spec order: a dependent (cred-lease)
could be started before its dependency (cred-broker) was healthy, which
is the deploy race compose avoids via condition: service_healthy.
These tests pin the wait: poll the dependency health probe, start the
dependent only after healthy, fail closed on timeout.
"""

from __future__ import annotations

import inspect
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEPLOY_DIR = ROOT / "deploy"
if str(DEPLOY_DIR) not in sys.path:
    sys.path.insert(0, str(DEPLOY_DIR))

import deploy_agent as da  # noqa: E402


def make_spec():
    return {
        "services": {
            "cred-broker": {"container_name": "bridge-cred-broker",
                            "definition": {"healthcheck": {"test": ["CMD", "true"]}}},
            "cred-lease": {"container_name": "bridge-cred-lease",
                           "definition": {"depends_on": {
                               "cred-broker": {"condition": "service_healthy"}}}},
            "dash": {"container_name": "bridge-dash", "definition": {}},
            "legacy": {"container_name": "bridge-legacy",
                       "definition": {"depends_on": ["cred-broker"]}},
        },
        "order": ["cred-broker", "cred-lease", "dash", "legacy"],
        "default_order": ["cred-broker", "cred-lease", "dash"],
    }


class FakeClock:
    def __init__(self):
        self.t = 0.0
        self.sleeps = []

    def monotonic(self):
        return self.t

    def sleep(self, secs):
        self.sleeps.append(secs)
        self.t += secs


class HealthWaitTest(unittest.TestCase):
    def test_healthy_immediately_no_sleep(self):
        spec = make_spec()
        clock = FakeClock()
        calls = []
        waited = da.wait_for_healthy_dependencies(
            "cred-lease", spec["services"]["cred-lease"], spec,
            health_probe=lambda cname: calls.append(cname) or True,
            timeout_s=30, poll_s=2, sleep=clock.sleep, clock=clock.monotonic)
        self.assertEqual(waited, ["cred-broker"])
        self.assertEqual(calls, ["bridge-cred-broker"])
        self.assertEqual(clock.sleeps, [])

    def test_delayed_healthy_waits_then_starts(self):
        spec = make_spec()
        clock = FakeClock()
        events = []
        answers = iter([False, False, True])

        def probe(cname):
            events.append(("probe", cname))
            return next(answers)

        waited = da.wait_for_healthy_dependencies(
            "cred-lease", spec["services"]["cred-lease"], spec,
            health_probe=probe, timeout_s=30, poll_s=2,
            sleep=clock.sleep, clock=clock.monotonic)
        events.append(("start", "bridge-cred-lease"))
        self.assertEqual(waited, ["cred-broker"])
        self.assertEqual(clock.sleeps, [2, 2])
        # order: every probe precedes the dependent start
        self.assertEqual(events[-1], ("start", "bridge-cred-lease"))
        self.assertEqual([e[0] for e in events], ["probe", "probe", "probe", "start"])

    def test_timeout_fail_closed_dependent_not_started(self):
        spec = make_spec()
        clock = FakeClock()
        events = []
        with self.assertRaises(da.GateRefused) as ctx:
            da.wait_for_healthy_dependencies(
                "cred-lease", spec["services"]["cred-lease"], spec,
                health_probe=lambda cname: events.append(("probe", cname)) or False,
                timeout_s=5, poll_s=2, sleep=clock.sleep, clock=clock.monotonic)
            events.append(("start", "bridge-cred-lease"))  # pragma: no cover
        self.assertEqual(ctx.exception.code, "dependency_unhealthy")
        self.assertNotIn(("start", "bridge-cred-lease"), events)
        self.assertGreaterEqual(clock.t, 5)

    def test_no_depends_on_no_probe(self):
        spec = make_spec()
        calls = []
        waited = da.wait_for_healthy_dependencies(
            "dash", spec["services"]["dash"], spec,
            health_probe=lambda cname: calls.append(cname) or True,
            timeout_s=30, poll_s=2)
        self.assertEqual(waited, [])
        self.assertEqual(calls, [])

    def test_list_form_depends_on_is_started_only(self):
        # compose list form = service_started; spec order already covers it,
        # no health wait (and no probe) must be introduced.
        spec = make_spec()
        calls = []
        waited = da.wait_for_healthy_dependencies(
            "legacy", spec["services"]["legacy"], spec,
            health_probe=lambda cname: calls.append(cname) or False,
            timeout_s=30, poll_s=2)
        self.assertEqual(waited, [])
        self.assertEqual(calls, [])

    def test_unknown_dependency_fail_closed(self):
        spec = make_spec()
        rec = {"container_name": "x", "definition": {"depends_on": {
            "ghost": {"condition": "service_healthy"}}}}
        with self.assertRaises(da.GateRefused):
            da.wait_for_healthy_dependencies(
                "x", rec, spec, health_probe=lambda cname: True,
                timeout_s=30, poll_s=2)

    def test_docker_health_probe_reads_health_status(self):
        class FakeDocker:
            def __init__(self, health):
                self.health = health

            def inspect_container(self, name):
                if self.health is None:
                    return None
                return {"raw": {"State": {"Health": {"Status": self.health}}}}

        self.assertTrue(da.docker_health_probe(FakeDocker("healthy"))("c"))
        self.assertFalse(da.docker_health_probe(FakeDocker("starting"))("c"))
        self.assertFalse(da.docker_health_probe(FakeDocker("unhealthy"))("c"))
        self.assertFalse(da.docker_health_probe(FakeDocker(None))("c"))

    def test_converge_loops_wait_before_start(self):
        # wiring: both converge paths must call the wait before starting a
        # service, not merely define the helper.
        for fn in (da.execute_deploy, da.resume_active_run):
            src = inspect.getsource(fn)
            self.assertIn("wait_for_healthy_dependencies", src, fn.__name__)


if __name__ == "__main__":
    unittest.main()
