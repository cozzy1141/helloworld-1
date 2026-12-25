#!/usr/bin/python3
"""§2.3 session-git 全局 CAS retention 识别测试（fail-first）。

<root>/objects/ 是全局 CAS（loose <sha256>.json.zst），<root>/packs/
是打包段；两者都不是 session 目录。live 集 = root latest *.json +
各 session snapshot-*.json 中的 v3 引用（v=3/enc=zstd/ref=64hex）。
删除 fail-closed：默认只报不删；loose orphan 候选须 tier
reclaim_session_git + policy session_git.cas_delete_enabled=true +
宽限期三门齐；引用/段索引解析失败零候选；pack 段内 orphan 只计数
（压缩回收归 Go sweep，retention 绝不删 .pack）。
"""
import hashlib
import importlib.util
import json
import os
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE / "disk-retention.py"


def load_mod():
    spec = importlib.util.spec_from_file_location("disk_retention_cas", str(TOOL))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def ref_of(tag):
    return hashlib.sha256(tag.encode()).hexdigest()


class CasRetentionTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_mod()
        self._tmp = tempfile.TemporaryDirectory(prefix="cas-retention-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "session-git"
        (self.root / "objects").mkdir(parents=True)
        (self.root / "packs").mkdir(parents=True)
        self.now = time.time()
        self.live_ref = ref_of("live")
        self.hist_ref = ref_of("hist-live")
        self.orphan_ref = ref_of("orphan")
        self.pack_live_ref = ref_of("pack-live")
        self.pack_orphan_ref = ref_of("pack-orphan")

    def write_ref(self, path, ref):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(
            {"v": 3, "enc": "zstd", "ref": ref, "at": int(self.now - 86400),
             "raw_bytes": 10, "stored_bytes": 5, "trace": "tr", "sid": "sid"}),
            encoding="utf-8")

    def write_loose(self, ref, age_hours=72, size=100):
        p = self.root / "objects" / (ref + ".json.zst")
        p.write_bytes(b"z" * size)
        ts = self.now - age_hours * 3600
        os.utime(p, (ts, ts))
        return p

    def write_pack(self, entries, age_hours=72):
        # entries: [(ref, stored_bytes)]
        pack = self.root / "packs" / "pack-0001.pack"
        blob = b""
        idx_entries = []
        for ref, n in entries:
            idx_entries.append({"ref": ref, "offset": len(blob),
                                "length": n, "stored_bytes": n})
            blob += b"p" * n
        pack.write_bytes(blob)
        (self.root / "packs" / "pack-0001.idx.json").write_text(json.dumps(
            {"v": 1, "pack": "pack-0001.pack", "entries": idx_entries}),
            encoding="utf-8")
        ts = self.now - age_hours * 3600
        os.utime(pack, (ts, ts))
        return pack

    def seed(self, orphan_age_hours=72):
        self.write_ref(self.root / "tr1.json", self.live_ref)
        self.write_ref(self.root / "sid1" / "snapshot-0001.json", self.hist_ref)
        self.write_ref(self.root / "tr2.json", self.pack_live_ref)
        self.live_obj = self.write_loose(self.live_ref)
        self.hist_obj = self.write_loose(self.hist_ref)
        self.orphan_obj = self.write_loose(self.orphan_ref,
                                           age_hours=orphan_age_hours)
        self.pack = self.write_pack([(self.pack_live_ref, 40),
                                     (self.pack_orphan_ref, 60)])

    def plan(self, cas_delete=False, reclaim=True):
        policy = {"session_git": {"cas_delete_enabled": cas_delete,
                                  "cas_orphan_grace_hours": 24}}
        roots = {"session_git": str(self.root)}
        actions = {"reclaim_session_git": reclaim}
        plans, summary = [], {"missing_roots": 0, "roots_scanned": 0,
                              "errors": 0}
        self.mod._plan_session_git(policy, roots, self.now, "low",
                                   actions, plans, summary, codeg=None)
        return plans, summary["session_git"]

    def cas_candidates(self, plans):
        return [p for p in plans if p["action"] != "skip"
                and "/objects/" in p["path"]]

    def test_live_orphan_counts_and_objects_not_session(self):
        self.seed()
        plans, sg = self.plan()
        self.assertEqual(sg["cas_referenced"], 3)
        self.assertEqual(sg["cas_loose_live"], 2)
        self.assertEqual(sg["cas_loose_orphan"], 1)
        self.assertEqual(sg["cas_pack_live"], 1)
        self.assertEqual(sg["cas_pack_orphan"], 1)
        self.assertEqual(sg["cas_parse_errors"], 0)
        # objects/ 不当 session：CAS 对象不进 session files 计数，
        # 也不产生以 objects 为 session 的计划项。
        cas_paths = [p for p in plans if "/objects/" in p["path"]
                     or "/packs/" in p["path"]]
        for p in cas_paths:
            self.assertIn("cas-", p["reason"])
        # 默认只报不删：reclaim tier 开、cas_delete 未开 => 零候选。
        self.assertEqual(self.cas_candidates(plans), [])
        orphan_items = [p for p in plans
                        if p["path"] == str(self.orphan_obj)]
        self.assertEqual(len(orphan_items), 1)
        self.assertEqual(orphan_items[0]["action"], "skip")
        self.assertIn("cas-orphan-report-only", orphan_items[0]["reason"])

    def test_delete_enabled_old_orphan_candidate_live_and_pack_safe(self):
        self.seed()
        plans, sg = self.plan(cas_delete=True, reclaim=True)
        cands = self.cas_candidates(plans)
        self.assertEqual([c["path"] for c in cands], [str(self.orphan_obj)])
        self.assertEqual(cands[0]["op"], "delete_session_git")
        self.assertIn("cas-orphan", cands[0]["reason"])
        # pack 段永不候选（删 .pack 会误杀段内 live）。
        self.assertFalse(any("/packs/" in p["path"] and p["action"] != "skip"
                             for p in plans))
        # tier 门关时同配置零候选。
        plans2, _ = self.plan(cas_delete=True, reclaim=False)
        self.assertEqual(self.cas_candidates(plans2), [])

    def test_young_orphan_grace_zero_candidate(self):
        self.seed(orphan_age_hours=1)
        plans, sg = self.plan(cas_delete=True, reclaim=True)
        self.assertEqual(self.cas_candidates(plans), [])
        self.assertEqual(sg["cas_loose_orphan_young"], 1)

    def test_bad_v3_ref_fail_closed_zero_delete(self):
        self.seed()
        (self.root / "bad.json").write_text(
            '{"v":3,"enc":"zstd","ref":"zz"}', encoding="utf-8")
        plans, sg = self.plan(cas_delete=True, reclaim=True)
        self.assertGreaterEqual(sg["cas_parse_errors"], 1)
        self.assertEqual(self.cas_candidates(plans), [])
        orphan_items = [p for p in plans
                        if p["path"] == str(self.orphan_obj)]
        self.assertTrue(orphan_items)
        self.assertIn("cas-ref-parse-failed", orphan_items[0]["reason"])


if __name__ == "__main__":
    unittest.main()
