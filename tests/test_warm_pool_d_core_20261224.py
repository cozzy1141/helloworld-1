#!/usr/bin/env python3
import sys, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))
import rotation as rot

NOW = 1_000_000.0
HOUR = 3600.0

def acc(slug, backend, **kw):
    kw.setdefault("budget", rot.Budget(max_hours_24h=8, max_hours_7d=40, max_starts_24h=10))
    return rot.AccountView(slug=slug, backend=backend, **kw)

def lease(lid, account, name, **kw):
    kw.setdefault("created", NOW - 10)
    kw.setdefault("started", NOW - 10)
    return rot.LeaseView(id=lid, account=account, name=name, **kw)

def cfg(**kw):
    kw.setdefault("enabled", True)
    kw.setdefault("proactive_reclaim", True)
    kw.setdefault("stagger_s", 0.0)
    return rot.RotationConfig(**kw)

class WarmPoolDCoreTests(unittest.TestCase):
    def test_constants_exist(self):
        self.assertEqual(rot.WARM, "warm")
        self.assertEqual(rot.DRAINING, "draining")
        self.assertEqual(rot.STARTING, "starting")
        self.assertEqual(rot.ACTIVE, "active")

    def test_a_active_near_expiry_no_warm_creates_successor(self):
        p = rot.plan(
            NOW, cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L1", "a", "colab-a", status=rot.ACTIVE, role=rot.ROLE_ACTIVE, expires_at=NOW + 100)],
        )
        self.assertTrue(any(isinstance(a, rot.CreateLease) and a.role == rot.ROLE_WARM for a in p.actions))

    def test_b_warm_status_not_serviceable(self):
        rows = [lease("L1", "a", "colab-a", status=rot.WARM, role=rot.ROLE_WARM)]
        self.assertEqual(rot.serviceable_leases(rows), [])

    def test_d_only_warm_no_active(self):
        # plan should not report healthy active; no active candidate
        p = rot.plan(
            NOW, cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L1", "b", "colab-b", status=rot.WARM, role=rot.ROLE_WARM, expires_at=NOW + 10000)],
        )
        self.assertIsNone(p.active)

    def test_e_all_backoff_below_target(self):
        # accounts in backoff
        accounts = [acc("a", "colab-a", backoff_until=NOW + 1000), acc("b", "colab-b", backoff_until=NOW + 1000)]
        p = rot.plan(
            NOW, cfg(),
            accounts,
            [lease("L1", "a", "colab-a", status=rot.ACTIVE, role=rot.ROLE_ACTIVE, expires_at=NOW + 100)],
        )
        # either creates or alerts; not silent
        self.assertTrue(len(p.actions) > 0)

    def test_entered_at_field(self):
        lv = lease("L1", "a", "colab-a", status=rot.ACTIVE, entered_at=NOW, reason_code="r")
        self.assertEqual(lv.entered_at, NOW)
        self.assertEqual(lv.reason_code, "r")

if __name__ == "__main__":
    unittest.main()
