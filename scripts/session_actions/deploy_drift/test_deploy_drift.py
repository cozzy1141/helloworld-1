"""Red-phase tests for scripts/session_actions/deploy_drift/deploy_drift.py.

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios (Then frozen for green/blue, do not edit these assertions):
  S1 happy       : deploy-state components dash/broker/relay/mcp each have
                   digest+revision; all containers running with matching image
                   digest -> components_ok/judge_drift PASS, evidence contains
                   components=dash:ok,broker:ok,relay:ok,mcp:ok.
  S2 boundary    : single relay digest drift / snapshot ts in ms / snapshot age
                   boundary -> judge_drift UNKNOWN names relay not FAIL; ms ts
                   normalized fresh; age>=300 not PASS.
  S3 error       : snapshot ts missing/0/large future skew / component container
                   missing or non-running -> UNKNOWN, evidence
                   snapshot_age_s=UNKNOWN without epoch-sized number, names the
                   missing/non-running component.
  S4 wiring      : deploy_train updates state / docker ps output parsing ->
                   components_update touches only dash/relay (+broker when
                   broker_digest given), keeps mcp; parse_containers handles
                   pipe and legacy formats, only Up is running.
  S5 regression  : legacy single-digest state without components / broker
                   out-of-band rebuild then refresh -> no components returns
                   (None, []); refresh changes only named components, keeps the
                   rest, returns changed names.
  S6 behavior    : keeper one-line report -> judge_drift evidence is one line
                   identifying components=dash:ok,relay:ok plus snapshot_age_s
                   numeric or UNKNOWN.
  S7 lifecycle   : component origin: deploy_train registers dash/relay/broker,
                   mcp registered out-of-band, component disappears ->
                   disappearing component UNKNOWN named and not written off;
                   refresh/restore returns to ok.
  S8 presentation: unreadable snapshot has expected no data -> neutral UNKNOWN,
                   no FAIL/Error style verdict, no epoch-sized age number.
"""

import copy
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))

NOW = 1_700_000_000.0
D_DASH = "1111aaaa2222bbbb3333cccc"
D_BROKER = "4444dddd5555eeee6666ffff"
D_RELAY = "7777aaaa8888bbbb9999cccc"
D_MCP = "aaaa1111bbbb2222cccc3333"
D_NEW = "deadbeefcafebabe01234567"


def load_impl():
    """Import implementation lazily so every red test reports its own failure."""
    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    import deploy_drift  # noqa: PLC0415

    return deploy_drift


def make_state():
    return {
        "components": {
            "dash": {"digest": D_DASH, "revision": "sha-dash"},
            "broker": {"digest": D_BROKER, "revision": "sha-broker"},
            "relay": {"digest": D_RELAY, "revision": "sha-relay"},
            "mcp": {"digest": D_MCP, "revision": "sha-mcp"},
        }
    }


def make_containers():
    return {
        "bridge-dash": {
            "image": "ghcr.io/cozzy/bridge-dash@sha256:" + D_DASH,
            "status": "running",
        },
        "bridge-cred-broker": {
            "image": "ghcr.io/cozzy/bridge-cred-broker@sha256:" + D_BROKER,
            "status": "running",
        },
        "bridge-relay": {
            "image": "ghcr.io/cozzy/bridge-relay@sha256:" + D_RELAY,
            "status": "running",
        },
        "bridge-mcp-relay": {
            "image": "ghcr.io/cozzy/bridge-mcp-relay@sha256:" + D_MCP,
            "status": "running",
        },
    }


def fresh_snapshot(age=30.0):
    return {"ts": NOW - age, "supply": True}


def assert_part_bad(testcase, parts, name):
    matching = [p for p in parts if p.split(":", 1)[0] == name]
    testcase.assertTrue(matching, "parts missing component %s: %r" % (name, parts))
    testcase.assertNotEqual(matching[0], name + ":ok")


class TestS1Happy(unittest.TestCase):
    def test_s1_components_ok_all_running_digest_and_prefix(self):
        dd = load_impl()
        state = {
            "components": {
                "dash": {"digest": D_DASH, "revision": "sha-dash"},
                "broker": {
                    "digest_prefix": "sha256:" + D_BROKER,
                    "revision": "sha-broker",
                },
                "relay": {
                    "digest": "sha256:" + D_RELAY,
                    "revision": "sha-relay",
                },
                "mcp": {"digest": D_MCP, "revision": "sha-mcp"},
            }
        }
        ok, parts = dd.components_ok(state, make_containers())
        self.assertIs(ok, True)
        for name in ("dash", "broker", "relay", "mcp"):
            self.assertIn(name + ":ok", parts)

    def test_s1_components_ok_alias_container_names(self):
        dd = load_impl()
        state = {
            "components": {
                "dash": {"digest_prefix": D_DASH, "revision": "r1"},
                "broker": {"digest_prefix": D_BROKER, "revision": "r2"},
                "relay": {"digest_prefix": D_RELAY, "revision": "r3"},
                "mcp": {"digest_prefix": D_MCP, "revision": "r4"},
            }
        }
        containers = {
            "dash": {
                "image": "ghcr.io/cozzy/bridge-dash@sha256:" + D_DASH,
                "status": "running",
            },
            "cred-broker": {
                "image": "ghcr.io/cozzy/bridge-cred-broker@sha256:" + D_BROKER,
                "status": "running",
            },
            "relay": {
                "image": "ghcr.io/cozzy/bridge-relay@sha256:" + D_RELAY,
                "status": "running",
            },
            "mcp": {
                "image": "ghcr.io/cozzy/bridge-mcp-relay@sha256:" + D_MCP,
                "status": "running",
            },
        }
        ok, parts = dd.components_ok(state, containers)
        self.assertIs(ok, True)
        for name in ("dash", "broker", "relay", "mcp"):
            self.assertIn(name + ":ok", parts)

    def test_s1_judge_drift_pass_with_components_evidence(self):
        dd = load_impl()
        result = dd.judge_drift(
            make_state(), make_containers(), fresh_snapshot(), NOW
        )
        self.assertEqual(result["verdict"], "PASS")
        self.assertEqual(result["bad"], [])
        evidence = result["evidence"]
        self.assertIn(
            "components=dash:ok,broker:ok,relay:ok,mcp:ok", evidence
        )
        self.assertIn("snapshot_age_s=", evidence)
        self.assertIn("supply=True", evidence)
        match = re.search(r"snapshot_age_s=([0-9]+(?:\.[0-9]+)?)", evidence)
        self.assertIsNotNone(match, evidence)
        self.assertAlmostEqual(float(match.group(1)), 30.0, places=3)


class TestS2Boundary(unittest.TestCase):
    def test_s2_relay_digest_drift_unknown_names_relay_not_fail(self):
        dd = load_impl()
        containers = make_containers()
        containers["bridge-relay"] = {
            "image": "ghcr.io/cozzy/bridge-relay@sha256:" + D_NEW,
            "status": "running",
        }
        ok, parts = dd.components_ok(make_state(), containers)
        self.assertIs(ok, False)
        self.assertIn("dash:ok", parts)
        self.assertIn("relay:BAD", parts)
        result = dd.judge_drift(make_state(), containers, fresh_snapshot(), NOW)
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertNotEqual(result["verdict"], "FAIL")
        self.assertIn("relay", result["bad"])
        self.assertNotIn("dash", result["bad"])
        self.assertIn("relay:BAD", result["evidence"])
        self.assertIn("dash:ok", result["evidence"])

    def test_s2_snapshot_ms_timestamp_normalized_fresh(self):
        dd = load_impl()
        snap_ms = {"ts": (NOW - 12.0) * 1000.0, "supply": True}
        age = dd.snapshot_age(snap_ms, NOW)
        self.assertIsNotNone(age)
        self.assertAlmostEqual(age, 12.0, places=3)
        result = dd.judge_drift(make_state(), make_containers(), snap_ms, NOW)
        self.assertEqual(result["verdict"], "PASS")
        self.assertIn("supply=True", result["evidence"])
        match = re.search(
            r"snapshot_age_s=([0-9]+(?:\.[0-9]+)?)", result["evidence"]
        )
        self.assertIsNotNone(match, result["evidence"])
        self.assertAlmostEqual(float(match.group(1)), 12.0, places=2)

    def test_s2_snapshot_age_boundary_300_not_pass(self):
        dd = load_impl()
        self.assertAlmostEqual(
            dd.snapshot_age({"ts": NOW - 299.0}, NOW), 299.0, places=3
        )
        self.assertAlmostEqual(
            dd.snapshot_age({"ts": NOW - 300.0}, NOW), 300.0, places=3
        )
        pass_result = dd.judge_drift(
            make_state(), make_containers(), fresh_snapshot(age=299.0), NOW
        )
        self.assertEqual(pass_result["verdict"], "PASS")
        stale_result = dd.judge_drift(
            make_state(), make_containers(), fresh_snapshot(age=300.0), NOW
        )
        self.assertEqual(stale_result["verdict"], "UNKNOWN")
        self.assertNotEqual(stale_result["verdict"], "PASS")
        self.assertIn("supply=True", stale_result["evidence"])
        self.assertIn("snapshot_age_s=", stale_result["evidence"])

    def test_s2_snapshot_age_range_boundaries(self):
        dd = load_impl()
        self.assertAlmostEqual(
            dd.snapshot_age({"ts": NOW + 60.0}, NOW), -60.0, places=3
        )
        self.assertIsNone(dd.snapshot_age({"ts": NOW + 61.0}, NOW))
        self.assertAlmostEqual(
            dd.snapshot_age({"ts": NOW - 86399.0}, NOW), 86399.0, places=3
        )
        self.assertIsNone(dd.snapshot_age({"ts": NOW - 86400.0}, NOW))


class TestS3Error(unittest.TestCase):
    def test_s3_snapshot_ts_missing_zero_future_rejected(self):
        dd = load_impl()
        bad_snaps = [
            {},
            {"ts": None},
            {"ts": 0},
            {"ts": -1},
            {"ts": "not-a-number"},
            {"ts": NOW + 3600.0},
        ]
        for snap in bad_snaps:
            with self.subTest(snap=snap):
                self.assertIsNone(dd.snapshot_age(snap, NOW))

    def test_s3_bad_snapshot_judge_unknown_no_epoch_big_number(self):
        dd = load_impl()
        for snap in ({"ts": 0, "supply": True}, {"ts": NOW + 3600.0, "supply": True}):
            with self.subTest(snap=snap):
                result = dd.judge_drift(
                    make_state(), make_containers(), snap, NOW
                )
                self.assertEqual(result["verdict"], "UNKNOWN")
                evidence = result["evidence"]
                self.assertIn("snapshot_age_s=UNKNOWN", evidence)
                self.assertNotIn(str(int(NOW)), evidence)
                self.assertNotRegex(evidence, r"snapshot_age_s=\d{7,}")

    def test_s3_missing_component_container_unknown_names_missing(self):
        dd = load_impl()
        containers = make_containers()
        del containers["bridge-mcp-relay"]
        ok, parts = dd.components_ok(make_state(), containers)
        self.assertIs(ok, False)
        assert_part_bad(self, parts, "mcp")
        result = dd.judge_drift(make_state(), containers, fresh_snapshot(), NOW)
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertIn("mcp", result["bad"])
        self.assertIn("mcp:", result["evidence"])
        self.assertNotIn("mcp:ok", result["evidence"])

    def test_s3_non_running_container_unknown_names_component(self):
        dd = load_impl()
        containers = make_containers()
        containers["bridge-relay"]["status"] = "Exited (1) 2 minutes ago"
        ok, parts = dd.components_ok(make_state(), containers)
        self.assertIs(ok, False)
        assert_part_bad(self, parts, "relay")
        result = dd.judge_drift(make_state(), containers, fresh_snapshot(), NOW)
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertIn("relay", result["bad"])
        self.assertIn("relay:", result["evidence"])
        self.assertNotIn("relay:ok", result["evidence"])


class TestS4Wiring(unittest.TestCase):
    def test_s4_components_update_only_updates_dash_relay_and_optional_broker(self):
        dd = load_impl()
        state = make_state()
        old_mcp = copy.deepcopy(state["components"]["mcp"])
        old_broker = copy.deepcopy(state["components"]["broker"])
        ret = dd.components_update(
            state, "sha-train-1", "dash-v2", rdigest="relay-v2"
        )
        self.assertEqual(ret, state)
        self.assertEqual(
            state["components"]["dash"],
            {"digest": "dash-v2", "revision": "sha-train-1"},
        )
        self.assertEqual(
            state["components"]["relay"],
            {"digest": "relay-v2", "revision": "sha-train-1"},
        )
        self.assertEqual(state["components"]["broker"], old_broker)
        self.assertEqual(state["components"]["mcp"], old_mcp)

        dd.components_update(
            state,
            "sha-train-2",
            "dash-v3",
            rdigest="relay-v3",
            broker_digest="broker-v3",
        )
        self.assertEqual(
            state["components"]["broker"],
            {"digest": "broker-v3", "revision": "sha-train-2"},
        )
        self.assertEqual(state["components"]["mcp"], old_mcp)

        dd.components_update(state, "sha-train-3", "dash-v4")
        self.assertEqual(
            state["components"]["dash"],
            {"digest": "dash-v4", "revision": "sha-train-3"},
        )
        self.assertEqual(
            state["components"]["relay"],
            {"digest": "dash-v4", "revision": "sha-train-3"},
        )
        self.assertEqual(
            state["components"]["broker"],
            {"digest": "broker-v3", "revision": "sha-train-2"},
        )
        self.assertEqual(state["components"]["mcp"], old_mcp)

    def test_s4_parse_containers_pipe_format(self):
        dd = load_impl()
        out = "\n".join(
            [
                "bridge-dash|ghcr.io/cozzy/bridge-dash@sha256:aaa|Up 3 hours",
                "bridge-relay|ghcr.io/cozzy/bridge-relay@sha256:bbb|Exited (0) 5 minutes ago",
                "bridge-cred-broker|ghcr.io/cozzy/bridge-cred-broker@sha256:ccc|Up 2 minutes (healthy)",
                "",
            ]
        )
        parsed = dd.parse_containers(out)
        self.assertEqual(
            parsed["bridge-dash"]["image"],
            "ghcr.io/cozzy/bridge-dash@sha256:aaa",
        )
        self.assertEqual(parsed["bridge-dash"]["status"], "running")
        self.assertEqual(parsed["bridge-cred-broker"]["status"], "running")
        self.assertNotEqual(parsed["bridge-relay"]["status"], "running")

    def test_s4_parse_containers_legacy_format(self):
        dd = load_impl()
        out = "\n".join(
            [
                "bridge-dash ghcr.io/cozzy/bridge-dash@sha256:aaa Up 3 hours",
                "bridge-relay ghcr.io/cozzy/bridge-relay@sha256:bbb Exited (1) 2 minutes ago",
                "bridge-cred-broker ghcr.io/cozzy/bridge-cred-broker@sha256:ccc Up 5 minutes",
                "",
            ]
        )
        parsed = dd.parse_containers(out)
        self.assertEqual(
            parsed["bridge-dash"]["image"],
            "ghcr.io/cozzy/bridge-dash@sha256:aaa",
        )
        self.assertEqual(parsed["bridge-dash"]["status"], "running")
        self.assertEqual(parsed["bridge-cred-broker"]["status"], "running")
        self.assertNotEqual(parsed["bridge-relay"]["status"], "running")


class TestS5Regression(unittest.TestCase):
    def test_s5_legacy_state_without_components_returns_none_empty(self):
        dd = load_impl()
        for state in (
            {"digest": D_DASH, "revision": "sha-legacy"},
            {"digest_prefix": D_DASH, "revision": "sha-legacy"},
            {},
        ):
            with self.subTest(state=state):
                ok, parts = dd.components_ok(state, make_containers())
                self.assertIsNone(ok)
                self.assertEqual(parts, [])

    def test_s5_refresh_broker_out_of_band_preserves_others(self):
        dd = load_impl()
        state = make_state()
        old_dash = copy.deepcopy(state["components"]["dash"])
        old_relay = copy.deepcopy(state["components"]["relay"])
        old_mcp = copy.deepcopy(state["components"]["mcp"])
        changed = dd.refresh_components(
            state,
            {
                "broker": {
                    "digest": D_NEW,
                    "revision": "sha-broker-rebuilt",
                }
            },
        )
        self.assertEqual(changed, ["broker"])
        self.assertEqual(
            state["components"]["broker"],
            {"digest": D_NEW, "revision": "sha-broker-rebuilt"},
        )
        self.assertEqual(state["components"]["dash"], old_dash)
        self.assertEqual(state["components"]["relay"], old_relay)
        self.assertEqual(state["components"]["mcp"], old_mcp)

        snapshot_state = copy.deepcopy(state)
        unchanged = dd.refresh_components(
            state,
            {
                "dash": copy.deepcopy(old_dash),
                "relay": copy.deepcopy(old_relay),
            },
        )
        self.assertEqual(unchanged, [])
        self.assertEqual(state, snapshot_state)

        changed_dash = dd.refresh_components(
            state,
            {
                "dash": {"digest": "dash-refreshed", "revision": "sha-refresh"},
                "mcp": copy.deepcopy(old_mcp),
            },
        )
        self.assertEqual(changed_dash, ["dash"])
        self.assertEqual(
            state["components"]["dash"],
            {"digest": "dash-refreshed", "revision": "sha-refresh"},
        )
        self.assertEqual(state["components"]["broker"], snapshot_state["components"]["broker"])
        self.assertEqual(state["components"]["relay"], old_relay)
        self.assertEqual(state["components"]["mcp"], old_mcp)


class TestS6Behavior(unittest.TestCase):
    def _two_component_fixture(self):
        state = {
            "components": {
                "dash": {"digest": D_DASH, "revision": "sha-dash"},
                "relay": {"digest": D_RELAY, "revision": "sha-relay"},
            }
        }
        containers = {
            "bridge-dash": {
                "image": "ghcr.io/cozzy/bridge-dash@sha256:" + D_DASH,
                "status": "running",
            },
            "bridge-relay": {
                "image": "ghcr.io/cozzy/bridge-relay@sha256:" + D_RELAY,
                "status": "running",
            },
        }
        return state, containers

    def test_s6_keeper_evidence_one_line_components_and_numeric_age(self):
        dd = load_impl()
        state, containers = self._two_component_fixture()
        result = dd.judge_drift(
            state, containers, fresh_snapshot(age=42.0), NOW
        )
        evidence = result["evidence"]
        self.assertEqual(result["verdict"], "PASS")
        self.assertNotIn("\n", evidence)
        self.assertIn("components=dash:ok,relay:ok", evidence)
        self.assertIn("supply=True", evidence)
        match = re.search(
            r"snapshot_age_s=([0-9]+(?:\.[0-9]+)?)", evidence
        )
        self.assertIsNotNone(match, evidence)
        self.assertAlmostEqual(float(match.group(1)), 42.0, places=3)

    def test_s6_keeper_evidence_one_line_unknown_age(self):
        dd = load_impl()
        state, containers = self._two_component_fixture()
        result = dd.judge_drift(state, containers, None, NOW)
        evidence = result["evidence"]
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertNotIn("\n", evidence)
        self.assertIn("components=dash:ok,relay:ok", evidence)
        self.assertIn("snapshot_age_s=UNKNOWN", evidence)
        self.assertIn("supply=False", evidence)


class TestS7Lifecycle(unittest.TestCase):
    def test_s7_deploy_train_registers_components_mcp_out_of_band_and_disappearance(self):
        dd = load_impl()
        state = {
            "components": {
                "mcp": {"digest": D_MCP, "revision": "sha-mcp-out-of-band"}
            }
        }
        dd.components_update(
            state,
            "sha-train",
            D_DASH,
            rdigest=D_RELAY,
            broker_digest=D_BROKER,
        )
        self.assertEqual(
            set(state["components"].keys()),
            {"dash", "relay", "broker", "mcp"},
        )
        self.assertEqual(
            state["components"]["mcp"],
            {"digest": D_MCP, "revision": "sha-mcp-out-of-band"},
        )
        result = dd.judge_drift(state, make_containers(), fresh_snapshot(), NOW)
        self.assertEqual(result["verdict"], "PASS")

        containers = make_containers()
        del containers["bridge-relay"]
        disappeared = dd.judge_drift(state, containers, fresh_snapshot(), NOW)
        self.assertEqual(disappeared["verdict"], "UNKNOWN")
        self.assertIn("relay", disappeared["bad"])
        self.assertIn("relay:", disappeared["evidence"])
        # Disappearance must not write the component off from deploy state.
        self.assertIn("relay", state["components"])
        self.assertEqual(state["components"]["relay"]["digest"], D_RELAY)
        self.assertEqual(state["components"]["relay"]["revision"], "sha-train")

        changed = dd.refresh_components(
            state,
            {
                "relay": {
                    "digest": D_RELAY,
                    "revision": "sha-train",
                }
            },
        )
        self.assertEqual(changed, [])
        restored = dd.judge_drift(
            state, make_containers(), fresh_snapshot(), NOW
        )
        self.assertEqual(restored["verdict"], "PASS")

    def test_s7_broker_rebuilt_then_refresh_restores_ok(self):
        dd = load_impl()
        state = {"components": {}}
        dd.components_update(
            state,
            "sha-train",
            D_DASH,
            rdigest=D_RELAY,
            broker_digest=D_BROKER,
        )
        state["components"]["mcp"] = {
            "digest": D_MCP,
            "revision": "sha-mcp",
        }
        containers = make_containers()
        containers["bridge-cred-broker"] = {
            "image": "ghcr.io/cozzy/bridge-cred-broker@sha256:" + D_NEW,
            "status": "running",
        }
        before = dd.judge_drift(state, containers, fresh_snapshot(), NOW)
        self.assertEqual(before["verdict"], "UNKNOWN")
        self.assertIn("broker", before["bad"])
        changed = dd.refresh_components(
            state,
            {"broker": {"digest": D_NEW, "revision": "sha-broker-rebuilt"}},
        )
        self.assertEqual(changed, ["broker"])
        after = dd.judge_drift(state, containers, fresh_snapshot(), NOW)
        self.assertEqual(after["verdict"], "PASS")


class TestS8Presentation(unittest.TestCase):
    def _fixture(self):
        state = make_state()
        containers = make_containers()
        return state, containers

    def test_s8_unreadable_snapshot_neutral_unknown_no_fail_or_big_age(self):
        dd = load_impl()
        state, containers = self._fixture()
        for snapshot in (None, {}, {"ts": None}, {"ts": "unreadable"}):
            with self.subTest(snapshot=snapshot):
                result = dd.judge_drift(state, containers, snapshot, NOW)
                self.assertEqual(result["verdict"], "UNKNOWN")
                self.assertNotEqual(result["verdict"], "FAIL")
                evidence = result["evidence"]
                self.assertIn("snapshot_age_s=UNKNOWN", evidence)
                self.assertIn("supply=False", evidence)
                self.assertNotIn("FAIL", evidence)
                self.assertNotIn("Error", evidence)
                self.assertNotRegex(evidence, r"(?i)\bfail(?:ed|ure)?\b")
                self.assertNotRegex(evidence, r"(?i)\berror\b")
                self.assertNotIn(str(int(NOW)), evidence)
                self.assertNotRegex(evidence, r"snapshot_age_s=\d{7,}")


if __name__ == "__main__":
    unittest.main()
