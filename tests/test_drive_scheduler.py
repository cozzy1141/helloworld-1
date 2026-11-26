#!/usr/bin/env python3
"""Drive 存储调度层测试：快照 + manifest + latest 原子发布 + GC + 状态退避。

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
    """最小 rclone：copyto / lsjson --stat / lsf --dirs-only / moveto / purge / about。"""

    _VALUE_FLAGS = {
        "--config",
        "--log-level",
        "--retries",
        "--low-level-retries",
        "--timeout",
        "--contimeout",
    }

    def __init__(self, about_text: str = "Total: 15 GiB\nUsed: 1 GiB\nFree: 14 GiB\n") -> None:
        self.files: dict[str, bytes] = {}
        self.dirs: set[str] = set()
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

    def _remember_dirs(self, path: str) -> None:
        idx = path.rfind("/")
        while idx > 0 and ":" in path[:idx]:
            self.dirs.add(path[:idx])
            idx = path[:idx].rfind("/")

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        if self.fail:
            return subprocess.CompletedProcess(argv, 1, "", "boom")
        cmd, rest = self._parse(argv)
        if cmd == "copyto":
            positional = [a for a in rest if not a.startswith("-")]
            src, dst = positional[0], positional[-1]
            if ":" in src and not Path(src).exists():
                data = self.files.get(src)
                if data is None:
                    return subprocess.CompletedProcess(argv, 1, "", "not found")
                Path(dst).write_bytes(data)
            else:
                data = Path(src).read_bytes()
                self.files[dst] = data
                self._remember_dirs(dst)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "moveto":
            positional = [a for a in rest if not a.startswith("-")]
            src, dst = positional[0], positional[-1]
            if src not in self.files:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            self.files[dst] = self.files.pop(src)
            self._remember_dirs(dst)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsjson":
            remote = [a for a in rest if not a.startswith("-")][0]
            data = self.files.get(remote)
            if data is None:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"Size": len(data), "ModTime": "2026-11-26T00:00:00Z"}), ""
            )
        if cmd == "lsf":
            prefix = [a for a in rest if not a.startswith("-")][0]
            children = set()
            for d in self.dirs:
                if d.startswith(prefix.rstrip("/") + "/"):
                    tail = d[len(prefix.rstrip("/")) + 1 :]
                    if tail and "/" not in tail:
                        children.add(tail)
            return subprocess.CompletedProcess(argv, 0, "\n".join(sorted(children)), "")
        if cmd == "purge":
            target = [a for a in rest if not a.startswith("-")][0]
            prefix = target.rstrip("/") + "/"
            for key in [k for k in self.files if k.startswith(prefix)]:
                self.files.pop(key)
            self.dirs = {d for d in self.dirs if d != target and not d.startswith(prefix)}
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "about":
            return subprocess.CompletedProcess(argv, 0, self.about_text, "")
        if cmd == "delete":
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected command {cmd}")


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

    def test_snapshot_writes_files_manifest_and_latest(self):
        src = self._make_src()
        out = ds.snapshot_from_dir(self.rc, self.data_remote, src, stamp="20261126T000000Z-abc123")
        snap_dir = "fake:data/snapshots/20261126T000000Z-abc123"
        self.assertIn(f"{snap_dir}/a.jsonl", self.fake.files)
        self.assertIn(f"{snap_dir}/sub/b.bin", self.fake.files)
        manifest = json.loads(self.fake.files[f"{snap_dir}/manifest.json"])
        paths = {f["path"]: f for f in manifest["files"]}
        self.assertEqual(paths["a.jsonl"]["lines"], 2)
        self.assertIsNone(paths["sub/b.bin"]["lines"])
        self.assertEqual(len(paths["a.jsonl"]["sha256"]), 64)
        # latest.json 已发布且指向该快照
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        self.assertEqual(latest["snapshot"], out["snapshot"])
        self.assertEqual(latest["manifest_sha256"], ds.manifest_sha256(manifest))
        # 临时发布对象不应残留
        self.assertNotIn("fake:data/.latest.json.tmp-20261126T000000Z-abc123", self.fake.files)

    def test_manifest_sha_is_canonical(self):
        m = ds.build_manifest("s", [{"path": "a", "bytes": 1, "sha256": "x", "lines": 1}])
        self.assertEqual(ds.manifest_sha256(m), ds.manifest_sha256(dict(reversed(list(m.items())))))

    def test_read_latest_missing_returns_none(self):
        self.assertIsNone(ds.read_latest(self.rc, self.data_remote))

    def test_gc_keeps_recent_and_protects_latest(self):
        # 造 10 个快照目录
        for i in range(10):
            stamp = f"20261126T0000{i:02d}Z-aaaaaa"
            self.fake.files[f"fake:data/snapshots/{stamp}/manifest.json"] = b"{}"
            self.fake._remember_dirs(f"fake:data/snapshots/{stamp}/manifest.json")
        # latest 指向最老那个（异常情形）：GC 也不能删它
        ds.publish_latest(self.rc, self.data_remote, "20261126T000000Z-aaaaaa", "deadbeef")
        removed = ds.gc_snapshots(self.rc, self.data_remote, keep=7)
        remaining = ds.list_snapshots(self.rc, self.data_remote)
        # 保留最近 7 个 + 被 latest 保护的最老那个 = 8；只删了 2 个
        self.assertEqual(len(remaining), 8)
        self.assertIn("20261126T000000Z-aaaaaa", remaining, "绝不能删 latest 指向的快照")
        self.assertEqual(len(removed), 2)
        self.assertNotIn("20261126T000000Z-aaaaaa", removed)

    def test_quota_parse(self):
        sizes = ds.quota(self.rc, "gdrive:")
        self.assertEqual(sizes["total"], 15 * 1024**3)
        self.assertFalse(ds.quota_needs_object_storage(sizes))
        self.assertTrue(ds.quota_needs_object_storage({"used": 6 * 1024**3}))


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
        # T1 在退避窗口内直接跳过
        out2 = self._sync(trigger="t1")
        self.assertEqual(out2["result"]["status"], "backoff")
        # T5 手动不受退避阻挡（能真正重试）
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
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        self.assertEqual(latest["snapshot"], state["latest_snapshot"])

    def test_unknown_trigger_rejected(self):
        with self.assertRaises(ds.SyncError):
            ds.sync_once(trigger="t3")


if __name__ == "__main__":
    unittest.main(verbosity=2)
