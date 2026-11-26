#!/usr/bin/env python3
"""Drive Phase 2 测试：内容寻址去重 / 未变快照跳过 / 恢复校验 / 配额告警 / blob GC。

复用 test_drive_scheduler 里的 FakeRclone（支持 ls -R / deletefile / purge），
不依赖真 rclone / 网络。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import cred  # noqa: E402
import drive_scheduler as ds  # noqa: E402
import vault_backup  # noqa: E402
from test_drive_scheduler import FakeRclone  # noqa: E402

GIB = 1024**3


class _Base(unittest.TestCase):
    about_text = "Total: 15 GiB\nUsed: 1 GiB\nFree: 14 GiB\n"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.data_remote = "fake:data"
        self.fake = FakeRclone(about_text=self.about_text)
        self.rc = vault_backup.Rclone("rclone", runner=self.fake)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _src(self, name: str = "src") -> Path:
        src = self.base / name
        src.mkdir()
        (src / "a.jsonl").write_text('{"x":1}\n{"x":2}\n')
        sub = src / "sub"
        sub.mkdir()
        (sub / "b.bin").write_bytes(b"\x00\x01\x02")
        return src

    def _snap(self, src: Path, **kw):
        return ds.snapshot_from_dir(self.rc, self.data_remote, src, **kw)


class DedupTest(_Base):
    def test_second_snapshot_reuses_unchanged_blobs(self):
        src = self._src()
        first = self._snap(src)
        self.assertEqual(first["uploaded_files"], 2)
        self.assertEqual(first["reused_files"], 0)
        before = len(self.fake.blob_copies())
        # 只改一个文件，另一个 sha 不变 → 只上传 1 个 blob
        (src / "a.jsonl").write_text('{"x":1}\n{"x":2}\n{"x":3}\n')
        second = self._snap(src, stamp="20261126T001000Z-dedup1")
        self.assertEqual(second["status"], "ok")
        self.assertEqual(second["uploaded_files"], 1)
        self.assertEqual(second["reused_files"], 1)
        self.assertEqual(len(self.fake.blob_copies()) - before, 1)
        # 两个快照引用同一 blob，但 blob 只存一份
        sha_b = ds._hash_file(src / "sub" / "b.bin")[0]
        self.assertEqual(list(self.fake.files).count(f"fake:data/blobs/{sha_b[:2]}/{sha_b}"), 1)

    def test_unchanged_tree_does_not_publish_new_snapshot(self):
        src = self._src()
        first = self._snap(src)
        calls_before = len(self.fake.calls)
        again = self._snap(src)
        self.assertEqual(again["status"], "unchanged")
        self.assertEqual(again["snapshot"], first["snapshot"])
        self.assertEqual(again["uploaded_bytes"], 0)
        # 没有发布新快照：latest 的 snapshot 不变，snapshots 目录只有 1 个
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        self.assertEqual(latest["snapshot"], first["snapshot"])
        self.assertEqual(len(ds.list_snapshots(self.rc, self.data_remote)), 1)
        self.assertGreater(len(self.fake.calls), calls_before)  # 至少做了去重探测


class RestoreTest(_Base):
    def test_restore_roundtrip_verifies_and_writes_files(self):
        src = self._src()
        out = self._snap(src)
        target = self.base / "restored"
        restored = ds.restore_snapshot(self.rc, self.data_remote, out["snapshot"], target)
        self.assertTrue(restored["ok"], restored["errors"])
        self.assertEqual(restored["verified"], 2)
        self.assertEqual((target / "a.jsonl").read_text(), '{"x":1}\n{"x":2}\n')
        self.assertEqual((target / "sub" / "b.bin").read_bytes(), b"\x00\x01\x02")

    def test_verify_latest_without_target(self):
        out = self._snap(self._src())
        result = ds.verify_snapshot(self.rc, self.data_remote)
        self.assertTrue(result["ok"], result["errors"])
        self.assertEqual(result["snapshot"], out["snapshot"])
        self.assertEqual(result["verified"], 2)
        self.assertIsNone(result["target"])

    def test_missing_blob_is_reported(self):
        out = self._snap(self._src())
        sha_b = ds._hash_file(self.base / "src" / "sub" / "b.bin")[0]
        del self.fake.files[f"fake:data/blobs/{sha_b[:2]}/{sha_b}"]
        result = ds.verify_snapshot(self.rc, self.data_remote, out["snapshot"])
        self.assertFalse(result["ok"])
        self.assertTrue(any(e["path"] == "sub/b.bin" for e in result["errors"]))

    def test_corrupt_blob_hash_mismatch_is_reported(self):
        out = self._snap(self._src())
        sha_a = ds._hash_file(self.base / "src" / "a.jsonl")[0]
        self.fake.files[f"fake:data/blobs/{sha_a[:2]}/{sha_a}"] = b"tampered"
        target = self.base / "restored"
        result = ds.restore_snapshot(self.rc, self.data_remote, out["snapshot"], target)
        self.assertFalse(result["ok"])
        self.assertTrue(any(e["path"] == "a.jsonl" for e in result["errors"]))
        self.assertFalse((target / "a.jsonl").exists(), "损坏文件不应落到目标目录")

    def test_manifest_sha_mismatch_raises(self):
        self._snap(self._src())
        latest = json.loads(self.fake.files["fake:data/latest.json"])
        latest["manifest_sha256"] = "0" * 64
        self.fake.files["fake:data/latest.json"] = json.dumps(latest).encode()
        with self.assertRaises(ds.SyncError):
            ds.restore_snapshot(self.rc, self.data_remote)

    def test_restore_without_latest_raises(self):
        with self.assertRaises(ds.SyncError):
            ds.restore_snapshot(self.rc, self.data_remote)


class QuotaAlertTest(_Base):
    about_text = f"Total: 15 GiB\nUsed: {int(4.9 * GIB)} B\nFree: 10 GiB\n"

    def test_projection_over_threshold_rejects_write(self):
        # 造一个 ~200 MiB 的文件，投影 4.9G+0.2G > 5 GiB
        src = self.base / "big"
        src.mkdir()
        (src / "big.bin").write_bytes(b"\x00" * (200 * 1024**2))
        with self.assertRaises(ds.QuotaAlert) as ctx:
            self._snap(src)
        self.assertTrue(ctx.exception.quota["alert"])
        self.assertGreater(ctx.exception.quota["projected"], ds.QUOTA_EVAL_BYTES)
        # 拒绝写入：没有 blob、没有 latest
        self.assertFalse(any("/blobs/" in k for k in self.fake.files))
        self.assertNotIn("fake:data/latest.json", self.fake.files)

    def test_allow_over_quota_writes_and_records_alert(self):
        src = self.base / "big"
        src.mkdir()
        (src / "big.bin").write_bytes(b"\x00" * (200 * 1024**2))
        out = self._snap(src, allow_over_quota=True)
        self.assertEqual(out["status"], "ok")
        self.assertTrue(out["quota"]["alert"])

    def test_dry_run_reports_traffic_without_writing(self):
        src = self._src()
        out = self._snap(src, dry_run=True)
        self.assertEqual(out["status"], "dry-run")
        self.assertEqual(out["files"], 2)
        self.assertGreater(out["uploaded_bytes"], 0)
        self.assertFalse(any("/blobs/" in k for k in self.fake.files))
        self.assertNotIn("fake:data/latest.json", self.fake.files)

    def test_sync_once_quota_alert_sets_state(self):
        src = self.base / "big"
        src.mkdir()
        (src / "big.bin").write_bytes(b"\x00" * (200 * 1024**2))
        v = cred.Vault.init(self.base / "vault.json", self.base / "master.key")
        v.put("colab/account/a", {"token": "t"})
        config = self.base / "rclone.conf"
        config.write_text("[fake]\ntype = drive\n")
        os.chmod(config, 0o600)
        out = ds.sync_once(
            trigger="t5",
            vault_path=self.base / "vault.json",
            backup_remote="fake:vault",
            data_remote=self.data_remote,
            config_path=str(config),
            rclone_bin="rclone",
            runner=self.fake,
            state_path=self.base / "state.json",
            cache_path=self.base / "index.json",
            data_dir=src,
        )
        self.assertEqual(out["result"]["status"], "quota_alert")
        state = json.loads((self.base / "state.json").read_text())
        self.assertEqual(state["result"], "quota_alert")
        self.assertTrue(state["alert"])
        self.assertTrue(state["quota"]["alert"])
        self.assertEqual(state["consecutive_failures"], 0, "配额告警不算失败、不触发退避")


class BlobGcTest(_Base):
    def test_prune_removes_only_unreferenced_blobs(self):
        src = self._src()
        self._snap(src, stamp="20261126T000000Z-gc0001")
        old_sha = ds._hash_file(src / "a.jsonl")[0]
        # 第二个快照改了 a，旧 a blob 只剩第一个快照引用
        (src / "a.jsonl").write_text("changed\n")
        self._snap(src, stamp="20261126T000100Z-gc0002")
        # 删掉旧快照，让旧 a blob 变成孤儿
        self.fake.files.pop("fake:data/snapshots/20261126T000000Z-gc0001/manifest.json")
        removed = ds.prune_blobs(self.rc, self.data_remote)
        self.assertIn(old_sha, removed)
        self.assertNotIn(f"fake:data/blobs/{old_sha[:2]}/{old_sha}", self.fake.files)

    def test_prune_keeps_blobs_referenced_by_live_snapshots(self):
        src = self._src()
        self._snap(src)
        before = {k for k in self.fake.files if "/blobs/" in k}
        removed = ds.prune_blobs(self.rc, self.data_remote)
        self.assertEqual(removed, [])
        self.assertEqual(before, {k for k in self.fake.files if "/blobs/" in k})


class ScanScopeTest(_Base):
    def test_iter_data_files_skips_symlinks_and_junk(self):
        src = self._src()
        (src / "app.log").write_text("x\n")
        (src / "run.tmp").write_text("x\n")
        (src / "__pycache__").mkdir()
        (src / "__pycache__" / "m.pyc").write_bytes(b"\x00")
        try:
            (src / "link.bin").symlink_to(src / "sub" / "b.bin")
        except (OSError, NotImplementedError):
            pass
        rels = {rel for _p, rel in ds.iter_data_files(src)}
        self.assertEqual(rels, {"a.jsonl", "sub/b.bin"})

    def test_manifest_records_source_scope(self):
        src = self._src()
        out = self._snap(src, excludes=["sub/**"])
        manifest = json.loads(
            self.fake.files[f"fake:data/snapshots/{out['snapshot']}/manifest.json"]
        )
        self.assertEqual(manifest["source"]["dir"], str(src.resolve()))
        self.assertEqual(manifest["source"]["excludes"], ["sub/**"])
        self.assertEqual({f["path"] for f in manifest["files"]}, {"a.jsonl"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
