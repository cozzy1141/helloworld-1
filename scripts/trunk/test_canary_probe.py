#!/usr/bin/env python3
"""Fail-first tests for canary_probe. Stdlib unittest only, no network/SSH.

Frozen expectations (executor may not rewrite Then):
- health gate = healthy / true_rows / flag_readback / fatal_count.
  health PASS is the only thing that allows enable.
- effect gate = eth / broker / frames. Post-enable acceptance only,
  never a pre-condition for enable.
- UNKNOWN is never filled with 0: missing / stale / no-denominator /
  probe-error all stay UNKNOWN. A measured 0 is data, not UNKNOWN.
- 200/healthy alone never PASSes the health gate.
"""
import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import canary_probe as cp  # noqa: E402

NOW = 1_800_000_000  # fixed epoch for determinism


def sig(value, age_s=10, **extra):
    d = {"value": value, "observed_at": NOW - age_s, "source": "test"}
    d.update(extra)
    return d


def health_ok():
    return {
        "healthy": sig(True),
        "true_rows": sig(3, window_minutes=30, denominator_sessions=2),
        "flag_readback": sig({"relay_zstd": "on", "direct_fetch": True}),
        "fatal_count": sig(0, window_covered=True),
    }


def effect_ok():
    return {
        "eth_mib_per_min": sig(0.04, window_minutes=10),
        "broker_bytes_60m": sig(12_000, requests_60m=40),
        "frames": sig(128, agents=2),
    }


def cfg():
    return copy.deepcopy(cp.DEFAULT_CONFIG)


def judge(health=None, effect=None, config=None):
    signals = {}
    signals.update(health if health is not None else health_ok())
    signals.update(effect if effect is not None else effect_ok())
    return cp.judge(signals, config or cfg(), now=NOW)


class HealthGate(unittest.TestCase):
    def test_all_good_passes_and_allows_enable(self):
        r = judge()
        self.assertEqual(r["health"]["verdict"], "PASS")
        self.assertTrue(r["enable_allowed"])
        self.assertEqual(r["overall"], "PASS")

    def test_healthy_alone_never_passes(self):
        r = judge(health={"healthy": sig(True)}, effect={})
        self.assertEqual(r["health"]["verdict"], "UNKNOWN")
        self.assertFalse(r["enable_allowed"])

    def test_healthy_false_fails(self):
        h = health_ok(); h["healthy"] = sig(False)
        r = judge(health=h)
        self.assertEqual(r["health"]["verdict"], "FAIL")
        self.assertFalse(r["enable_allowed"])

    def test_missing_signal_is_unknown_not_zero(self):
        h = health_ok(); del h["true_rows"]
        r = judge(health=h)
        check = r["health"]["checks"]["true_rows"]
        self.assertEqual(check["verdict"], "UNKNOWN")
        self.assertIsNone(check["value"])  # never filled with 0
        self.assertEqual(r["health"]["verdict"], "UNKNOWN")
        self.assertFalse(r["enable_allowed"])

    def test_measured_zero_true_rows_fails(self):
        h = health_ok()
        h["true_rows"] = sig(0, window_minutes=30, denominator_sessions=2)
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["true_rows"]["verdict"], "FAIL")
        self.assertEqual(r["health"]["verdict"], "FAIL")

    def test_true_rows_zero_without_denominator_is_unknown(self):
        # No session ran in the window: 0 rows proves nothing.
        h = health_ok()
        h["true_rows"] = sig(0, window_minutes=30, denominator_sessions=0)
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["true_rows"]["verdict"], "UNKNOWN")

    def test_true_rows_window_too_short_is_unknown(self):
        h = health_ok()
        h["true_rows"] = sig(5, window_minutes=1, denominator_sessions=2)
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["true_rows"]["verdict"], "UNKNOWN")

    def test_flag_mismatch_fails(self):
        h = health_ok()
        h["flag_readback"] = sig({"relay_zstd": "off", "direct_fetch": True})
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["flag_readback"]["verdict"], "FAIL")
        self.assertEqual(r["health"]["verdict"], "FAIL")

    def test_flag_missing_key_is_unknown_not_fail(self):
        h = health_ok()
        h["flag_readback"] = sig({"relay_zstd": "on"})  # direct_fetch absent
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["flag_readback"]["verdict"], "UNKNOWN")

    def test_fatal_positive_fails(self):
        h = health_ok(); h["fatal_count"] = sig(1, window_covered=True)
        r = judge(health=h)
        self.assertEqual(r["health"]["verdict"], "FAIL")

    def test_fatal_zero_without_window_coverage_is_unknown(self):
        h = health_ok(); h["fatal_count"] = sig(0, window_covered=False)
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["fatal_count"]["verdict"], "UNKNOWN")

    def test_stale_signal_is_unknown(self):
        h = health_ok(); h["healthy"] = sig(True, age_s=10_000)
        r = judge(health=h)
        self.assertEqual(r["health"]["checks"]["healthy"]["verdict"], "UNKNOWN")
        self.assertIn("stale", r["health"]["checks"]["healthy"]["reason"])

    def test_fail_beats_unknown_in_aggregation(self):
        h = health_ok()
        h["healthy"] = sig(False); del h["fatal_count"]
        r = judge(health=h)
        self.assertEqual(r["health"]["verdict"], "FAIL")


class EffectGate(unittest.TestCase):
    def test_effect_unknown_does_not_block_enable(self):
        # Effect is post-enable acceptance, never a pre-condition.
        r = judge(effect={})
        self.assertEqual(r["health"]["verdict"], "PASS")
        self.assertTrue(r["enable_allowed"])
        self.assertEqual(r["effect"]["verdict"], "UNKNOWN")
        self.assertEqual(r["overall"], "UNKNOWN")  # not PASS, not FAIL
        self.assertEqual(r["action"], "enable_then_measure_effect")

    def test_effect_fail_recommends_rollback_not_block_enable(self):
        e = effect_ok(); e["eth_mib_per_min"] = sig(9.9, window_minutes=10)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["verdict"], "FAIL")
        self.assertTrue(r["enable_allowed"])  # health gate governs enable
        self.assertEqual(r["overall"], "FAIL")
        self.assertEqual(r["action"], "rollback_recommended")

    def test_eth_at_threshold_fails(self):
        e = effect_ok()
        e["eth_mib_per_min"] = sig(cfg()["thresholds"]["eth_mib_per_min_max"],
                                   window_minutes=10)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["checks"]["eth_mib_per_min"]["verdict"], "FAIL")

    def test_eth_short_window_is_unknown(self):
        e = effect_ok(); e["eth_mib_per_min"] = sig(0.01, window_minutes=0.5)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["checks"]["eth_mib_per_min"]["verdict"], "UNKNOWN")

    def test_broker_zero_requests_is_unknown(self):
        # requests=0 => no denominator; bytes value proves nothing.
        e = effect_ok(); e["broker_bytes_60m"] = sig(0, requests_60m=0)
        r = judge(effect=e)
        check = r["effect"]["checks"]["broker_bytes_60m"]
        self.assertEqual(check["verdict"], "UNKNOWN")

    def test_broker_over_threshold_fails(self):
        e = effect_ok()
        e["broker_bytes_60m"] = sig(5_000_000, requests_60m=10)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["checks"]["broker_bytes_60m"]["verdict"], "FAIL")

    def test_frames_zero_with_agents_fails(self):
        e = effect_ok(); e["frames"] = sig(0, agents=3)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["checks"]["frames"]["verdict"], "FAIL")

    def test_frames_zero_without_agents_is_unknown(self):
        e = effect_ok(); e["frames"] = sig(0, agents=0)
        r = judge(effect=e)
        self.assertEqual(r["effect"]["checks"]["frames"]["verdict"], "UNKNOWN")

    def test_frames_missing_is_unknown_not_zero(self):
        e = effect_ok(); del e["frames"]
        r = judge(effect=e)
        check = r["effect"]["checks"]["frames"]
        self.assertEqual(check["verdict"], "UNKNOWN")
        self.assertIsNone(check["value"])


class CollectWiring(unittest.TestCase):
    def test_unwired_template_collects_all_unknown(self):
        template = json.loads((HERE / "canary.config.example.json").read_text())
        signals = cp.collect(template)
        r = cp.judge(signals, template, now=NOW)
        self.assertEqual(r["health"]["verdict"], "UNKNOWN")
        self.assertEqual(r["effect"]["verdict"], "UNKNOWN")
        self.assertFalse(r["enable_allowed"])
        for gate in ("health", "effect"):
            for check in r[gate]["checks"].values():
                self.assertIsNone(check["value"])

    def test_file_json_source_extracts_path(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "metrics.json"
            p.write_text(json.dumps({"relay": {"frames": 42, "agents": 2}}))
            config = cfg()
            config["sources"] = {"frames": {
                "type": "file_json", "path": str(p),
                "value_path": "relay.frames",
                "extra_paths": {"agents": "relay.agents"}}}
            signals = cp.collect(config, now=NOW)
            self.assertEqual(signals["frames"]["value"], 42)
            self.assertEqual(signals["frames"]["agents"], 2)

    def test_failing_probe_is_unknown_never_zero(self):
        config = cfg()
        config["sources"] = {"frames": {
            "type": "command_json",
            "argv": [sys.executable, "-c", "raise SystemExit(3)"],
            "value_path": "frames"}}
        signals = cp.collect(config, now=NOW)
        self.assertIsNone(signals["frames"]["value"])
        self.assertIn("error", signals["frames"])

    def test_bad_config_rejected(self):
        config = cfg()
        config["sources"] = {"frames": {"type": "carrier_pigeon"}}
        with self.assertRaises(cp.ConfigError):
            cp.validate_config(config)


class Cli(unittest.TestCase):
    def run_cli(self, signals):
        with tempfile.TemporaryDirectory() as td:
            inp = Path(td) / "signals.json"
            inp.write_text(json.dumps({"now": NOW, "signals": signals}))
            proc = subprocess.run(
                [sys.executable, str(HERE / "canary_probe.py"), "judge",
                 "--input", str(inp)],
                capture_output=True, text=True, timeout=30)
            return proc

    def test_cli_pass_exit_0(self):
        s = {}; s.update(health_ok()); s.update(effect_ok())
        proc = self.run_cli(s)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["overall"], "PASS")

    def test_cli_unknown_exit_2_distinct_from_fail(self):
        proc = self.run_cli({"healthy": sig(True)})
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["overall"], "UNKNOWN")

    def test_cli_fail_exit_1(self):
        s = {}; s.update(health_ok()); s.update(effect_ok())
        s["fatal_count"] = sig(2, window_covered=True)
        proc = self.run_cli(s)
        self.assertEqual(proc.returncode, 1, proc.stderr)


if __name__ == "__main__":
    unittest.main()
