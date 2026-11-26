#!/usr/bin/env python3
"""Drive 凭证统一测试：vault → rclone.conf 物化、旧配置迁移、配额解析。

不碰真实 rclone / 网络；所有路径都在临时目录里。
"""

from __future__ import annotations

import configparser
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import cred  # noqa: E402
import vault_backup  # noqa: E402


def _write_rclone_conf(
    path: Path, token: dict, crypt_pw: str = "pw-one", crypt_pw2: str = "pw-two"
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conf = (
        "[gdrive]\n"
        "type = drive\n"
        "scope = drive.file\n"
        f"token = {json.dumps(token)}\n"
        "client_id = cid-123\n"
        "client_secret = secret-456\n"
        "\n"
        "[colab-lab-backup]\n"
        "type = crypt\n"
        "remote = gdrive:colab-lab-backup\n"
        f"password = {crypt_pw}\n"
        f"password2 = {crypt_pw2}\n"
    )
    path.write_text(conf)
    os.chmod(path, 0o600)


class DriveCredsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.base = base
        self.vault_path = base / "vault.json"
        self.key_path = base / "master.key"
        self.config_path = base / "rclone" / "rclone.conf"
        self.crypt_dir = base / "cfg"
        self.crypt_dir.mkdir()
        self._saved = {
            k: os.environ.pop(k, None)
            for k in ("RCLONE_CONFIG", "XDG_CONFIG_HOME", "COLAB_LAB_CONFIG", "COLAB_LAB_STATE")
        }
        os.environ["RCLONE_CONFIG"] = str(self.config_path)
        os.environ["COLAB_LAB_CONFIG"] = str(base)
        os.environ["COLAB_LAB_STATE"] = str(base / "state")
        self.v = cred.Vault.init(self.vault_path, self.key_path)

    def tearDown(self) -> None:
        self._tmp.cleanup()
        for k, val in self._saved.items():
            if val is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = val

    def _seed_vault(self) -> None:
        self.v.put(
            vault_backup.DRIVE_OAUTH_ENTRY,
            {
                "client_id": "cid",
                "client_secret": "sec",
                "access_token": "acc",
                "refresh_token": "ref",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": "user@example.com",
            },
            {"source": "test", "account": "user@example.com"},
        )
        self.v.put(vault_backup.DRIVE_CRYPT_ENTRY, {"password": "p1", "password2": "p2"})

    def test_materialize_writes_0600_and_roundtrips(self):
        self._seed_vault()
        result = vault_backup.materialize_rclone(self.vault_path, self.config_path, vault=self.v)
        self.assertEqual(result["sections"], ["gdrive", "colab-lab-backup"])
        self.assertEqual(stat.S_IMODE(self.config_path.stat().st_mode), 0o600)
        cp = configparser.RawConfigParser()
        cp.read(self.config_path)
        self.assertEqual(cp["gdrive"]["type"], "drive")
        self.assertEqual(cp["gdrive"]["client_id"], "cid")
        token = json.loads(cp["gdrive"]["token"])
        self.assertEqual(token["access_token"], "acc")
        self.assertEqual(token["refresh_token"], "ref")
        self.assertEqual(cp["colab-lab-backup"]["password"], "p1")
        self.assertEqual(cp["colab-lab-backup"]["remote"], "gdrive:colab-lab-backup")

    def test_materialize_requires_drive_entries(self):
        with self.assertRaises(vault_backup.BackupError):
            vault_backup.materialize_rclone(self.vault_path, self.config_path, vault=self.v)

    def test_ensure_materializes_only_when_missing(self):
        self._seed_vault()
        self.assertFalse(self.config_path.exists())
        made = vault_backup.ensure_rclone_config(self.vault_path, self.config_path)
        self.assertEqual(made, self.config_path)
        self.assertTrue(self.config_path.exists())
        # 已存在则不再重写
        before = self.config_path.read_bytes()
        self.assertIsNone(vault_backup.ensure_rclone_config(self.vault_path, self.config_path))
        self.assertEqual(self.config_path.read_bytes(), before)

    def test_ensure_noop_without_drive_entries(self):
        self.v.put("admin/password", {"x": 1})
        self.assertIsNone(vault_backup.ensure_rclone_config(self.vault_path, self.config_path))
        self.assertFalse(self.config_path.exists())

    def test_migrate_copies_and_backs_up(self):
        token = {
            "access_token": "OLD_ACC",
            "token_type": "Bearer",
            "refresh_token": "OLD_REF",
            "expiry": "2026-11-26T03:42:31.481422Z",
        }
        _write_rclone_conf(self.config_path, token, "crypt-a", "crypt-b")
        (self.crypt_dir / "crypt-password.txt").write_text("crypt-a")
        (self.crypt_dir / "crypt-password2.txt").write_text("crypt-b")

        result = vault_backup.migrate_drive(
            config_path=self.config_path,
            vault_path=self.vault_path,
            crypt_dir=self.crypt_dir,
            account="user@example.com",
        )
        self.assertIn("drive/oauth/user", self.v.names())
        self.assertIn(vault_backup.DRIVE_PRIMARY_ENTRY, self.v.names())
        self.assertIn(vault_backup.DRIVE_CRYPT_ENTRY, self.v.names())
        oauth = self.v.get("drive/oauth/user")
        self.assertEqual(oauth["access_token"], "OLD_ACC")
        self.assertEqual(oauth["client_id"], "cid-123")
        self.assertEqual(oauth["account"], "user@example.com")
        crypt = self.v.get(vault_backup.DRIVE_CRYPT_ENTRY)
        self.assertEqual(crypt, {"password": "crypt-a", "password2": "crypt-b"})
        # 原文件已备份
        self.assertTrue(self.config_path.with_name("rclone.conf.bak").exists())
        self.assertTrue((self.crypt_dir / "crypt-password.txt.bak").exists())
        self.assertEqual(len(result["backed_up"]), 3)
        # 重新物化后的配置可解析且内容来自 vault
        cp = configparser.RawConfigParser()
        cp.read(self.config_path)
        self.assertEqual(json.loads(cp["gdrive"]["token"])["refresh_token"], "OLD_REF")
        self.assertEqual(cp["colab-lab-backup"]["password"], "crypt-a")

    def test_migrate_delete_plaintext(self):
        _write_rclone_conf(self.config_path, {"access_token": "a", "refresh_token": "r"})
        pw = self.crypt_dir / "crypt-password.txt"
        pw.write_text("crypt-a")
        result = vault_backup.migrate_drive(
            config_path=self.config_path,
            vault_path=self.vault_path,
            crypt_dir=self.crypt_dir,
            delete_plaintext=True,
        )
        self.assertFalse(pw.exists())
        self.assertIn(str(pw), result["deleted_plaintext"])
        # .bak 仍保留，可回滚
        self.assertTrue((self.crypt_dir / "crypt-password.txt.bak").exists())

    def test_parse_about(self):
        text = "Total:   15 GiB\nUsed:    24.829 KiB\nFree:    15.000 GiB\nTrashed: 0 B\n"
        sizes = vault_backup.parse_about(text)
        self.assertEqual(sizes["total"], 15 * 1024**3)
        self.assertEqual(sizes["trashed"], 0)
        self.assertGreater(sizes["used"], 0)
        self.assertEqual(sizes["free"], int(15.0 * 1024**3))

    def test_cli_materialize(self):
        self._seed_vault()
        rc = cred.main(
            [
                "--vault",
                str(self.vault_path),
                "--key-file",
                str(self.key_path),
                "materialize-rclone",
                "--config",
                str(self.config_path),
            ]
        )
        self.assertEqual(rc, 0)
        self.assertTrue(self.config_path.exists())

    # ---- 多账号 ----

    def _seed_account(self, slug: str, email: str, access: str) -> None:
        self.v.put(
            f"drive/oauth/{slug}",
            {
                "client_id": "cid",
                "client_secret": "sec",
                "access_token": access,
                "refresh_token": f"ref-{slug}",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": email,
            },
            {"source": "test", "account": email},
        )

    def test_migrate_legacy_oauth_to_per_account_key(self):
        self._seed_vault()
        migrated = vault_backup.migrate_drive_oauth(self.v)
        self.assertEqual(migrated, "user")
        self.assertNotIn(vault_backup.DRIVE_OAUTH_ENTRY, self.v.names())
        self.assertIn("drive/oauth/user", self.v.names())
        self.assertEqual(self.v.get("drive/oauth/user")["access_token"], "acc")
        # 主账号跟着落位；重复调用幂等
        self.assertEqual(self.v.get(vault_backup.DRIVE_PRIMARY_ENTRY), {"slug": "user"})
        self.assertIsNone(vault_backup.migrate_drive_oauth(self.v))

    def test_migrate_legacy_falls_back_to_default_slug_without_account(self):
        self.v.put(vault_backup.DRIVE_OAUTH_ENTRY, {"access_token": "x", "account": ""})
        migrated = vault_backup.migrate_drive_oauth(self.v)
        self.assertEqual(migrated, vault_backup.LEGACY_DEFAULT_SLUG)
        self.assertIn(f"drive/oauth/{vault_backup.LEGACY_DEFAULT_SLUG}", self.v.names())

    def test_materialize_multi_account_emits_sections_and_primary_alias(self):
        self._seed_account("cozzy1147", "cozzy1147@gmail.com", "acc-a")
        self._seed_account("backup2", "backup2@gmail.com", "acc-b")
        self.v.put(vault_backup.DRIVE_CRYPT_ENTRY, {"password": "p1", "password2": "p2"})
        vault_backup.set_drive_primary(self.v, "cozzy1147")

        result = vault_backup.materialize_rclone(self.vault_path, self.config_path, vault=self.v)
        self.assertEqual(result["primary"], "cozzy1147")
        cp = configparser.RawConfigParser()
        cp.read(self.config_path)
        self.assertIn("gdrive-cozzy1147", cp.sections())
        self.assertIn("colab-lab-backup-cozzy1147", cp.sections())
        self.assertIn("gdrive-backup2", cp.sections())
        self.assertIn("colab-lab-backup-backup2", cp.sections())
        # 主账号别名段仍存在，drive_scheduler 的 gdrive:/colab-lab-backup: 不断链
        self.assertIn("gdrive", cp.sections())
        self.assertIn("colab-lab-backup", cp.sections())
        self.assertEqual(
            cp["colab-lab-backup-backup2"]["remote"], "gdrive-backup2:colab-lab-backup"
        )
        self.assertEqual(cp["colab-lab-backup"]["remote"], "gdrive:colab-lab-backup")
        self.assertEqual(
            json.loads(cp["gdrive"]["token"])["access_token"],
            json.loads(cp["gdrive-cozzy1147"]["token"])["access_token"],
        )
        self.assertEqual(json.loads(cp["gdrive-backup2"]["token"])["access_token"], "acc-b")

    def test_primary_defaults_to_legacy_slug_then_first(self):
        self._seed_account("zeta", "zeta@gmail.com", "z")
        self._seed_account("alpha", "alpha@gmail.com", "a")
        self.assertEqual(vault_backup.resolve_primary_slug(self.v), "alpha")
        vault_backup.set_drive_primary(self.v, "zeta")
        self.assertEqual(vault_backup.resolve_primary_slug(self.v), "zeta")
        self._seed_account("cozzy1147", "cozzy1147@gmail.com", "c")
        self.v.delete(vault_backup.DRIVE_PRIMARY_ENTRY)
        self.assertEqual(vault_backup.resolve_primary_slug(self.v), "cozzy1147")

    def test_delete_account_reassigns_primary(self):
        self._seed_account("a", "a@x.com", "1")
        self._seed_account("b", "b@x.com", "2")
        vault_backup.set_drive_primary(self.v, "a")
        self.assertTrue(vault_backup.delete_drive_account(self.v, "a"))
        self.assertEqual(vault_backup.resolve_primary_slug(self.v), "b")
        self.assertNotIn("drive/oauth/a", self.v.names())


if __name__ == "__main__":
    unittest.main(verbosity=2)
