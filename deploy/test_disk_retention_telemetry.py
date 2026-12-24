#!/usr/bin/python3
"""Executor-telemetry segment retention: fail-first acceptance.

RED before this slice: deploy/disk-retention.py had no executor_telemetry
target at all (policy class absent, planner absent), so
executor-telemetry.jsonl segments under ~/.local/state/colab-lab/ were
capped only by an out-of-repo mechanism (10MB x5, 2026-12-21) that is
UNKNOWN-alive and silently lost on a host migration.  The in-repo
internal/telemetry/rotation.go only renames, never deletes old segments.

GREEN contract (planner interface defined by this test):
  * policy["executor_telemetry"] class + threshold_registry entries;
  * mod._plan_executor_telemetry(policy, roots, now, tier, actions,
    plans, summary) with roots["executor_telemetry"], emitting
    data_class="executor-telemetry",
    action="delete-executor-telemetry-segment",
    op="delete_executor_telemetry_segment" (UNIFIED_APPLY_OPS) for the
    oldest settled rotated segments only, skip rows for everything kept,
    and summary["executor_telemetry"] accounting;
  * mod._apply_delete_executor_telemetry_segment(item) -> (ok, bytes,
    detail), inode-verified, refusing the active segment by name;
  * the active executor-telemetry.jsonl is never a candidate, unsettled
    (recent-mtime) rotated segments are in-flight and never deleted, and
    ordering is by mtime (rotation.go index grows with age, logrotate
    index shrinks with age, so index order is not a safe common order).

Fixtures use only disposable temp roots, never production paths.
"""
import importlib.util
import json
import os
import re
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE / "disk-retention.py"
POLICY = HERE / "disk-retention-policy.json"
ACTIVE = "executor-telemetry.jsonl"


def load_tool():
    spec = importlib.util.spec_from_file_location(
        "bridge_disk_retention_telemetry_test", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ExecutorTelemetryRetentionTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="disk-ret-tel-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "colab-lab"
        self.root.mkdir(parents=True)
        self.now = time.time()
        self.mod = load_tool()

    def write_seg(self, name, size=1000, age_hours=48.0):
        path = self.root / name
        path.write_bytes(b"x" * size)
        ts = self.now - age_hours * 3600.0
        os.utime(path, (ts, ts))
        return path

    def policy(self, **over):
        cfg = {
            "root": str(self.root),
            "active_file": ACTIVE,
            "segment_patterns": [
                r"^executor-telemetry\.[0-9]+\.jsonl(\.gz)?$",
                r"^executor-telemetry\.jsonl\.[0-9]+(\.gz)?$",
                r"^executor-telemetry\.jsonl-[0-9]{8}([-.][0-9]+)?(\.gz)?$",
            ],
            "keep_segments": 3,
            "max_total_bytes": 4000,
            "settle_minutes": 10,
        }
        cfg.update(over)
        return {"executor_telemetry": cfg}

    def plan(self, policy=None):
        plans = []
        summary = {"missing_roots": 0, "roots_scanned": 0, "errors": 0}
        self.mod._plan_executor_telemetry(
            policy or self.policy(),
            {"executor_telemetry": str(self.root)},
            self.now, "normal", {}, plans, summary)
        return plans, summary

    @staticmethod
    def deletes(plans):
        return [p for p in plans if p["action"] != "skip"]

    # -- policy file ---------------------------------------------------
    def test_policy_class_and_threshold_registry(self):
        doc = json.loads(POLICY.read_text(encoding="utf-8"))
        cfg = doc["executor_telemetry"]
        self.assertEqual(cfg["root"], "~/.local/state/colab-lab")
        self.assertEqual(cfg["active_file"], ACTIVE)
        self.assertEqual(cfg["keep_segments"], 5)
        self.assertEqual(cfg["max_total_bytes"], 60 * 1024 * 1024)
        self.assertGreater(cfg["settle_minutes"], 0)
        pats = [re.compile(p) for p in cfg["segment_patterns"]]
        for name in ("executor-telemetry.1.jsonl",
                     "executor-telemetry.12.jsonl.gz",
                     "executor-telemetry.jsonl.1",
                     "executor-telemetry.jsonl.5.gz",
                     "executor-telemetry.jsonl-20261220",
                     "executor-telemetry.jsonl-20261220.gz"):
            self.assertTrue(any(p.match(name) for p in pats), name)
        for name in (ACTIVE, "executor-telemetry.jsonl.bak",
                     "executor-telemetry.jsonl.tmp",
                     "other.jsonl.1", "session-backups"):
            self.assertFalse(any(p.match(name) for p in pats), name)
        entries = doc["threshold_registry"]["entries"]
        for key in ("executor_telemetry.keep_segments",
                    "executor_telemetry.max_total_bytes",
                    "executor_telemetry.settle_minutes"):
            self.assertIn(key, entries)
            self.assertEqual(entries[key]["value"],
                             cfg[key.split(".", 1)[1]])
            self.assertTrue(entries[key]["source"])
            self.assertTrue(entries[key]["review_trigger"])

    def test_op_registered_as_unified(self):
        self.assertIn("delete_executor_telemetry_segment",
                      self.mod.UNIFIED_APPLY_OPS)
        # Not in the regenerable-only apply-manifest allowlist: telemetry
        # segments are not regenerable, like audit/db-bak unified ops.
        self.assertNotIn("delete_executor_telemetry_segment",
                         self.mod.APPLY_RULES)

    # -- planner -------------------------------------------------------
    def test_eight_segments_over_cap_deletes_oldest_only(self):
        active = self.write_seg(ACTIVE, age_hours=0.01)
        segs = []
        for i in range(1, 9):  # rotation.go naming; .1 oldest .. .8 newest
            segs.append(self.write_seg(
                "executor-telemetry.%d.jsonl" % i,
                age_hours=48.0 - i))  # mtime ascending with index
        plans, summary = self.plan()
        dels = self.deletes(plans)
        self.assertEqual([Path(p["path"]).name for p in dels],
                         ["executor-telemetry.%d.jsonl" % i
                          for i in range(1, 6)])
        for p in dels:
            self.assertEqual(p["data_class"], "executor-telemetry")
            self.assertEqual(p["action"],
                             "delete-executor-telemetry-segment")
            self.assertEqual(p["op"], "delete_executor_telemetry_segment")
            self.assertEqual(p["bytes"], 1000)
            self.assertIn("st", p["meta"])
        kept = {Path(p["path"]).name for p in plans if p["action"] == "skip"}
        self.assertIn(ACTIVE, kept)
        for i in (6, 7, 8):
            self.assertIn("executor-telemetry.%d.jsonl" % i, kept)
        remaining = 9000 - sum(p["bytes"] for p in dels)
        self.assertLessEqual(remaining, 4000)
        tel = summary["executor_telemetry"]
        self.assertEqual(tel["segments"], 8)
        self.assertEqual(tel["total_bytes"], 9000)
        self.assertEqual(tel["planned_delete"], 5)
        self.assertEqual(tel["planned_bytes"], 5000)
        self.assertEqual(tel["over_cap_bytes_after_plan"], 0)
        self.assertTrue(active.exists())

    def test_logrotate_naming_orders_by_mtime_not_index(self):
        self.write_seg(ACTIVE, age_hours=0.01)
        # logrotate: .1 newest, .4 oldest; mtimes say the same.
        for i, age in ((1, 10.0), (2, 20.0), (3, 30.0), (4, 40.0)):
            self.write_seg("executor-telemetry.jsonl.%d" % i,
                           age_hours=age)
        plans, _summary = self.plan(self.policy(
            keep_segments=2, max_total_bytes=3000))
        self.assertEqual(
            [Path(p["path"]).name for p in self.deletes(plans)],
            ["executor-telemetry.jsonl.4", "executor-telemetry.jsonl.3"])

    def test_unsettled_and_active_never_deleted(self):
        self.write_seg(ACTIVE, size=9000, age_hours=0.01)  # alone over cap
        self.write_seg("executor-telemetry.1.jsonl", age_hours=0.01)
        self.write_seg("executor-telemetry.2.jsonl", age_hours=48.0)
        plans, summary = self.plan(self.policy(
            keep_segments=1, max_total_bytes=4000))
        names = [Path(p["path"]).name for p in self.deletes(plans)]
        self.assertNotIn(ACTIVE, names)
        self.assertNotIn("executor-telemetry.1.jsonl", names)
        # Newest settled segment is the floor; over-cap is reported, not
        # forced by deleting protected rows.
        self.assertEqual(names, [])
        self.assertGreater(
            summary["executor_telemetry"]["over_cap_bytes_after_plan"], 0)
        reasons = {Path(p["path"]).name: p["reason"]
                   for p in plans if p["action"] == "skip"}
        self.assertIn("active", reasons[ACTIVE])
        self.assertIn("in-flight", reasons["executor-telemetry.1.jsonl"])

    def test_byte_cap_can_trim_into_keep_window_to_newest_one(self):
        self.write_seg(ACTIVE, size=1000, age_hours=0.01)
        for i in range(1, 4):
            self.write_seg("executor-telemetry.%d.jsonl" % i, size=3000,
                           age_hours=48.0 - i)
        plans, summary = self.plan(self.policy(
            keep_segments=3, max_total_bytes=4000))
        self.assertEqual(
            [Path(p["path"]).name for p in self.deletes(plans)],
            ["executor-telemetry.1.jsonl", "executor-telemetry.2.jsonl"])
        self.assertEqual(
            summary["executor_telemetry"]["over_cap_bytes_after_plan"], 0)

    def test_zero_means_unlimited_and_unknown_files_untouched(self):
        self.write_seg(ACTIVE, age_hours=0.01)
        for i in range(1, 9):
            self.write_seg("executor-telemetry.%d.jsonl" % i,
                           age_hours=48.0 - i)
        self.write_seg("executor-telemetry.jsonl.bak", age_hours=99.0)
        self.write_seg("unrelated.jsonl", age_hours=99.0)
        os.symlink(self.root / "executor-telemetry.1.jsonl",
                   self.root / "executor-telemetry.9.jsonl")
        plans, _summary = self.plan(self.policy(
            keep_segments=0, max_total_bytes=0))
        self.assertEqual(self.deletes(plans), [])
        planned_names = {Path(p["path"]).name for p in plans}
        self.assertNotIn("executor-telemetry.jsonl.bak", planned_names)
        self.assertNotIn("unrelated.jsonl", planned_names)
        self.assertNotIn("executor-telemetry.9.jsonl", planned_names)

    def test_missing_root_is_reported_not_fatal(self):
        plans = []
        summary = {"missing_roots": 0, "roots_scanned": 0, "errors": 0}
        self.mod._plan_executor_telemetry(
            self.policy(),
            {"executor_telemetry": str(self.root / "absent")},
            self.now, "normal", {}, plans, summary)
        self.assertEqual(plans, [])
        self.assertFalse(summary["executor_telemetry"]["present"])

    # -- apply (function-level smoke: dry-run plan, then apply) --------
    def test_apply_deletes_old_keeps_active_inode(self):
        active = self.write_seg(ACTIVE, age_hours=0.01)
        for i in range(1, 9):
            self.write_seg("executor-telemetry.%d.jsonl" % i,
                           age_hours=48.0 - i)
        active_ino = os.lstat(active).st_ino
        plans, _summary = self.plan()
        # Dry-run: planning alone mutated nothing.
        self.assertEqual(len(list(self.root.iterdir())), 9)
        for item in self.deletes(plans):
            ok, actual, detail = \
                self.mod._apply_delete_executor_telemetry_segment(item)
            self.assertTrue(ok, detail)
            self.assertEqual(actual, 1000)
            self.assertFalse(Path(item["path"]).exists())
            # Re-applying the same item fails closed (inode gone).
            ok2, _a2, _d2 = \
                self.mod._apply_delete_executor_telemetry_segment(item)
            self.assertFalse(ok2)
        self.assertEqual(os.lstat(active).st_ino, active_ino)
        self.assertEqual(
            sorted(p.name for p in self.root.iterdir()),
            sorted([ACTIVE, "executor-telemetry.6.jsonl",
                    "executor-telemetry.7.jsonl",
                    "executor-telemetry.8.jsonl"]))
        # Even a hand-forged item naming the active segment is refused.
        st = os.lstat(active)
        forged = {"path": str(active), "meta": {"st": st}}
        ok, _actual, detail = \
            self.mod._apply_delete_executor_telemetry_segment(forged)
        self.assertFalse(ok)
        self.assertIn("active", detail)
        self.assertEqual(os.lstat(active).st_ino, active_ino)


if __name__ == "__main__":
    unittest.main()
