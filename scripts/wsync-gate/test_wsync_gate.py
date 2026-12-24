#!/usr/bin/env python3
import unittest
from wsync_gate import evaluate, DEFAULT_REPOS

def row(repo, **kw):
    r = {"repo": repo, "dir_exists": True, "git_exists": True,
         "head_sha": "abc123", "expected_head": "abc123",
         "origin_url": f"https://github.com/x/{repo}",
         "push_url": f"https://broker/x/{repo}",
         "expected_origin_url": f"https://github.com/x/{repo}",
         "expected_push_url": f"https://broker/x/{repo}"}
    r.update(kw); return r

def all_ready():
    return [row(r) for r in DEFAULT_REPOS]

class WsyncGateTest(unittest.TestCase):
    def test_all_ready_pass(self):
        v = evaluate(all_ready())
        self.assertEqual(v["verdict"], "PASS"); self.assertEqual(v["rc"], 0)
        self.assertTrue(all(x["status"] == "ready" for x in v["repos"]))
        self.assertEqual(v["gaps"], [])

    def test_missing_repo_fail_with_gap_and_action(self):
        rows = [row(r) for r in DEFAULT_REPOS if r != "okx"]
        v = evaluate(rows)
        self.assertEqual(v["verdict"], "FAIL"); self.assertEqual(v["rc"], 1)
        gap = [g for g in v["gaps"] if g["repo"] == "okx"][0]
        self.assertEqual(gap["status"], "missing_dir")
        self.assertIn(gap["clone_tier"], ("partial", "full"))

    def test_missing_dir_and_broken_git(self):
        rows = all_ready(); rows[0] = row("bridge", dir_exists=False)
        rows[1] = row("colab-lab", git_exists=False)
        v = evaluate(rows)
        st = {x["repo"]: x["status"] for x in v["repos"]}
        self.assertEqual(st["bridge"], "missing_dir")
        self.assertEqual(st["colab-lab"], "broken_git")
        self.assertEqual(v["rc"], 1)

    def test_head_mismatch(self):
        rows = all_ready(); rows[2] = row("okx", head_sha="deadbeef")
        v = evaluate(rows)
        st = {x["repo"]: x["status"] for x in v["repos"]}
        self.assertEqual(st["okx"], "head_mismatch"); self.assertEqual(v["rc"], 1)

    def test_url_mismatch(self):
        rows = all_ready(); rows[3] = row("newapi", push_url="https://github.com/x/newapi")
        v = evaluate(rows)
        st = {x["repo"]: x["status"] for x in v["repos"]}
        self.assertEqual(st["newapi"], "url_mismatch"); self.assertEqual(v["rc"], 1)

    def test_missing_field_unknown(self):
        rows = all_ready(); del rows[0]["head_sha"]
        v = evaluate(rows)
        self.assertEqual(v["verdict"], "UNKNOWN"); self.assertEqual(v["rc"], 3)

    def test_empty_unknown(self):
        v = evaluate([])
        self.assertEqual(v["verdict"], "UNKNOWN"); self.assertEqual(v["rc"], 3)

    def test_custom_repo_list_and_merge_tier(self):
        v = evaluate([row("bridge")], expected_repos=["bridge", "management"],
                     merge_repos={"management"})
        gap = [g for g in v["gaps"] if g["repo"] == "management"][0]
        self.assertEqual(gap["clone_tier"], "full")

if __name__ == "__main__":
    unittest.main()
