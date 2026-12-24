import unittest
from cas_sweep_gate import judge

PREREQS = [
    {"name": "session-git", "evidence_files": ["cmd/acp-remote/session_git_snapshot.go"]},
    {"name": "image-prune", "evidence_files": ["deploy/test_storage_image_prune.py", "deploy/docker/Dockerfile"]},
]

def q(*entries):
    return {"queue": list(entries)}

class TestCasSweepGate(unittest.TestCase):
    def test_both_merged_releasable(self):
        r = judge(q(
            {"包名": "a", "状态": "merged_S3", "文件清单": ["cmd/acp-remote/session_git_snapshot.go"]},
            {"包名": "b", "状态": "merged_S3", "文件清单": ["deploy/test_storage_image_prune.py"]},
        ), PREREQS)
        self.assertEqual(r["verdict"], "RELEASABLE"); self.assertEqual(r["rc"], 0)

    def test_queued_not_counted(self):
        r = judge(q(
            {"包名": "a", "状态": "merged_S3", "文件清单": ["cmd/acp-remote/session_git_snapshot.go"]},
            {"包名": "b", "状态": "queued", "文件清单": ["deploy/docker/Dockerfile"]},
        ), PREREQS)
        self.assertEqual(r["verdict"], "STILL_HELD"); self.assertEqual(r["rc"], 1)
        self.assertIn("image-prune", r["gaps"])

    def test_missing_prereq_gap(self):
        r = judge(q({"包名": "a", "状态": "merged_S3", "文件清单": []}), PREREQS)
        self.assertEqual(r["verdict"], "STILL_HELD")
        self.assertEqual(sorted(r["gaps"]), ["image-prune", "session-git"])

    def test_empty_unknown(self):
        r = judge({"queue": []}, PREREQS)
        self.assertEqual(r["verdict"], "UNKNOWN"); self.assertEqual(r["rc"], 3)

    def test_held_superseded_not_counted(self):
        r = judge(q(
            {"包名": "a", "状态": "held_red_superseded", "文件清单": ["cmd/acp-remote/session_git_snapshot.go", "deploy/docker/Dockerfile"]},
        ), PREREQS)
        self.assertEqual(r["verdict"], "STILL_HELD")

if __name__ == "__main__":
    unittest.main()
