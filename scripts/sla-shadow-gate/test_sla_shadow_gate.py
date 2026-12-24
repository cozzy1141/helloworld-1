#!/usr/bin/env python3
import unittest

from sla_shadow_gate import evaluate

NOW = 1_800_000_000
H = 3600


def task(state="merged", age_h=1, owner="main", tid="t1"):
    return {"task_id": tid, "state": state, "state_since_ts": NOW - age_h * H, "owner": owner}


def shadow(verdict=None, action="cutover", exit_offset_h=-1, extended=0, name="s1"):
    return {
        "name": name,
        "exit_date": NOW + exit_offset_h * H,
        "exit_criteria": "true rows",
        "expiry_action": action,
        "verdict": verdict,
        "extend_count": extended,
    }


class SlaShadowGateTest(unittest.TestCase):
    def test_normal_no_action_rc0(self):
        r = evaluate([task(age_h=1)], [shadow(verdict="PASS")], NOW)
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["actions"], [])

    def test_merged_over_2h_warn_rc2(self):
        r = evaluate([task(age_h=3)], [], NOW)
        self.assertEqual(r["rc"], 2)
        self.assertEqual(r["actions"][0]["kind"], "warn")

    def test_merged_over_6h_escalate_rc1(self):
        r = evaluate([task(age_h=7)], [], NOW)
        self.assertEqual(r["rc"], 1)
        self.assertEqual(r["actions"][0]["kind"], "escalate")

    def test_settled_over_24h_three_choice_decision(self):
        r = evaluate([task(state="settled", age_h=25)], [], NOW)
        self.assertEqual(r["rc"], 1)
        a = r["actions"][0]
        self.assertEqual(a["kind"], "decision")
        self.assertEqual(a["choices"], ["deploy", "abandon", "extend"])
        self.assertEqual(a["owner"], "main")

    def test_merged_over_24h_decision_not_just_escalate(self):
        r = evaluate([task(age_h=30)], [], NOW)
        self.assertEqual(r["actions"][0]["kind"], "decision")

    def test_deployed_old_no_action(self):
        r = evaluate([task(state="deployed", age_h=100)], [], NOW)
        self.assertEqual(r["rc"], 0)

    def test_shadow_expired_no_verdict_decision(self):
        r = evaluate([], [shadow()], NOW)
        self.assertEqual(r["rc"], 1)
        a = r["actions"][0]
        self.assertEqual(a["kind"], "shadow_expiry")
        self.assertEqual(a["expiry_action"], "cutover")

    def test_shadow_not_expired_no_action(self):
        r = evaluate([], [shadow(exit_offset_h=5)], NOW)
        self.assertEqual(r["rc"], 0)

    def test_shadow_binary_verdict_no_action(self):
        for v in ("PASS", "FAIL"):
            r = evaluate([], [shadow(verdict=v)], NOW)
            self.assertEqual(r["rc"], 0, v)

    def test_extend_once_second_extend_rejected(self):
        r = evaluate([], [shadow(action="extend-once", extended=1)], NOW)
        self.assertEqual(r["rc"], 1)
        a = r["actions"][0]
        self.assertEqual(a["kind"], "shadow_expiry")
        self.assertTrue(a["extend_rejected"])
        self.assertEqual(a["choices"], ["cutover", "rollback"])

    def test_extend_once_first_allowed(self):
        r = evaluate([], [shadow(action="extend-once", extended=0)], NOW)
        a = r["actions"][0]
        self.assertFalse(a.get("extend_rejected", False))

    def test_missing_owner_unknown_rc3(self):
        r = evaluate([task(age_h=30, owner="")], [], NOW)
        self.assertEqual(r["rc"], 3)
        self.assertEqual(r["actions"][0]["kind"], "unknown")

    def test_missing_field_unknown(self):
        r = evaluate([{"task_id": "x"}], [], NOW)
        self.assertEqual(r["rc"], 3)
        r2 = evaluate([], [{"name": "s"}], NOW)
        self.assertEqual(r2["rc"], 3)

    def test_unknown_state_unknown(self):
        r = evaluate([task(state="weird", age_h=30)], [], NOW)
        self.assertEqual(r["rc"], 3)


if __name__ == "__main__":
    unittest.main()
