#!/usr/bin/env python3
"""Drive 存储调度层测试：快照 + 内容寻址 blob + manifest + latest 原子发布 + GC + 状态退避。

rclone 用 FakeRclone 注入，不依赖真 rclone / 网络。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import cred  # noqa: E402
import drive_scheduler as ds  # noqa: E402
import vault_backup  # noqa: E402


class FakeRclone:
    """最小 rclone：copyto / lsjson --stat / lsf / moveto / purge / deletefile / about。

    远端文件存在 `files[remote]`（形如 `fake:data/...`）；目录由文件路径反推，
    这样 `lsf --dirs-only` 与 `lsf -R --files-only` 的结果自洽。
    """

    _VALUE_FLAGS = {
        "--config",
        "--log-level",
        "--retries",
        "--low-level-retries",
        "--timeout",
        "--contimeout",
        "--transfers",
        "--checkers",
    }

    def __init__(self, about_text: str = "Total: 15 GiB\nUsed: 1 GiB\nFree: 14 GiB\n") -> None:
        self.files: dict[str, bytes] = {}
        self.about_text = about_text
        self.calls: list[list[str]] = []
        self.fail = False

    def _parse(self, argv: list[str]) -> tuple[str, list[str]]:
        i = 1
        while i < len(argv):
            if argv[i] in self._VALUE_FLAGS:
                i += 2
            elif argv[i].startswith("-"):
                i += 1
            else:
                return argv[i], argv[i + 1 :]
        raise AssertionError(f"no command in {argv}")

    def _dirs(self) -> set[str]:
        dirs: set[str] = set()
        for path in self.files:
            name, _, p = path.partition(":")
            segs = p.split("/")
            for i in range(1, len(segs)):
                dirs.add(f"{name}:" + "/".join(segs[:i]))
        return dirs

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        if self.fail:
            return subprocess.CompletedProcess(argv, 1, "", "boom")
        cmd, rest = self._parse(argv)
        positional = [a for a in rest if not a.startswith("-")]
        if cmd == "copyto":
            src, dst = positional[0], positional[-1]
            if ":" in src and not Path(src).exists():
                data = self.files.get(src)
                if data is None:
                    return subprocess.CompletedProcess(argv, 1, "", "not found")
                Path(dst).write_bytes(data)
            else:
                self.files[dst] = Path(src).read_bytes()
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "copy":
            # rclone copy <src> <dst> [flags…]；既能上传 stage 目录，也能按
            # --files-from 从远端下载。按两侧是否带冒号区分方向。
            src, dst = positional[0], positional[1].rstrip("/")
            files_from = None
            for i, tok in enumerate(rest):
                if tok == "--files-from" and i + 1 < len(rest):
                    files_from = Path(rest[i + 1])
            if ":" in src and ":" not in dst:
                wanted = files_from.read_text().split() if files_from else []
                for rel in wanted:
                    data = self.files.get(f"{src}/{rel}")
                    if data is None:
                        continue
                    dest = Path(dst) / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(data)
                return subprocess.CompletedProcess(argv, 0, "", "")
            src_dir = Path(src)
            ignore_existing = "--ignore-existing" in rest
            for path in sorted(src_dir.rglob("*")):
                if not path.is_file():
                    continue
                rel = path.relative_to(src_dir).as_posix()
                dest = f"{dst}/{rel}"
                if ignore_existing and dest in self.files:
                    continue
                self.files[dest] = path.read_bytes()
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "moveto":
            src, dst = positional[0], positional[-1]
            if src not in self.files:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            self.files[dst] = self.files.pop(src)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsjson":
            data = self.files.get(positional[0])
            if data is None:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"Size": len(data), "ModTime": "2026-11-26T00:00:00Z"}), ""
            )
        if cmd == "lsf":
            prefix = positional[0].rstrip("/")
            out: list[str] = []
            if "--files-only" in rest:
                recursive = "-R" in rest
                for key in self.files:
                    if not key.startswith(prefix + "/"):
                        continue
                    rel = key[len(prefix) + 1 :]
                    if recursive or "/" not in rel:
                        out.append(rel)
            else:
                for d in self._dirs():
                    if d.startswith(prefix + "/") and "/" not in d[len(prefix) + 1 :]:
                        out.append(d[len(prefix) + 1 :])
            return subprocess.CompletedProcess(argv, 0, "\n".join(sorted(out)), "")
        if cmd == "purge":
            target = positional[0].rstrip("/")
            prefix = target + "/"
            for key in [k for k in self.files if k == target or k.startswith(prefix)]:
                self.files.pop(key)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "deletefile":
            self.files.pop(positional[0], None)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "about":
            return subprocess.CompletedProcess(argv, 0, self.about_text, "")
        if cmd == "delete":
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected command {cmd}")

    # —— 测试便利方法 ——

    def blob_copies(self) -> list[str]:
        """返回当前远端存在的 blob 键（用于断言去重后不重复上传）。"""
        return sorted(k for k in self.files if "/blobs/" in k)


class SnapshotTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.data_remote = "fake:data"
        self.fake = FakeRclone()
        self.rc = vault_backup.Rclone("rclone", runner=self.fake)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_src(self) -> Path:
        src = self.base / "src"
        src.mkdir()
        (src / "a.jsonl").write_text('{"x":1}\n{"x":2}\n')
        sub = src / "sub"
        sub.mkdir()
        (sub / "b.bin").write_bytes(b"\x00\x01\x02")
        return src

    def test_snapshot_writes_blobs_manifest_and_latest(self):
        src = self._make_src()
        out = ds.snapshot_from_dir(self.rc, self.data_remote, src, stamp="20261126T000000Z-abc123")
        self.assertEqual(out["status"], "ok")
        sha_a = ds._hash_file(src / "a.jsonl")[0]
        sha_b = ds._hash_file(src / "sub" / "b.bin")[0]
        # 内容寻址：blob 存在，snapshot 目录只有 manifest
        self.assertIn(f"fake:data/blobs/{sha_a[:2]}/{sha_a}", self.fake.files)
        self.assertIn(f"fake:data/blobs/{sha_b[:2]}/{sha_b}", self.fake.files)
        self.assertNotIn("fake:data/snapshots/20261126T000000Z-abc123/a.jsonl", self.fake.files)
        snap_dir = "fake:data/snapshots/20261126T000000Z-abc123"
        manifest = json.loads(self.fake.files[f"{snap_dir}/manifest.json"])
        paths = {f["path"]: f for f in manifest["files"]}
        self.assertEqual(paths["a.jsonl"]["lines"], 2)
        self.assertIsNone(paths["sub/b.bin"]["lines"])
        self.assertEqual(paths["a.jsonl"]["sha256"], sha_a)
        self.assertEqual(paths["a.jsonl"]["blob"], sha_a)
        self.assertEqual(manifest["version"], ds.MANIFEST_VERSION)
        self.assertEqual(manifest["sync"]["uploaded_files"], 2)
        # latest.json 已发布且指向该快照
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        self.assertEqual(latest["snapshot"], out["snapshot"])
        self.assertEqual(latest["manifest_sha256"], ds.manifest_sha256(manifest))
        self.assertNotIn("fake:data/.latest.json.tmp-20261126T000000Z-abc123", self.fake.files)

    def test_manifest_sha_is_canonical(self):
        m = ds.build_manifest("s", [{"path": "a", "bytes": 1, "sha256": "x", "lines": 1}])
        self.assertEqual(ds.manifest_sha256(m), ds.manifest_sha256(dict(reversed(list(m.items())))))

    def test_read_latest_missing_returns_none(self):
        self.assertIsNone(ds.read_latest(self.rc, self.data_remote))

    def test_gc_keeps_recent_and_protects_latest(self):
        for i in range(10):
            stamp = f"20261126T0000{i:02d}Z-aaaaaa"
            self.fake.files[f"fake:data/snapshots/{stamp}/manifest.json"] = b"{}"
        ds.publish_latest(self.rc, self.data_remote, "20261126T000000Z-aaaaaa", "deadbeef")
        removed = ds.gc_snapshots(self.rc, self.data_remote, keep=7)
        remaining = ds.list_snapshots(self.rc, self.data_remote)
        self.assertEqual(len(remaining), 8)
        self.assertIn("20261126T000000Z-aaaaaa", remaining, "绝不能删 latest 指向的快照")
        self.assertEqual(len(removed), 2)
        self.assertNotIn("20261126T000000Z-aaaaaa", removed)

    def test_quota_parse(self):
        sizes = ds.quota(self.rc, "gdrive:")
        self.assertEqual(sizes["total"], 15 * 1024**3)
        self.assertFalse(ds.quota_needs_object_storage(sizes))
        self.assertTrue(ds.quota_needs_object_storage({"used": 6 * 1024**3}))

    def test_scan_dir_excludes_logs_and_git(self):
        src = self._make_src()
        (src / "app.log").write_text("noise\n")
        (src / "logs").mkdir()
        (src / "logs" / "run.jsonl").write_text("{}\n")
        (src / ".git").mkdir()
        (src / ".git" / "HEAD").write_text("ref\n")
        entries = ds.scan_dir(src)
        paths = {e["path"] for e in entries}
        self.assertEqual(paths, {"a.jsonl", "sub/b.bin"})

    def test_scan_dir_include_filter(self):
        src = self._make_src()
        entries = ds.scan_dir(src, includes=["*.jsonl"])
        self.assertEqual({e["path"] for e in entries}, {"a.jsonl"})


class SyncOnceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._saved = {
            k: os.environ.pop(k, None)
            for k in (
                "COLAB_LAB_CONFIG",
                "COLAB_LAB_STATE",
                "RCLONE_CONFIG",
                "COLAB_LAB_BACKUP_REMOTE",
            )
        }
        os.environ["COLAB_LAB_CONFIG"] = str(self.base / "cfg")
        os.environ["COLAB_LAB_STATE"] = str(self.base / "state")
        (self.base / "state").mkdir()
        self.vault_path = self.base / "vault.json"
        self.key_path = self.base / "master.key"
        self.config = self.base / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self.state_file = self.base / "drive-sync.json"
        self.cache_file = self.base / "index.json"
        self.v = cred.Vault.init(self.vault_path, self.key_path)
        self.v.put("colab/account/a", {"token": "t"})
        self.fake = FakeRclone()

    def tearDown(self) -> None:
        self._tmp.cleanup()
        for k, val in self._saved.items():
            if val is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = val

    def _sync(self, trigger="t5", **kw):
        kw.setdefault("vault_path", self.vault_path)
        kw.setdefault("backup_remote", "fake:vault")
        kw.setdefault("data_remote", "fake:data")
        kw.setdefault("config_path", str(self.config))
        kw.setdefault("rclone_bin", "rclone")
        kw.setdefault("runner", self.fake)
        kw.setdefault("state_path", self.state_file)
        kw.setdefault("cache_path", self.cache_file)
        return ds.sync_once(trigger=trigger, **kw)

    def test_sync_ok_records_state(self):
        out = self._sync(trigger="t5")
        self.assertEqual(out["result"]["status"], "ok")
        state = json.loads(self.state_file.read_text())
        self.assertEqual(state["result"], "ok")
        self.assertEqual(state["last_trigger"], "t5")
        self.assertEqual(state["consecutive_failures"], 0)
        self.assertEqual(state["vault_backup"]["status"], "uploaded")

    def test_sync_failure_sets_backoff_and_t1_skips(self):
        self.fake.fail = True
        out = self._sync(trigger="t5")
        self.assertEqual(out["result"]["status"], "fail")
        state = json.loads(self.state_file.read_text())
        self.assertEqual(state["consecutive_failures"], 1)
        self.assertGreater(state["next_retry_at"], 0)
        self.assertTrue(state["last_error"])
        out2 = self._sync(trigger="t1")
        self.assertEqual(out2["result"]["status"], "backoff")
        self.fake.fail = False
        out3 = self._sync(trigger="t5")
        self.assertEqual(out3["result"]["status"], "ok")
        self.assertEqual(json.loads(self.state_file.read_text())["consecutive_failures"], 0)

    def test_sync_with_data_dir_publishes_snapshot(self):
        src = self.base / "data"
        src.mkdir()
        (src / "rows.jsonl").write_text("a\nb\n")
        out = self._sync(trigger="t2", data_dir=src)
        self.assertEqual(out["result"]["status"], "ok")
        state = json.loads(self.state_file.read_text())
        self.assertIsNotNone(state["latest_snapshot"])
        self.assertEqual(state["data_sync"]["dir"], str(src.resolve()))
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        self.assertEqual(latest["snapshot"], state["latest_snapshot"])

    def test_unknown_trigger_rejected(self):
        with self.assertRaises(ds.SyncError):
            ds.sync_once(trigger="t3")


if __name__ == "__main__":
    unittest.main(verbosity=2)
