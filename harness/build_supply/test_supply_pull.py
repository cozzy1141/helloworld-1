"""Fail-first tests for c-supply supply_pull.py (queue-nonempty build-lease
supply判定: activated句柄 / 1s死·vault mirror识别 / 预算退避 / UNKNOWN不填0).

Run: python3 -m unittest test_supply_pull -v   (from this directory)
术语 session。
"""
import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "supply_pull.py"
FIXTURES = HERE / "fixtures"
sys.path.insert(0, str(HERE))


def run_fixture(name):
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), str(FIXTURES / name)],
        capture_output=True, text=True, timeout=30,
    )
    try:
        out = json.loads(proc.stdout)
    except (ValueError, TypeError):
        out = None
    return proc.returncode, out, proc.stdout, proc.stderr


GOOD = json.loads((FIXTURES / "good.json").read_text(encoding="utf-8"))


def ev(mutator):
    """evaluate() a mutated copy of the good fixture."""
    import supply_pull
    data = copy.deepcopy(GOOD)
    mutator(data)
    return supply_pull.evaluate(data)


class FixtureTest(unittest.TestCase):
    def check(self, fixture, verdict, exit_code, decision=None,
              classification="__any__"):
        rc, out, stdout, stderr = run_fixture(fixture)
        self.assertEqual(
            rc, exit_code,
            f"{fixture}: exit {rc} != {exit_code}; "
            f"stdout={stdout!r} stderr={stderr!r}")
        self.assertIsInstance(out, dict, f"{fixture}: not JSON: {stdout!r}")
        self.assertEqual(out.get("verdict"), verdict, f"{fixture}: {out!r}")
        if decision is not None:
            self.assertEqual(out.get("decision"), decision,
                             f"{fixture}: {out!r}")
        if classification != "__any__":
            self.assertEqual(out.get("classification"), classification,
                             f"{fixture}: {out!r}")
        self.assertIsInstance(out.get("steps"), list)
        for step in out["steps"]:
            self.assertEqual(set(step), {"name", "status", "detail"},
                             f"{fixture}: bad step {step!r}")
            self.assertIn(step["status"],
                          {"PASS", "FAIL", "BLOCKED", "UNKNOWN", "SKIPPED"})
        self.assertIsInstance(out.get("successor"), str)
        self.assertIsInstance(out.get("counts"), dict)
        return out

    # --- 队列非空拉构建租约: pull / hold / over-pull -------------------
    def test_good_pull_verified_passes(self):
        out = self.check("good.json", "PASS", 0, decision="pull",
                         classification=None)
        self.assertEqual(out["counts"]["queue_depth"], 2)
        self.assertEqual(out["counts"]["desired"], 2)
        self.assertEqual(out["counts"]["deficit"], 2)
        self.assertEqual(out["counts"]["budget_remaining"], 6)
        self.assertIsNone(out["retry_after_s"])  # not waiting: null, not 0

    def test_blocked_image_fail_closed(self):
        out = self.check("blocked-image.json", "BLOCKED", 2,
                         decision="blocked",
                         classification="image_not_deployed")
        self.assertIn("deploy", out["successor"].lower())
        self.assertIn("sha-0b25955", out["successor"])
        self.assertNotIn("ensure_lease", out["successor"])

    def test_queue_empty_hold_passes(self):
        out = self.check("queue-empty-hold.json", "PASS", 0, decision="hold")
        self.assertEqual(out["counts"]["queue_depth"], 0)  # measured 0
        self.assertEqual(out["counts"]["deficit"], 0)

    def test_queue_empty_ensure_is_over_pull_fail(self):
        self.check("queue-empty-ensure.json", "FAIL", 1, decision="hold",
                   classification="over_pull")

    def test_deficit_covered_hold_passes(self):
        self.check("deficit-covered-hold.json", "PASS", 0, decision="hold")

    def test_should_pull_not_issued_is_unknown(self):
        out = self.check("should-pull-not-issued.json", "UNKNOWN", 3,
                         decision="pull")
        self.assertIn("ensure_lease", out["successor"])
        self.assertIn("count=2", out["successor"])

    def test_over_budget_ensure_fails(self):
        self.check("over-budget-ensure.json", "FAIL", 1, decision="pull",
                   classification="over_pull")

    # --- 预算退避 -------------------------------------------------------
    def test_budget_exhausted_wait_retry_floored(self):
        # retry_after=0 + budget exhausted must not spin: floor applied.
        out = self.check("budget-exhausted-wait.json", "UNKNOWN", 3,
                         decision="wait",
                         classification="budget_exhausted")
        self.assertEqual(out["counts"]["budget_remaining"], 0)
        self.assertGreaterEqual(out["retry_after_s"], 30)

    def test_backoff_wait_retry_and_next_backoff(self):
        out = self.check("backoff-wait.json", "UNKNOWN", 3, decision="wait",
                         classification="backoff")
        self.assertEqual(out["retry_after_s"], 120)
        self.assertEqual(out["backoff_next_s"], 120)  # streak3: 30*2^2

    def test_ensure_during_backoff_fails(self):
        self.check("ensure-during-backoff.json", "FAIL", 1, decision="wait",
                   classification="ensure_during_wait")

    # --- UNKNOWN 不填 0 --------------------------------------------------
    def test_budget_unknown_counts_null_not_zero(self):
        out = self.check("budget-unknown.json", "UNKNOWN", 3,
                         decision="unknown")
        self.assertIsNone(out["counts"]["budget_remaining"])
        self.assertEqual(out["counts"]["queue_depth"], 2)  # measured kept
        self.assertIsNone(out["retry_after_s"])

    def test_queue_unknown_depth_null_busy_kept(self):
        out = self.check("queue-unknown.json", "UNKNOWN", 3,
                         decision="unknown")
        self.assertIsNone(out["counts"]["queue_depth"])
        self.assertIsNone(out["counts"]["desired"])
        self.assertIsNone(out["counts"]["deficit"])
        self.assertEqual(out["counts"]["busy"], 1)

    # --- activated 句柄 / 1s死 / vault mirror ---------------------------
    def test_vault_mirror_1s_death_classified(self):
        out = self.check("vault-mirror-1s.json", "FAIL", 1, decision="pull",
                         classification="vault_mirror")
        self.assertIn("vault mirror", out["successor"].lower())
        self.assertIn("fail-open", out["successor"].lower())

    def test_unobservable_1s_death_fails_not_unknown(self):
        self.check("unobservable-1s.json", "FAIL", 1, decision="pull",
                   classification="unobservable_fast_fail")

    def test_activated_false_budget_classified(self):
        self.check("activated-false-budget.json", "FAIL", 1, decision="pull",
                   classification="budget_insufficient")

    def test_activated_missing_is_unknown_never_pass(self):
        self.check("activated-missing.json", "UNKNOWN", 3, decision="pull")

    def test_activated_inconsistent_fails(self):
        self.check("activated-inconsistent.json", "FAIL", 1, decision="pull",
                   classification="activated_inconsistent")

    # --- register / frames (旧门保留) ------------------------------------
    def test_bad_register_fails(self):
        self.check("bad-register.json", "FAIL", 1, decision="pull")

    def test_bad_frames_fails(self):
        self.check("bad-frames.json", "FAIL", 1, decision="pull")

    def test_release_without_refcount_unknown(self):
        self.check("release-refcount-unknown.json", "UNKNOWN", 3,
                   decision="release")


class InlineTest(unittest.TestCase):
    def test_bool_depth_is_unknown_not_one(self):
        out, rc = ev(lambda d: d["queue"].update(depth=True))
        self.assertEqual((out["verdict"], rc), ("UNKNOWN", 3))
        self.assertIsNone(out["counts"]["queue_depth"])

    def test_negative_depth_unknown(self):
        out, rc = ev(lambda d: d["queue"].update(depth=-1))
        self.assertEqual(out["verdict"], "UNKNOWN")
        self.assertIsNone(out["counts"]["queue_depth"])

    def test_pending_counts_toward_deficit_and_max_cap(self):
        def m(d):
            d["queue"].update(depth=9, busy=1, active_leases=1,
                              pending_creates=3, max_leases=4)
            d["actions"] = []  # desired=min(4,1+9)=4, have=4, deficit=0
            d["activated"] = None; d["events"] = []
            d["register"] = None; d["snapshots"] = []
        out, rc = ev(m)
        self.assertEqual((out["verdict"], out["decision"]), ("PASS", "hold"))
        self.assertEqual(out["counts"]["desired"], 4)
        self.assertEqual(out["counts"]["deficit"], 0)

    def test_canary_count_one_under_deficit_ok(self):
        out, rc = ev(lambda d: d.update(
            actions=[{"action": "ensure_lease", "count": 1}]))
        self.assertEqual((out["verdict"], rc), ("PASS", 0))

    def test_pull_on_unmeasured_budget_fails(self):
        out, rc = ev(lambda d: d["budget"].update(remaining=None))
        self.assertEqual((out["verdict"], rc), ("FAIL", 1))
        self.assertEqual(out["classification"], "budget_unmeasured_pull")
        self.assertIsNone(out["counts"]["budget_remaining"])

    def test_backoff_cap_900(self):
        def m(d):
            d["budget"].update(fail_streak=99, backoff_remaining_s=900,
                               retry_after_s=900)
            d["actions"] = [{"action": "wait", "retry_after": 900}]
            d["activated"] = None; d["events"] = []
            d["register"] = None; d["snapshots"] = []
        out, rc = ev(m)
        self.assertEqual(out["backoff_next_s"], 900)
        self.assertEqual(out["retry_after_s"], 900)

    def test_adjacent_no_ts_pair_is_1s_type_death(self):
        def m(d):
            d["events"] = [{"event": "onboard", "backend": "lease-1"},
                           {"event": "offboard", "backend": "lease-1",
                            "state": "failed",
                            "error_code": "ensure_1s_death"}]
        out, rc = ev(m)
        self.assertEqual((out["verdict"], rc), ("FAIL", 1))
        self.assertEqual(out["classification"], "one_second_death")

    def test_nonadjacent_no_ts_pair_unknown(self):
        def m(d):
            d["activated"] = None
            d["events"] = [{"event": "onboard", "backend": "lease-1"},
                           {"event": "onboard", "backend": "lease-2"},
                           {"event": "offboard", "backend": "lease-1",
                            "state": "failed", "error_code": "x"}]
        out, rc = ev(m)
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_ack_name_mismatch_fails(self):
        out, rc = ev(lambda d: d["register"].update(ack="OK lease-9"))
        self.assertEqual((out["verdict"], rc), ("FAIL", 1))

    def test_bare_ok_ack_name_unverifiable_unknown(self):
        out, rc = ev(lambda d: d["register"].update(ack="OK"))
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_register_null_field_unknown_not_fail(self):
        out, rc = ev(lambda d: d["register"].update(agents_after=None))
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_frames_missing_unknown_not_fail(self):
        out, rc = ev(lambda d: d.update(snapshots=[]))
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_release_refcount_zero_passes_positive_fails(self):
        def base(d, refcount):
            d["queue"].update(depth=0, busy=0, active_leases=2)
            d["actions"] = [{"action": "release_lease", "count": 2}]
            d["release"] = {"session_refcount": refcount}
            d["activated"] = None; d["events"] = []
            d["register"] = None; d["snapshots"] = []
        out, rc = ev(lambda d: base(d, 0))
        self.assertEqual((out["verdict"], out["decision"]), ("PASS", "release"))
        out, rc = ev(lambda d: base(d, 1))
        self.assertEqual(out["verdict"], "FAIL")

    def test_activated_placeholder_error_code_unknown(self):
        # "unknown"/"" is a placeholder, not the success value "none".
        for placeholder in ("unknown", "", None):
            out, rc = ev(lambda d, p=placeholder:
                         d["activated"].update(error_code=p))
            self.assertEqual(out["verdict"], "UNKNOWN", placeholder)

    def test_death_of_other_backend_still_fails(self):
        def m(d):
            d["events"] = [
                {"event": "onboard", "backend": "lease-2", "ts": 1000},
                {"event": "offboard", "backend": "lease-2", "ts": 1001,
                 "error_code": "vault_mirror_write_failed"}]
        out, rc = ev(m)
        self.assertEqual((out["verdict"], out["classification"]),
                         ("FAIL", "vault_mirror"))

    def test_old_shape_without_queue_budget_activated_unknown(self):
        # Pre-c-supply input shape must not PASS anymore: queue, budget
        # and the activated handle are unmeasured, counts null not 0.
        def m(d):
            for key in ("queue", "budget", "activated", "events"):
                d.pop(key, None)
        out, rc = ev(m)
        self.assertEqual((out["verdict"], rc), ("UNKNOWN", 3))
        self.assertIsNone(out["counts"]["queue_depth"])
        self.assertIsNone(out["counts"]["budget_remaining"])

    def test_non_object_input_blocked(self):
        import supply_pull
        out, rc = supply_pull.evaluate([1, 2])
        self.assertEqual((out["verdict"], rc), ("BLOCKED", 2))
        self.assertIsNone(out["counts"]["queue_depth"])

    def test_unreadable_file_blocked_not_crash(self):
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), str(HERE / "nope.json")],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(json.loads(proc.stdout)["verdict"], "BLOCKED")


if __name__ == "__main__":
    unittest.main()
