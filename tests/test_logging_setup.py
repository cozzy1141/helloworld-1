#!/usr/bin/env python3
"""统一日志系统的离线测试：脱敏、轮转、读取、任务日志与清理。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import logging_setup as ls  # noqa: E402


class LoggingSetupTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name) / "logs"
        self.component = f"test-{uuid.uuid4().hex[:8]}"
        self.logger = ls.configure(self.component, log_dir=self.dir, console=False)

    def tearDown(self) -> None:
        ls.reset(self.component)
        ls.clear_context()
        self._tmp.cleanup()

    def _lines(self) -> list[dict]:
        path = self.dir / f"{self.component}.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines() if line]

    def test_writes_jsonl_with_standard_fields(self):
        self.logger.info("hello", extra={"event": "unit", "job": "abc"})
        rows = self._lines()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["v"], 1)
        self.assertEqual(row["level"], "INFO")
        self.assertEqual(row["component"], self.component)
        self.assertEqual(row["event"], "unit")
        self.assertEqual(row["msg"], "hello")
        self.assertEqual(row["job"], "abc")
        self.assertRegex(row["ts"], r"^\d{4}-\d{2}-\d{2}T.*Z$")

    def test_redacts_secrets_in_message_and_fields(self):
        self.logger.info(
            "login password=hunter2 cookie=cl_session=abc.def refresh_token=xyz "
            "--token cli-secret token: ya29.abcdefghijklmnopqrstuvwxyz",
            extra={
                "event": "login",
                "password": "hunter2",
                "nested": {"api_key": "k-1"},
                "cookie": "cl_session=abc",
            },
        )
        row = self._lines()[0]
        self.assertEqual(row["password"], "[redacted]")
        self.assertEqual(row["nested"]["api_key"], "[redacted]")
        self.assertEqual(row["cookie"], "[redacted]")
        self.assertNotIn("hunter2", row["msg"])
        self.assertNotIn("abc.def", row["msg"])
        self.assertNotIn("xyz", row["msg"])
        self.assertNotIn("cli-secret", row["msg"])
        self.assertNotIn("ya29.abcdefghijklmnopqrstuvwxyz", row["msg"])
        self.assertIn("[redacted]", row["msg"])

    def test_context_fields_are_attached(self):
        ls.bind_context(request_id="req-1", job="job-1")
        self.logger.info("with context", extra={"event": "ctx"})
        ls.clear_context()
        row = self._lines()[0]
        self.assertEqual(row["request_id"], "req-1")
        self.assertEqual(row["job"], "job-1")

    def test_level_filter_and_query(self):
        self.logger.debug("d", extra={"event": "debug"})
        self.logger.info("job started", extra={"event": "job_start"})
        self.logger.warning("job failed", extra={"event": "job_finish"})
        path = self.dir / f"{self.component}.jsonl"
        self.assertEqual(
            [r["event"] for r in ls.read_entries(path, level="WARNING")], ["job_finish"]
        )
        self.assertEqual(
            [r["event"] for r in ls.read_entries(path, query="started")], ["job_start"]
        )
        self.assertEqual(len(ls.read_entries(path, limit=1)), 1)

    def test_rotation_keeps_backups(self):
        ls.reset(self.component)
        self.logger = ls.configure(
            self.component, log_dir=self.dir, console=False, max_bytes=1024, backups=2
        )
        for i in range(80):
            self.logger.info("x" * 200, extra={"event": "rot", "i": i})
        names = sorted(p.name for p in self.dir.glob(f"{self.component}.jsonl*"))
        self.assertIn(f"{self.component}.jsonl", names)
        self.assertTrue(any(name.endswith(".jsonl.1") for name in names), names)
        self.assertLessEqual(len(names), 3, "backups=2 时最多 3 个文件")

    def test_list_resolve_and_download(self):
        self.logger.info("x", extra={"event": "unit"})
        files = ls.list_files(self.dir)
        self.assertIn(
            {"name": f"{self.component}.jsonl"}, [{k: f[k] for k in ("name",)} for f in files]
        )
        path = ls.resolve_file(self.dir, f"{self.component}.jsonl")
        self.assertIsNotNone(path)
        self.assertIsNone(ls.resolve_file(self.dir, "../admin.jsonl"))
        self.assertIsNone(ls.resolve_file(self.dir, "../../etc.jsonl"))
        self.assertIsNone(ls.resolve_file(self.dir, "/etc/passwd"))
        self.assertIsNone(ls.resolve_file(self.dir, ""))
        self.assertIsNone(ls.read_file(self.dir, "../admin.jsonl"))
        self.assertIsNone(ls.read_file(self.dir, "/etc/passwd"))
        self.assertIsNone(ls.resolve_file(self.dir, "not-a-log.txt"))
        link = self.dir / "evil.jsonl"
        try:
            link.symlink_to(path)
        except OSError:
            link = None
        if link is not None:
            self.assertIsNone(ls.resolve_file(self.dir, "evil.jsonl"))
        data, truncated = ls.read_file(self.dir, f"{self.component}.jsonl")
        self.assertIn(b'"event": "unit"', data)
        self.assertFalse(truncated)

    def test_job_log_redacts_and_truncates(self):
        root = self.dir / "jobs"
        meta = ls.write_job_log(
            root,
            "0123456789ab",
            header={"job": "0123456789ab", "password": "hunter2"},
            stdout="ok token=abc123\n" + "x" * 500,
            stderr="warn ya29.abcdefghijklmnopqrstuvwxyz\n",
            max_bytes=300,
        )
        self.assertTrue(meta["available"])
        self.assertTrue(meta["truncated"])
        data = ls.read_job_log(root, "0123456789ab")
        self.assertIsNotNone(data)
        text = data.decode()
        self.assertNotIn("hunter2", text)
        self.assertNotIn("abc123", text)
        self.assertNotIn("ya29.abcdefghijklmnopqrstuvwxyz", text)
        self.assertIn("job log truncated", text)
        self.assertIsNotNone(ls.job_log_meta(root, "0123456789ab"))
        self.assertIsNone(ls.job_log_meta(root, "not-an-id"))

    def test_job_log_prunes_old_files(self):
        root = self.dir / "jobs"
        root.mkdir(parents=True)
        ids = [f"{i:012x}" for i in range(1, 6)]
        for index, job_id in enumerate(ids):
            path = root / f"{job_id}.log"
            path.write_text("x")
            os.utime(path, (1000 + index, 1000 + index))
        removed = ls.prune_job_logs(root, max_files=3, max_bytes=10**9)
        self.assertEqual(removed, 2)
        self.assertEqual(
            sorted(p.name for p in root.glob("*.log")), [f"{job_id}.log" for job_id in ids[2:]]
        )
        removed = ls.prune_job_logs(root, max_files=10, max_bytes=1)
        self.assertEqual(removed, 2)
        self.assertEqual(
            [p.name for p in root.glob("*.log")], [f"{ids[-1]}.log"], "最旧的一份始终保留"
        )

    def test_unknown_level_rejected(self):
        with self.assertRaises(ValueError):
            ls.configure(self.component, log_dir=self.dir, level="LOUD")
        with self.assertRaises(ValueError):
            ls.read_entries(self.dir / "missing.jsonl", level="LOUD")


if __name__ == "__main__":
    unittest.main(verbosity=2)
