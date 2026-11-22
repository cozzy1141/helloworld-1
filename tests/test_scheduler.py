#!/usr/bin/env python3
"""调度策略测试：`python3 -m unittest discover -s tests -v`

调度是整个后台里唯一"错了会静默烧配额"的部分，所以全部离线可测。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import scheduler as sch  # noqa: E402

T0 = 1_800_000_000.0


def acc(slug: str, **kw) -> sch.Account:
    return sch.Account(slug=slug, **kw)


class BackoffTest(unittest.TestCase):
    def test_backoff_grows_and_caps(self):
        self.assertEqual(sch.backoff_seconds(0), 0.0)
        self.assertEqual(sch.backoff_seconds(1), 60.0)
        self.assertEqual(sch.backoff_seconds(2), 120.0)
        self.assertEqual(sch.backoff_seconds(3), 240.0)
        self.assertEqual(sch.backoff_seconds(10), sch.BACKOFF_CAP_S, "必须封顶，否则永久不可用")


class EligibilityTest(unittest.TestCase):
    def test_disabled_is_rejected(self):
        ok, reason = sch.eligibility(acc("a", enabled=False), T0)
        self.assertFalse(ok)
        self.assertIn("停用", reason)

    def test_holding_runtime_is_rejected(self):
        ok, reason = sch.eligibility(acc("a"), T0, holding=True)
        self.assertFalse(ok)
        self.assertIn("占用", reason)

    def test_cooldown_counts_down(self):
        a = acc("a", consecutive_failures=2, cooldown_until=T0 + 90)
        ok, reason = sch.eligibility(a, T0)
        self.assertFalse(ok)
        self.assertIn("90 秒", reason)
        self.assertIn("连续失败 2 次", reason)
        ok, _ = sch.eligibility(a, T0 + 91)
        self.assertTrue(ok, "退避结束后必须重新可用")

    def test_min_interval_guard(self):
        a = acc("a", last_used=T0 - 5)
        ok, reason = sch.eligibility(a, T0, min_interval_s=30)
        self.assertFalse(ok)
        self.assertIn("最小间隔", reason)
        ok, _ = sch.eligibility(acc("a", last_used=T0 - 31), T0, min_interval_s=30)
        self.assertTrue(ok)


class RankTest(unittest.TestCase):
    def test_prefers_fewer_failures(self):
        a1 = acc("a1", last_used=T0 - 100)
        a2 = acc("a2", last_used=T0 - 500, consecutive_failures=1)
        chosen, _ = sch.rank([a1, a2], T0, min_interval_s=0)
        self.assertEqual(chosen.slug, "a1", "刚失败过的号要排后面，哪怕它更久没用")

    def test_round_robin_by_longest_idle(self):
        a1 = acc("a1", last_used=T0 - 100)
        a2 = acc("a2", last_used=T0 - 900)
        chosen, _ = sch.rank([a1, a2], T0, min_interval_s=0)
        self.assertEqual(chosen.slug, "a2")

    def test_never_used_goes_first(self):
        a1 = acc("a1", last_used=T0 - 10)
        a2 = acc("a2")  # 从没用过
        chosen, _ = sch.rank([a1, a2], T0, min_interval_s=0)
        self.assertEqual(chosen.slug, "a2")

    def test_all_rejected_returns_none_with_reasons(self):
        a1 = acc("a1", enabled=False)
        a2 = acc("a2", last_used=T0, consecutive_failures=3, cooldown_until=T0 + 240)
        chosen, rows = sch.rank([a1, a2], T0, min_interval_s=60, holding={"a2"})
        self.assertIsNone(chosen)
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(not r["ok"] for r in rows))
        # 占用优先于退避报告 —— 这一条是给运维看的，得说准
        self.assertIn("占用", [r for r in rows if r["slug"] == "a2"][0]["reason"])

    def test_rows_sorted_usable_first(self):
        _, rows = sch.rank([acc("bad", enabled=False), acc("good", last_used=T0 - 999)], T0)
        self.assertEqual(rows[0]["slug"], "good")

    def test_accepts_generator_input(self):
        # rank() 内部要遍历两遍；生成器在第二遍会为空，必须在这里物化。
        chosen, rows = sch.rank((a for a in [acc("a", last_used=T0 - 10)]), T0,
                                min_interval_s=0)
        self.assertIsNotNone(chosen, rows)
        self.assertEqual(chosen.slug, "a")


class TransitionTest(unittest.TestCase):
    def test_success_resets_backoff(self):
        a = acc("a", consecutive_failures=3, cooldown_until=T0 + 240)
        sch.on_success(a, T0)
        self.assertEqual(a.consecutive_failures, 0)
        self.assertEqual(a.cooldown_until, 0.0)
        self.assertEqual(a.last_used, T0)

    def test_failure_sets_growing_cooldown(self):
        a = acc("a")
        sch.on_failure(a, "HTTP 412", T0)
        self.assertEqual(a.consecutive_failures, 1)
        self.assertEqual(a.cooldown_until, T0 + 60)
        sch.on_failure(a, "HTTP 412", T0)
        self.assertEqual(a.cooldown_until, T0 + 120)
        self.assertEqual(a.last_error, "HTTP 412")


class StateStoreTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = Path(self._tmp.name) / "state.json"
        self.store = sch.StateStore(self.path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_upsert_preserves_runtime_state(self):
        self.store.upsert(acc("a", email="old@x"))
        a = self.store.get("a")
        a.consecutive_failures = 2
        a.cooldown_until = T0
        self.store.update(a)
        # 同一 slug 再 upsert（改邮箱）不能把失败计数抹掉
        merged = self.store.upsert(acc("a", email="new@x"))
        self.assertEqual(merged.email, "new@x")
        self.assertEqual(merged.consecutive_failures, 2)

    def test_update_never_resurrects_a_deleted_account(self):
        self.store.upsert(acc("a"))
        self.assertTrue(self.store.remove("a"))
        self.assertFalse(self.store.update(acc("a")))
        self.assertEqual(self.store.accounts(), [])

    def test_persisted_and_permissions(self):
        self.store.upsert(acc("a"))
        self.assertEqual(oct(self.path.stat().st_mode & 0o777), "0o600")
        fresh = sch.StateStore(self.path)
        self.assertEqual([a.slug for a in fresh.accounts()], ["a"])

    def test_jobs_are_capped_and_newest_first(self):
        for i in range(sch.MAX_JOBS + 5):
            self.store.add_job({"id": f"j{i}", "status": "ok"})
        jobs = self.store.jobs(limit=3)
        self.assertEqual([j["id"] for j in jobs], [f"j{sch.MAX_JOBS + 4}", f"j{sch.MAX_JOBS + 3}",
                                                   f"j{sch.MAX_JOBS + 2}"])
        self.assertEqual(len(json.loads(self.path.read_text())["jobs"]), sch.MAX_JOBS)

    def test_corrupt_state_is_quarantined_not_silently_overwritten(self):
        self.path.write_text("{not json")
        fresh = sch.StateStore(self.path)
        self.assertEqual(fresh.accounts(), [])
        backups = list(self.path.parent.glob("state.json.corrupt-*"))
        self.assertEqual(len(backups), 1, "坏文件必须保留为 .corrupt-*")
        fresh.upsert(acc("a"))
        self.assertEqual([a.slug for a in fresh.accounts()], ["a"])

    def test_wrong_typed_state_is_quarantined(self):
        self.path.write_text(json.dumps({"accounts": [], "jobs": {}, "leases": []}))
        fresh = sch.StateStore(self.path)
        self.assertEqual(fresh.accounts(), [])
        self.assertTrue(list(self.path.parent.glob("state.json.corrupt-*")))

    def test_update_job(self):
        self.store.add_job({"id": "j1", "status": "queued"})
        self.store.update_job("j1", status="ok", exit_code=0)
        self.assertEqual(self.store.jobs()[0]["status"], "ok")

    def test_leases_are_capped_but_holding_records_survive(self):
        self.store.add_lease({"id": "a" * 12, "status": "active", "created": 0})
        for i in range(sch.MAX_LEASES + 5):
            self.store.add_lease({"id": f"{i:012x}", "status": "stopped",
                                  "created": 1000 + i})
        leases = self.store.leases()
        self.assertLessEqual(len(leases), sch.MAX_LEASES)
        self.assertIn("a" * 12, {r["id"] for r in leases}, "holding 租约不能被历史清理掉")


if __name__ == "__main__":
    unittest.main(verbosity=2)
