#!/usr/bin/env python3
"""resolve_task 契约测: push diff tasks/*.md -> task_id/task_ref.

场景: S1 happy 单 tasks 文件; S2 boundary 多文件取最新/无 tasks;
S3 error 畸形 task_id/frontmatter; S4 wiring 真 git 仓 diff;
S5 regression canary 兼容 (无 tasks 时 found=false, workflow 回退 canary).
change_kind=infra, 必需类 集成/验收/回归 (+单元).
"""
import os
import subprocess
import tempfile
import unittest

import resolve_task as rt


class ParseTaskId(unittest.TestCase):
    def test_frontmatter_wins(self):
        content = "---\ntask_id: dash-actions-accounts\n---\n正文\n"
        self.assertEqual(
            rt.parse_task_id(content, "tasks/other-1234abcd.md"),
            "dash-actions-accounts")

    def test_first_line_task_id(self):
        self.assertEqual(
            rt.parse_task_id("task_id: plan-81\n正文", "tasks/x.md"),
            "plan-81")

    def test_filename_strips_dispatch_suffix(self):
        # backend dispatch_id = taskID + "-" + 8hex, 文件名即 dispatch_id
        self.assertEqual(
            rt.parse_task_id("# canary\n", "tasks/dash-canary-1a2b3c4d.md"),
            "dash-canary")

    def test_filename_plain(self):
        self.assertEqual(rt.parse_task_id("", "tasks/plan-81.md"), "plan-81")

    def test_invalid_frontmatter_falls_back_to_filename(self):
        content = "---\ntask_id: ../evil\n---\n"
        self.assertEqual(
            rt.parse_task_id(content, "tasks/ok-task-deadbeef.md"),
            "ok-task")


class PickLatest(unittest.TestCase):
    def test_newest_by_commit_time(self):
        items = [("tasks/a-11111111.md", 100), ("tasks/b-22222222.md", 200),
                 ("tasks/c-33333333.md", 150)]
        self.assertEqual(rt.pick_latest(items), "tasks/b-22222222.md")

    def test_empty(self):
        self.assertEqual(rt.pick_latest([]), "")


class GitDiffWiring(unittest.TestCase):
    def _git(self, cwd, *args):
        subprocess.run(["git", "-C", cwd, "-c", "user.email=t@t",
                        "-c", "user.name=t", *args],
                       check=True, capture_output=True)

    def _sha(self, cwd):
        return subprocess.check_output(
            ["git", "-C", cwd, "rev-parse", "HEAD"], text=True).strip()

    def test_push_diff_finds_new_task(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            open(os.path.join(d, "canary-task.md"), "w").write("canary\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "base")
            before = self._sha(d)
            os.makedirs(os.path.join(d, "tasks"))
            open(os.path.join(d, "tasks/dash-canary-1a2b3c4d.md"), "w").write(
                "# actions canary\nReply verdict=done.\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "dispatch")
            out = rt.resolve(d, before, self._sha(d))
            self.assertEqual(out, {"found": "true", "task_id": "dash-canary",
                                   "task_ref": "tasks/dash-canary-1a2b3c4d.md"})

    def test_no_task_change_not_found(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            open(os.path.join(d, "README.md"), "w").write("x\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "base")
            before = self._sha(d)
            open(os.path.join(d, "README.md"), "w").write("y\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "docs")
            self.assertEqual(rt.resolve(d, before, self._sha(d))["found"],
                             "false")

    def test_zero_before_falls_back_to_head_commit(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            os.makedirs(os.path.join(d, "tasks"))
            open(os.path.join(d, "tasks/t1-aaaaaaaa.md"), "w").write("x\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "first")
            out = rt.resolve(d, "0" * 40, self._sha(d))
            self.assertEqual(out["task_id"], "t1")


if __name__ == "__main__":
    unittest.main()
