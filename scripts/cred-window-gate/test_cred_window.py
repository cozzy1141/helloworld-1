#!/usr/bin/env python3
"""Fail-first tests for cred_window state machine (PLAN §0:30)."""
import unittest

from cred_window import evaluate

NOW = 1_700_000_000


def legal_chain():
    return [
        {"type": "manifest_issued", "state_token": "tok-1", "ts": NOW},
        {"type": "awaiting_github", "ts": NOW + 1},
        {"type": "code_received", "state_token": "tok-1", "code": "c1",
         "code_expires_at": NOW + 3600, "ts": NOW + 60},
        {"type": "key_stored", "key_ref": "cred://github/app-key", "ts": NOW + 70},
        {"type": "install_pending", "ts": NOW + 80},
        {"type": "installation_discovered", "installation_id": 42, "ts": NOW + 120},
        {"type": "broker_enable", "ts": NOW + 130},
        {"type": "canary", "result": "PASS", "ts": NOW + 140},
        {"type": "done", "ts": NOW + 150},
    ]


class CredWindowTest(unittest.TestCase):
    def test_legal_chain_pass(self):
        r = evaluate(legal_chain())
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["state"], "done")
        self.assertEqual(r["violations"], [])

    def test_state_token_mismatch_rejected(self):
        ev = legal_chain()
        ev[2]["state_token"] = "tok-evil"
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)
        self.assertTrue(any("state" in v for v in r["violations"]))

    def test_code_replay_rejected(self):
        ev = legal_chain()
        ev.insert(3, {"type": "code_received", "state_token": "tok-1",
                      "code": "c1", "code_expires_at": NOW + 3600, "ts": NOW + 65})
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(any("replay" in v for v in r["violations"]))

    def test_code_expired_rejected(self):
        ev = legal_chain()
        ev[2]["ts"] = NOW + 7200  # past code_expires_at
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(any("expired" in v for v in r["violations"]))

    def test_plaintext_key_violation(self):
        ev = legal_chain()
        ev[3]["plaintext_key"] = "-----BEGIN RSA PRIVATE KEY-----"
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(any("plaintext" in v for v in r["violations"]))

    def test_early_broker_enable_violation(self):
        ev = legal_chain()
        enable = ev.pop(6)
        ev.insert(4, enable)  # before installation_discovered
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(any("enable" in v for v in r["violations"]))

    def test_done_without_canary_pass(self):
        ev = legal_chain()
        ev[7]["result"] = "FAIL"
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(any("canary" in v for v in r["violations"]))

    def test_empty_unknown(self):
        r = evaluate([])
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)

    def test_illegal_transition(self):
        ev = [{"type": "done", "ts": NOW}]
        r = evaluate(ev)
        self.assertEqual(r["verdict"], "FAIL")

    def test_incomplete_not_done_is_not_pass(self):
        r = evaluate(legal_chain()[:4])
        self.assertNotEqual(r["verdict"], "PASS")
        self.assertEqual(r["state"], "key_stored")


if __name__ == "__main__":
    unittest.main()
