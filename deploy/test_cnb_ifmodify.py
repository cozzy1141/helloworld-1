#!/usr/bin/env python3
"""Static checks for the .cnb.yml ifModify path sets.

The pipeline uses ifModify on main push / PR docker jobs. A path used by a job
must be covered, and pure documentation commits must not silently skip the main
push verification (see CNB-CRED-BROKER-0848).
"""
import pathlib
import re
import unittest

REPO = pathlib.Path(__file__).resolve().parents[1]
CNB = REPO / ".cnb.yml"


def job_block(text, name):
    m = re.search(r"(?m)^    - name: %s\s*$" % re.escape(name), text)
    if not m:
        raise AssertionError("job %r not found" % name)
    rest = text[m.end():]
    nxt = re.search(r"(?m)^    - name: ", rest)
    return rest[:nxt.start()] if nxt else rest


def if_modify(job):
    m = re.search(r"(?m)^      ifModify:\n((?:        - .*\n)+)", job)
    if not m:
        raise AssertionError("ifModify missing")
    return [line.strip()[2:].strip().strip('"') for line in m.group(1).splitlines()]


class CNBIfModifyTest(unittest.TestCase):
    def setUp(self):
        self.text = CNB.read_text(encoding="utf-8")

    def test_every_main_and_pr_job_has_ifmodify(self):
        for name in ("docker-images-main-push", "windows-exe-main-push",
                     "docker-images-pr-build-only"):
            self.assertIn("ifModify:", job_block(self.text, name), name)

    def test_docker_jobs_cover_used_and_doc_paths(self):
        for name in ("docker-images-main-push", "docker-images-pr-build-only"):
            paths = if_modify(job_block(self.text, name))
            for want in ("deploy/**", "cmd/**", "internal/**", "scripts/**",
                         "docs/**", "reports/**", "go.mod", "go.sum", ".cnb.yml"):
                self.assertIn(want, paths, "%s misses %s" % (name, want))

    def test_windows_job_covers_scripts_and_docs(self):
        paths = if_modify(job_block(self.text, "windows-exe-main-push"))
        for want in ("cmd/**", "internal/**", "deploy/windows/**", "scripts/**",
                     "docs/**", "reports/**", "go.mod", "go.sum", ".cnb.yml"):
            self.assertIn(want, paths, "windows misses %s" % want)


if __name__ == "__main__":
    unittest.main(verbosity=2)
