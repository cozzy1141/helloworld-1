#!/usr/bin/env python3
"""vault_backup.py 的行为测试：只备份密文、先传后验、恢复不误覆盖。

rclone 用 FakeRclone 注入，不依赖真的 rclone / 网络。
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import cred  # noqa: E402
import vault_backup  # noqa: E402


class FakeRclone:
    """最小 rclone：copyto / lsjson --stat / delete。"""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []
        self.files: dict[str, bytes] = {}
        self.uploads: list[str] = []
        self.corrupt_uploads = False
        self.fail_copy = False

    def _parse(self, argv: list[str]) -> tuple[str, list[str]]:
        i = 1
        value_flags = {
            "--config",
            "--log-level",
            "--retries",
            "--low-level-retries",
            "--timeout",
            "--contimeout",
            "--backup-dir",
        }
        while i < len(argv):
            if argv[i] in value_flags:
                i += 2
            elif argv[i].startswith("-"):
                i += 1
            else:
                return argv[i], argv[i + 1 :]
        raise AssertionError(f"no command in {argv}")

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        cmd, rest = self._parse(argv)
        if cmd == "copyto":
            if self.fail_copy:
                return subprocess.CompletedProcess(argv, 1, "", "boom")
            backup_dir = None
            positional = []
            i = 0
            while i < len(rest):
                if rest[i] in ("--backup-dir", "--max-size"):
                    if rest[i] == "--backup-dir":
                        backup_dir = rest[i + 1]
                    i += 2
                else:
                    positional.append(rest[i])
                    i += 1
            src, dst = positional
            if src.startswith("fake:"):
                data = self.files.get(src)
                if data is None:
                    return subprocess.CompletedProcess(argv, 1, "", "not found")
                Path(dst).write_bytes(data)
            else:
                data = Path(src).read_bytes()
                if self.corrupt_uploads:
                    data = b"corrupted-by-fake"
                if backup_dir and dst in self.files:
                    tail = dst.split(":", 1)[1].rsplit("/", 1)[-1]
                    self.files[f"{backup_dir}/{tail}"] = self.files[dst]
                self.files[dst] = data
                self.uploads.append(dst)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsjson":
            remote = rest[-1]
            data = self.files.get(remote)
            if data is None:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"Size": len(data), "ModTime": "2026-11-22T00:00:00Z"}), ""
            )
        if cmd == "delete":
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected command {cmd}")


class BackupTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.vault_path = self.dir / "vault.json"
        self.key_path = self.dir / "master.key"
        self.state_path = self.dir / "state.json"
        self.config = self.dir / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self._saved_pass = os.environ.pop(cred.PASS_ENV, None)
        self._saved_env = {
            k: os.environ.pop(k, None)
            for k in (
                "COLAB_LAB_CONFIG",
                "COLAB_LAB_STATE",
                "RCLONE_CONFIG",
                "COLAB_LAB_BACKUP_REMOTE",
            )
        }
        cred.LEGACY_TOKEN = self.dir / "legacy-token.json"
        self.v = cred.Vault.init(self.vault_path, self.key_path)
        self.v.put(
            "colab/account/a", {"refresh_token": "r1", "token": "t1"}, {"account": "a@example.com"}
        )
        self.fake = FakeRclone()

    def tearDown(self) -> None:
        self._tmp.cleanup()
        if self._saved_pass is not None:
            os.environ[cred.PASS_ENV] = self._saved_pass
        for k, v in self._saved_env.items():
            if v is not None:
                os.environ[k] = v

    # —— helpers ——

    def _backup(self, **kw):
        kw.setdefault("remote", "fake:vault")
        kw.setdefault("config", str(self.config))
        kw.setdefault("state_file", self.state_path)
        kw.setdefault("runner", self.fake)
        return vault_backup.backup(self.vault_path, **kw)

    def _restore(self, **kw):
        kw.setdefault("remote", "fake:vault")
        kw.setdefault("config", str(self.config))
        kw.setdefault("runner", self.fake)
        kw.setdefault("vault_path", self.vault_path)
        kw.setdefault("key_path", self.key_path)
        return vault_backup.restore(**kw)

    # —— 远端路径 ——

    def test_remote_paths_dir_and_file(self):
        self.assertEqual(
            vault_backup.remote_paths("gdrive:colab/vault"),
            ("gdrive:colab/vault/vault.json", "gdrive:colab/vault", "gdrive:colab/vault/history"),
        )
        self.assertEqual(
            vault_backup.remote_paths("gdrive:colab/vault/vault.json"),
            ("gdrive:colab/vault/vault.json", "gdrive:colab/vault", "gdrive:colab/vault/history"),
        )
        self.assertEqual(
            vault_backup.remote_paths("gdrive:"),
            ("gdrive:vault.json", "gdrive:", "gdrive:history"),
        )

    def test_remote_paths_reject_bad_values(self):
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.remote_paths("no-colon")
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.remote_paths("gdrive:../etc")
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.remote_paths("gdrive:a//b")
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.remote_paths("-evil:foo")

    # —— 备份 ——

    def test_backup_uploads_ciphertext_only(self):
        res = self._backup()
        self.assertEqual(res["status"], "uploaded")
        self.assertEqual(self.fake.files["fake:vault/vault.json"], self.vault_path.read_bytes())
        joined = " ".join(" ".join(c) for c in self.fake.calls)
        self.assertNotIn("master.key", joined)
        self.assertNotIn("--backup-dir", joined)
        state = json.loads(self.state_path.read_text())
        self.assertEqual(state["sha256"], vault_backup._sha256(self.vault_path.read_bytes()))
        self.assertEqual(stat.S_IMODE(self.state_path.stat().st_mode), 0o600)

    def test_backup_archives_previous_version(self):
        self._backup()
        old = self.fake.files["fake:vault/vault.json"]
        self.v.put("colab/account/b", {"refresh_token": "r2"})
        res = self._backup()
        self.assertIsNotNone(res["history_file"])
        self.assertTrue(res["history_file"].startswith("fake:vault/history/"))
        self.assertEqual(self.fake.files[res["history_file"]], old)
        self.assertEqual(self.fake.files["fake:vault/vault.json"], self.vault_path.read_bytes())

    def test_backup_refuses_plaintext_token_json(self):
        bad = self.dir / "token.json"
        bad.write_text(json.dumps({"refresh_token": "r", "token": "t"}))
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.backup(
                bad,
                remote="fake:vault",
                config=str(self.config),
                state_file=self.state_path,
                runner=self.fake,
            )
        self.assertEqual(self.fake.files, {})

    def test_backup_refuses_key_file(self):
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.backup(
                self.key_path,
                remote="fake:vault",
                config=str(self.config),
                state_file=self.state_path,
                runner=self.fake,
            )
        self.assertEqual(self.fake.files, {})

    def test_backup_refuses_rotate_backup(self):
        bak = self.dir / "vault.json.rotate.bak"
        bak.write_bytes(self.vault_path.read_bytes())
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.backup(
                bak,
                remote="fake:vault",
                config=str(self.config),
                state_file=self.state_path,
                runner=self.fake,
            )
        self.assertEqual(self.fake.files, {})

    def test_backup_skips_unchanged_and_force_reuploads(self):
        self._backup()
        self.assertEqual(len(self.fake.uploads), 1)
        res = self._backup()
        self.assertEqual(res["status"], "unchanged")
        self.assertEqual(len(self.fake.uploads), 1, "未变化时不应再上传")
        self._backup(force=True)
        # force 时先把旧版本归档，再覆盖主文件
        self.assertEqual(len(self.fake.uploads), 3)

    def test_backup_uploads_when_local_changes(self):
        self._backup()
        self.v.put("colab/account/b", {"refresh_token": "r2"})
        res = self._backup()
        self.assertEqual(res["status"], "uploaded")
        self.assertEqual(len(self.fake.uploads), 3)

    def test_backup_uploads_when_remote_disappears(self):
        self._backup()
        self.fake.files.clear()
        res = self._backup()
        self.assertEqual(res["status"], "uploaded")
        self.assertIn("fake:vault/vault.json", self.fake.files)

    def test_backup_detects_corrupted_upload(self):
        self.fake.corrupt_uploads = True
        with self.assertRaises(vault_backup.BackupError) as ctx:
            self._backup()
        self.assertIn("校验失败", str(ctx.exception))
        self.assertFalse(self.state_path.exists(), "校验失败时不能写状态")

    def test_backup_no_verify_skips_download(self):
        res = self._backup(verify=False)
        self.assertEqual(res["status"], "uploaded")
        self.assertFalse(res["verified"])
        downloads = [c for c in self.fake.calls if "copyto" in c and c[-2].startswith("fake:")]
        self.assertEqual(downloads, [], "verify=False 时不应下载回验")

    def test_backup_refuses_loose_config_permissions(self):
        os.chmod(self.config, 0o644)
        with self.assertRaises(vault_backup.BackupError) as ctx:
            self._backup()
        self.assertIn("权限过宽", str(ctx.exception))

    def test_backup_dry_run_does_not_call_rclone(self):
        before = len(self.fake.calls)
        res = self._backup(dry_run=True)
        self.assertEqual(res["status"], "dry-run")
        self.assertEqual(len(self.fake.calls), before)
        self.assertIn("copyto", res["argv"])
        self.assertIn("copyto", res["history_argv"])

    def test_backup_ignores_corrupt_state_file(self):
        self.state_path.write_text("not json")
        res = self._backup()
        self.assertEqual(res["status"], "uploaded")
        self.assertEqual(json.loads(self.state_path.read_text())["version"], 1)

    def test_backup_explicit_remote_file(self):
        res = self._backup(remote="fake:colab/vault.json")
        self.assertEqual(res["remote_file"], "fake:colab/vault.json")
        self.assertIn("fake:colab/vault.json", self.fake.files)
        self.v.put("colab/account/b", {"refresh_token": "r2"})
        res = self._backup(remote="fake:colab/vault.json")
        self.assertTrue(res["history_file"].startswith("fake:colab/history/"))

    # —— 恢复 ——

    def test_restore_to_new_path(self):
        self._backup()
        self.vault_path.unlink()
        target = self.dir / "restored.json"
        res = self._restore(to=target)
        self.assertEqual(res["status"], "restored")
        self.assertEqual(res["entries"], 1)
        self.assertEqual(res["validated"], 1)
        self.assertTrue(target.exists())
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
        v = cred.Vault(target, self.key_path)
        self.assertEqual(v.get("colab/account/a")["refresh_token"], "r1")

    def test_restore_does_not_chmod_shared_target_dir(self):
        """恢复到 /tmp 这类共享目录时，不能把父目录改成 0700。"""
        shared = self.dir / "shared"
        shared.mkdir(mode=0o755)
        os.chmod(shared, 0o755)
        self._backup()
        target = shared / "vault.restored.json"
        self._restore(to=target)
        self.assertEqual(stat.S_IMODE(shared.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    def test_restore_default_target_does_not_touch_live(self):
        self._backup()
        before = self.vault_path.read_bytes()
        res = self._restore()
        self.assertEqual(res["target"], str(self.vault_path.with_name("vault.json.restored")))
        self.assertTrue(Path(res["target"]).exists())
        self.assertEqual(self.vault_path.read_bytes(), before, "默认恢复不能覆盖线上仓库")

    def test_restore_refuses_existing_target_without_force(self):
        self._backup()
        target = self.dir / "restored.json"
        target.write_text("do not overwrite")
        with self.assertRaises(vault_backup.BackupError):
            self._restore(to=target)
        self.assertEqual(target.read_text(), "do not overwrite")

    def test_restore_refuses_tampered_ciphertext(self):
        self._backup()
        doc = json.loads(self.fake.files["fake:vault/vault.json"])
        raw = bytearray(cred._b64d(doc["entries"]["colab/account/a"]["ct"]))
        raw[0] ^= 0x01
        doc["entries"]["colab/account/a"]["ct"] = cred._b64e(bytes(raw))
        self.fake.files["fake:vault/vault.json"] = json.dumps(doc).encode()
        target = self.dir / "restored.json"
        with self.assertRaises((vault_backup.BackupError, cred.VaultError)):
            self._restore(to=target)
        self.assertFalse(target.exists(), "解密失败时不能写目标")

    def test_restore_refuses_wrong_key(self):
        self._backup()
        other = self.dir / "other.key"
        other.write_bytes(os.urandom(32))
        os.chmod(other, 0o600)
        target = self.dir / "restored.json"
        with self.assertRaises(cred.VaultError):
            self._restore(to=target, key_path=other)
        self.assertFalse(target.exists())

    def test_restore_refuses_oversized_remote(self):
        self._backup()
        target = self.dir / "restored.json"
        with mock.patch.object(vault_backup, "MAX_VAULT_BYTES", 10):
            with self.assertRaises(vault_backup.BackupError):
                self._restore(to=target)
        self.assertFalse(target.exists())

    def test_restore_in_place_keeps_pre_restore_copy(self):
        self._backup()
        self.v.put("extra", {"v": 1})
        modified = self.vault_path.read_bytes()
        res = self._restore(in_place=True, force=True)
        self.assertEqual(res["status"], "restored")
        self.assertTrue(res["in_place"])
        v = cred.Vault(self.vault_path, self.key_path)
        self.assertIn("colab/account/a", v.names())
        self.assertNotIn("extra", v.names(), "恢复后应回到备份时的内容")
        pre = self.vault_path.with_name("vault.json.pre-restore")
        self.assertTrue(pre.exists())
        self.assertEqual(pre.read_bytes(), modified)
        self.assertEqual(stat.S_IMODE(pre.stat().st_mode), 0o600)

    def test_restore_dry_run_does_not_call_rclone(self):
        before = len(self.fake.calls)
        res = self._restore(to=self.dir / "x.json", dry_run=True)
        self.assertEqual(res["status"], "dry-run")
        self.assertEqual(len(self.fake.calls), before)

    # —— 状态 / CLI ——

    def test_status_in_sync(self):
        self._backup()
        res = vault_backup.status(
            remote="fake:vault",
            vault_path=self.vault_path,
            config=str(self.config),
            state_file=self.state_path,
            runner=self.fake,
        )
        self.assertTrue(res["in_sync"])
        self.assertEqual(res["local"]["size"], self.vault_path.stat().st_size)
        self.assertEqual(res["remote_stat"]["size"], self.vault_path.stat().st_size)

    def test_status_reports_missing_remote(self):
        self._backup()
        self.fake.files.clear()
        res = vault_backup.status(
            remote="fake:vault",
            vault_path=self.vault_path,
            config=str(self.config),
            state_file=self.state_path,
            runner=self.fake,
        )
        self.assertFalse(res["in_sync"])
        self.assertIn("error", res["remote_stat"])

    def test_cli_backup_dry_run_without_rclone(self):
        rc = vault_backup.main(
            [
                "--vault",
                str(self.vault_path),
                "--remote",
                "fake:vault",
                "--config",
                str(self.config),
                "--state-file",
                str(self.state_path),
                "backup",
                "--dry-run",
            ]
        )
        self.assertEqual(rc, 0)

    def test_cli_restore_dry_run_without_rclone(self):
        rc = vault_backup.main(
            [
                "--vault",
                str(self.vault_path),
                "--key-file",
                str(self.key_path),
                "--remote",
                "fake:vault",
                "--config",
                str(self.config),
                "restore",
                "--to",
                str(self.dir / "x.json"),
                "--dry-run",
            ]
        )
        self.assertEqual(rc, 0)

    def test_cli_reports_error_as_nonzero(self):
        bad = self.dir / "bad.json"
        bad.write_text("{}")
        rc = vault_backup.main(
            [
                "--vault",
                str(bad),
                "--remote",
                "fake:vault",
                "--config",
                str(self.config),
                "--state-file",
                str(self.state_path),
                "backup",
            ]
        )
        self.assertEqual(rc, 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
