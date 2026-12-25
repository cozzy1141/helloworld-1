#!/usr/bin/env python3
import unittest
from datetime import datetime, timezone, timedelta
from deploy_claim import build_claim

NOW = datetime(2026, 12, 25, 8, 10, tzinfo=timezone(timedelta(hours=8)))
QUEUE = {"queue": [
    {"包名": "a", "状态": "merged_S3", "repo": "bridge",
     "判定": "flag BRIDGE_RELAY_ZSTD=on 启用", "验收判据": "S7 真行"},
    {"包名": "b", "状态": "merged_S3", "repo": "bridge"},
    {"包名": "c", "状态": "queued", "repo": "bridge"},
    {"包名": "d", "状态": "held_red", "repo": "bridge"},
]}


class ClaimTest(unittest.TestCase):
    def test_counts_and_deadline(self):
        c = build_claim(QUEUE, beta_sha="ae12ea4e", now=NOW, owner="主会话")
        self.assertEqual(c["merged_count"], 2)
        self.assertEqual(c["deadline"], "2026-12-25T08:40:00+08:00")
        self.assertEqual(c["image_tag_shape"], "sha-ae12ea4e")
        self.assertIn("BRIDGE_RELAY_ZSTD", [f["flag"] for f in c["enable_checklist"]])

    def test_missing_beta_unknown(self):
        c = build_claim(QUEUE, beta_sha=None, now=NOW, owner="主会话")
        self.assertEqual(c["beta_sha"], "UNKNOWN")
        self.assertEqual(c["image_tag_shape"], "UNKNOWN")
        self.assertEqual(c["verdict"], "UNKNOWN")

    def test_no_merged_no_claim(self):
        c = build_claim({"queue": []}, beta_sha="abc", now=NOW, owner="主会话")
        self.assertEqual(c["verdict"], "NO_MERGED")
        self.assertEqual(c["merged_count"], 0)

    def test_checklist_has_canary_rollback(self):
        c = build_claim(QUEUE, beta_sha="ae12ea4e", now=NOW, owner="主会话")
        text = str(c)
        self.assertIn("canary", text)
        self.assertIn("rollback", text)
        self.assertIn("过期升P0", text)


if __name__ == "__main__":
    unittest.main()
