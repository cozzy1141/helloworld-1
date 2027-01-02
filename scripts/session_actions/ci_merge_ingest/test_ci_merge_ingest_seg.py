import unittest
from ci_merge_ingest_seg import ci_merge_ingest_seg

class Seg(unittest.TestCase):
    def test_counts(self):  # S1/S4
        recs=[{"ok":True},{"ok":False},{"ok":None},{}]
        self.assertEqual(ci_merge_ingest_seg(recs),
            "｜ci_merge_ingest_event:样本4 绿1 红1 未知2")
    def test_empty_neutral(self):  # S2/S8
        self.assertEqual(ci_merge_ingest_seg([]),
            "｜ci_merge_ingest_event:样本0 绿0 红0 未知0")
        self.assertEqual(ci_merge_ingest_seg(None),
            "｜ci_merge_ingest_event:样本0 绿0 红0 未知0")
    def test_bad_records(self):  # S3
        self.assertIn("未知2", ci_merge_ingest_seg(["x",42]))
if __name__=="__main__": unittest.main()
