#!/usr/bin/env python3
"""上传存储的单测：文件名/大小/UTF-8/权限/预算 GC。全部离线。"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import uploads  # noqa: E402


class UploadStoreTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "uploads"
        self.store = uploads.UploadStore(self.root)

    def tearDown(self):
        self._tmp.cleanup()

    def _age(self, upload_id: str, created: float) -> None:
        path = self.store._meta_path(upload_id)
        meta = json.loads(path.read_text())
        meta["created"] = created
        path.write_text(json.dumps(meta))

    def test_save_get_roundtrip_and_sha256(self):
        meta = self.store.save("train.py", "print('hi')\n")
        self.assertEqual(meta["filename"], "train.py")
        self.assertEqual(meta["size"], len("print('hi')\n"))
        got = self.store.get(meta["id"])
        self.assertEqual(got, meta)
        self.assertEqual(self.store.read_source(meta["id"]), "print('hi')\n")
        import hashlib

        self.assertEqual(meta["sha256"], hashlib.sha256(b"print('hi')\n").hexdigest())

    def test_permissions_are_private(self):
        meta = self.store.save("a.py", "x = 1\n")
        self.assertEqual(oct(self.root.stat().st_mode & 0o777), "0o700")
        self.assertEqual(oct(self.store.path_for(meta["id"]).stat().st_mode & 0o777), "0o600")
        self.assertEqual(oct(self.store._meta_path(meta["id"]).stat().st_mode & 0o777), "0o600")

    def test_rejects_path_like_and_non_py_filenames(self):
        bad = [
            "../x.py",
            "a/b.py",
            "a\\b.py",
            ".hidden.py",
            "x.exe",
            "x.sh",
            "x",
            "x" * 65 + ".py",
            "x y.py",
            "c:evil.py",
        ]
        for name in bad:
            with self.assertRaises(uploads.UploadError, msg=name) as ctx:
                self.store.save(name, "print(1)\n")
            self.assertIn(ctx.exception.error_code, ("invalid_filename", "invalid_ext"))

    def test_rejects_empty_and_nul(self):
        for text in ("", "   \n\t", "print(1)\x00\n"):
            with self.assertRaises(uploads.UploadError):
                self.store.save("a.py", text)

    def test_size_limit_boundary(self):
        text = "a" * uploads.MAX_UPLOAD_BYTES
        meta = self.store.save("a.py", text)
        self.assertEqual(meta["size"], uploads.MAX_UPLOAD_BYTES)
        with self.assertRaises(uploads.UploadError) as ctx:
            self.store.save("b.py", text + "a")
        self.assertEqual(ctx.exception.error_code, "upload_too_large")

    def test_same_filename_gets_different_ids(self):
        a = self.store.save("same.py", "a=1\n")
        b = self.store.save("same.py", "a=2\n")
        self.assertNotEqual(a["id"], b["id"])
        self.assertNotEqual(a["sha256"], b["sha256"])

    def test_invalid_ids_never_touch_paths(self):
        for bad in ("../x", "x", "", "ABCDEF123456", "g" * 12):
            with self.assertRaises(uploads.UploadError):
                self.store.path_for(bad)
            self.assertIsNone(self.store.get(bad))

    def test_delete_removes_directory_and_returns_false_again(self):
        meta = self.store.save("a.py", "x = 1\n")
        target = self.store.path_for(meta["id"]).parent
        self.assertTrue(self.store.delete(meta["id"]))
        self.assertFalse(target.exists())
        self.assertIsNone(self.store.get(meta["id"]))
        self.assertFalse(self.store.delete(meta["id"]))

    def test_gc_expires_by_ttl_but_keeps_protected(self):
        old = self.store.save("old.py", "a\n")
        mid = self.store.save("mid.py", "b\n")
        new = self.store.save("new.py", "c\n")
        self._age(old["id"], 1000.0)
        self._age(mid["id"], 2000.0)
        self._age(new["id"], 99_000.0)
        removed = self.store.gc(ttl_days=1, now=100_000.0, keep_ids=[mid["id"]])
        self.assertEqual(removed, 1)
        self.assertIsNone(self.store.get(old["id"]))
        self.assertIsNotNone(self.store.get(mid["id"]), "被任务引用的上传不能被 TTL 删")
        self.assertIsNotNone(self.store.get(new["id"]))

    def test_gc_budget_removes_oldest_first_and_keeps_newest(self):
        a = self.store.save("a.py", "a" * 10)
        b = self.store.save("b.py", "b" * 10)
        c = self.store.save("c.py", "c" * 10)
        self._age(a["id"], 1000.0)
        self._age(b["id"], 2000.0)
        self._age(c["id"], 3000.0)
        removed = self.store.gc(budget_bytes=15)
        self.assertEqual(removed, 2)
        self.assertIsNone(self.store.get(a["id"]))
        self.assertIsNone(self.store.get(b["id"]))
        self.assertIsNotNone(self.store.get(c["id"]))

    def test_list_newest_first_and_used_bytes_monotonic(self):
        a = self.store.save("a.py", "a" * 3)
        self._age(a["id"], 1000.0)
        b = self.store.save("b.py", "b" * 5)
        self._age(b["id"], 2000.0)
        self.assertEqual([m["id"] for m in self.store.list()], [b["id"], a["id"]])
        before = self.store.used_bytes()
        c = self.store.save("c.py", "c" * 7)
        self.assertGreater(self.store.used_bytes(), before)
        self.assertIn(c["id"], [m["id"] for m in self.store.list()])

    def test_referenced_only_by_active_jobs(self):
        meta = self.store.save("a.py", "x\n")
        uid = meta["id"]
        self.assertTrue(
            self.store.referenced(
                uid, [{"status": "queued", "source": {"kind": "upload", "upload_id": uid}}]
            )
        )
        self.assertFalse(
            self.store.referenced(
                uid, [{"status": "ok", "source": {"kind": "upload", "upload_id": uid}}]
            )
        )
        self.assertFalse(
            self.store.referenced(
                uid, [{"status": "queued", "source": {"kind": "script", "name": "env_report.py"}}]
            )
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
