#!/usr/bin/env python3
"""Fail-first tests: pool-collapse PARKED state machine (PLAN §0:36).

Run: python3 -m unittest test_parked -v
"""
import unittest

from parked import ParkedMachine, ParkError, FencingError, DecisionRequired


def ckpt(**kw):
    base = {"task_id": "t1", "epoch": 3, "branch": "fix/x",
            "head": "abc1234", "progress": "step2 done, next step3"}
    base.update(kw)
    return base


class ParkedTest(unittest.TestCase):
    def test_park_not_terminal(self):
        m = ParkedMachine()
        m.start("t1")
        m.park(ckpt())
        self.assertEqual(m.state("t1"), "parked")
        self.assertFalse(m.is_terminal("t1"))

    def test_checkpoint_missing_field_rejected(self):
        m = ParkedMachine()
        m.start("t1")
        for field in ("task_id", "epoch", "branch", "head", "progress"):
            bad = ckpt()
            del bad[field]
            with self.assertRaises(ParkError, msg=field):
                m.park(bad)
        self.assertEqual(m.state("t1"), "running")  # refused park keeps running

    def test_resume_successor_epoch_plus_one(self):
        m = ParkedMachine()
        m.start("t1")
        m.park(ckpt(epoch=3))
        succ = m.resume("t1")
        self.assertEqual(succ["task_id"], "t1")
        self.assertEqual(succ["epoch"], 4)
        self.assertEqual(succ["branch"], "fix/x")
        self.assertIn("step3", succ["resume_point"])
        self.assertEqual(m.state("t1"), "resumed")

    def test_old_epoch_successor_fenced(self):
        m = ParkedMachine()
        m.start("t1")
        m.park(ckpt(epoch=3))
        m.resume("t1")  # successor epoch 4 exists
        # stale checkpoint replay at epoch 3 must not spawn another successor
        with self.assertRaises(FencingError):
            m.resume_from(ckpt(epoch=3))
        # also a second resume of the same parked record is fenced
        with self.assertRaises((FencingError, ParkError)):
            m.resume("t1")

    def test_expired_parked_needs_decision_not_terminal(self):
        m = ParkedMachine()
        m.start("t1")
        m.park(ckpt(), parked_at=1000.0, ttl_s=60)
        with self.assertRaises(DecisionRequired):
            m.expire("t1", now=2000.0)  # no explicit decision
        self.assertEqual(m.state("t1"), "parked")
        self.assertFalse(m.is_terminal("t1"))
        # explicit decisions work
        m.expire("t1", now=2000.0, decision="abandon")
        self.assertEqual(m.state("t1"), "expired")
        self.assertTrue(m.is_terminal("t1"))

    def test_done_cannot_park(self):
        m = ParkedMachine()
        m.start("t1")
        m.done("t1")
        with self.assertRaises(ParkError):
            m.park(ckpt())
        self.assertEqual(m.state("t1"), "done")


if __name__ == "__main__":
    unittest.main()
