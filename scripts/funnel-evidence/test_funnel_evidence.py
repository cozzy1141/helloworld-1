#!/usr/bin/env python3
import unittest

from funnel_evidence import export_evidence, STATUS_MAP


def pkg(name, status, **kw):
    d = {"包名": name, "状态": status}
    d.update(kw)
    return d


FIXTURE = {"queue": [
    pkg("a", "merged_S3", sha256="aa", tgz="a.tgz"),
    pkg("b", "merged_pr85_skip", sha256="bb"),
    pkg("c", "queued", sha256="cc", tgz="c.tgz"),
    pkg("d", "queued_script"),
    pkg("e", "evidence_green", sha256="ee"),
    pkg("f", "held_red", sha256="ff"),
    pkg("g", "held"),
    pkg("h", "held_red_superseded", sha256="hh"),
    pkg("i", "some_future_status", sha256="ii"),
]}


class TestFunnelEvidence(unittest.TestCase):
    def setUp(self):
        self.out = export_evidence(FIXTURE, ledger=None)
        self.rows = {r["session_id"]: r for r in self.out["rows"]}

    def test_mapping(self):
        self.assertEqual(self.rows["a"]["state"], "merged")
        self.assertTrue(self.rows["a"]["merged"])
        self.assertTrue(self.rows["a"]["claimed_done"])
        self.assertEqual(self.rows["b"]["state"], "merged")
        for n in "cdefgh":
            self.assertEqual(self.rows[n]["state"], "settled", n)
            self.assertFalse(self.rows[n]["merged"], n)
            self.assertFalse(self.rows[n]["claimed_done"], n)
        self.assertTrue(self.rows["h"]["superseded"])
        self.assertTrue(self.rows["f"]["held"])

    def test_unknown_status_not_guessed(self):
        self.assertEqual(self.rows["i"]["state"], "UNKNOWN")
        self.assertIsNone(self.rows["i"]["merged"])
        self.assertEqual(self.out["unknown_statuses"], {"some_future_status": 1})

    def test_no_deployed_or_true_row_invented(self):
        for r in self.rows.values():
            self.assertFalse(r["true_row"])
            self.assertNotEqual(r["state"], "deployed")

    def test_funnel_five_and_reconciliation(self):
        f = self.out["funnel"]
        self.assertEqual(f["green"], 3)        # queued+queued_script+evidence_green
        self.assertEqual(f["queued"], 2)
        self.assertEqual(f["merged_beta"], 2)
        self.assertEqual(f["deployed"], 0)
        self.assertEqual(f["true_rows"], 0)
        rec = self.out["reconciliation"]
        self.assertEqual(rec["total"], 9)
        self.assertEqual(rec["held"], 2)
        self.assertEqual(rec["superseded"], 1)
        self.assertEqual(rec["unknown"], 1)
        self.assertTrue(rec["balanced"])

    def test_intake_fields(self):
        self.assertTrue(self.rows["a"]["intake_fields"])
        self.assertFalse(self.rows["d"]["intake_fields"])  # no sha256

    def test_status_map_documented(self):
        for s in ("merged_S3", "merged_pr85_skip", "queued", "queued_script",
                  "evidence_green", "held_red", "held", "held_red_superseded"):
            self.assertIn(s, STATUS_MAP)

    def test_ledger_funnels_passthrough(self):
        ledger = {"items": [{"id": "U2", "funnel": {"green": 1, "queued": 0,
                        "merged_beta": 2, "deployed": 0, "true_rows": 0}}]}
        out = export_evidence(FIXTURE, ledger=ledger)
        self.assertEqual(out["ledger_funnels"]["U2"]["merged_beta"], 2)

    def test_empty_queue(self):
        out = export_evidence({"queue": []}, ledger=None)
        self.assertEqual(out["funnel"]["green"], 0)
        self.assertTrue(out["reconciliation"]["balanced"])


if __name__ == "__main__":
    unittest.main()
