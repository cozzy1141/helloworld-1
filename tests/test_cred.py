#!/usr/bin/env python3
"""cred.py 的行为测试：跑 `python3 -m unittest discover -s tests -v`。

重点覆盖「密钥/密文被动过之后必须失败」——凭证库的价值全在这一点上，
加密能跑通只是及格线。
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import cred  # noqa: E402


class VaultTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.vault_path = self.dir / "vault.json"
        self.key_path = self.dir / "master.key"
        self._saved_pass = os.environ.pop(cred.PASS_ENV, None)
        cred.LEGACY_TOKEN = self.dir / "legacy-token.json"
        self.v = cred.Vault.init(self.vault_path, self.key_path)

    def tearDown(self) -> None:
        self._tmp.cleanup()
        if self._saved_pass is not None:
            os.environ[cred.PASS_ENV] = self._saved_pass
        else:
            os.environ.pop(cred.PASS_ENV, None)

    # —— 基本读写 ——

    def test_init_creates_private_files(self):
        self.assertTrue(self.key_path.exists())
        self.assertEqual(stat.S_IMODE(self.key_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.vault_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.dir.stat().st_mode), 0o700)
        self.assertEqual(len(self.key_path.read_bytes()), 32)

    def test_roundtrip_for_nested_payload(self):
        payload = {"token": "ya29.abc", "refresh_token": "1//0g", "scopes": ["a", "b"], "n": 1}
        self.v.put("colab/oauth", payload, {"account": "x@y"})
        self.assertEqual(self.v.get("colab/oauth"), payload)

    def test_two_entries_have_different_ciphertext(self):
        """相同明文、不同条目名 —— nonce 与 AAD 都不同，密文必须不同。"""
        self.v.put("a", {"v": "same"})
        self.v.put("b", {"v": "same"})
        doc = json.loads(self.vault_path.read_text())
        self.assertNotEqual(doc["entries"]["a"]["ct"], doc["entries"]["b"]["ct"])
        self.assertNotEqual(doc["entries"]["a"]["nonce"], doc["entries"]["b"]["nonce"])

    def test_missing_entry_errors(self):
        with self.assertRaises(cred.VaultError) as ctx:
            self.v.get("nope")
        self.assertIn("没有这个条目", str(ctx.exception))

    def test_delete(self):
        self.v.put("x", {"v": 1})
        self.assertTrue(self.v.delete("x"))
        self.assertFalse(self.v.delete("x"))
        self.assertEqual(self.v.names(), [])

    def test_concurrent_puts_do_not_lose_entries(self):
        """load-modify-save 必须串行；否则两个账号同时写会丢一个。"""
        n = 8
        barrier = threading.Barrier(n)
        errors = []

        def worker(i):
            try:
                barrier.wait(5)
                self.v.put(f"k{i}", {"i": i})
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertEqual(errors, [])
        self.assertEqual(self.v.names(), [f"k{i}" for i in range(n)])
        for i in range(n):
            self.assertEqual(self.v.get(f"k{i}"), {"i": i})

    # —— 失败路径：这是重点 ——

    def test_wrong_key_fails_closed(self):
        self.v.put("x", {"v": 1})
        self.key_path.write_bytes(os.urandom(32))  # 换掉密钥
        with self.assertRaises(cred.VaultError) as ctx:
            self.v.get("x")
        self.assertIn("不匹配", str(ctx.exception))

    def test_tampered_ciphertext_detected(self):
        self.v.put("x", {"v": 1})
        doc = json.loads(self.vault_path.read_text())
        raw = bytearray(cred._b64d(doc["entries"]["x"]["ct"]))
        raw[0] ^= 0x01
        doc["entries"]["x"]["ct"] = cred._b64e(bytes(raw))
        self.vault_path.write_text(json.dumps(doc))
        with self.assertRaises(cred.VaultError) as ctx:
            self.v.get("x")
        self.assertIn("解密失败", str(ctx.exception))

    def test_entry_rename_detected_via_aad(self):
        """把 A 的密文挪到 B 名下 —— AAD 不匹配，必须解不开。"""
        self.v.put("a", {"v": "secret"})
        doc = json.loads(self.vault_path.read_text())
        doc["entries"]["b"] = doc["entries"].pop("a")
        self.vault_path.write_text(json.dumps(doc))
        with self.assertRaises(cred.VaultError):
            self.v.get("b")

    def test_loose_key_permissions_refused(self):
        self.v.put("x", {"v": 1})
        os.chmod(self.key_path, 0o644)
        with self.assertRaises(cred.VaultError) as ctx:
            self.v.get("x")
        self.assertIn("权限过宽", str(ctx.exception))

    # —— 换密钥 ——

    def test_rotate_preserves_values_and_changes_key(self):
        self.v.put("a", {"token": "t1"}, {"account": "a@example.com"})
        self.v.put("b", {"token": "t2"})
        old_key = self.key_path.read_bytes()
        old_ct = json.loads(self.vault_path.read_text())["entries"]["a"]["ct"]
        old_created = json.loads(self.vault_path.read_text())["entries"]["a"]["created"]

        self.assertEqual(self.v.rotate(), 2)

        self.assertNotEqual(self.key_path.read_bytes(), old_key)
        self.assertEqual(self.v.get("a"), {"token": "t1"})
        self.assertEqual(self.v.get("b"), {"token": "t2"})
        doc = json.loads(self.vault_path.read_text())
        self.assertNotEqual(doc["entries"]["a"]["ct"], old_ct)
        self.assertEqual(
            doc["entries"]["a"]["meta"].get("account"),
            "a@example.com",
            "rotate 不能丢掉 Cloudflare account_id / 账号标签等 meta",
        )
        self.assertEqual(doc["entries"]["a"]["created"], old_created)
        for p in (
            self.key_path.with_name(self.key_path.name + ".rotate.bak"),
            self.vault_path.with_name(self.vault_path.name + ".rotate.bak"),
        ):
            self.assertTrue(p.exists(), f"旋转前必须留备份：{p}")
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)

    def test_rotate_refuses_when_an_entry_is_broken(self):
        """半个仓库解不开时拒绝换密钥，避免把坏状态固化。"""
        self.v.put("a", {"v": 1})
        doc = json.loads(self.vault_path.read_text())
        doc["entries"]["a"]["ct"] = cred._b64e(b"garbage")
        self.vault_path.write_text(json.dumps(doc))
        with self.assertRaises(cred.VaultError):
            self.v.rotate()

    # —— 口令模式 ——

    def test_passphrase_mode_roundtrip(self):
        path, key = self.dir / "pp.json", self.dir / "pp.key"
        os.environ[cred.PASS_ENV] = "correct horse battery"
        v = cred.Vault.init(path, key)
        v.put("x", {"v": "secret"})
        self.assertEqual(v.get("x"), {"v": "secret"})
        self.assertFalse(key.exists(), "口令模式不该落盘密钥文件")
        self.assertEqual(json.loads(path.read_text())["kdf"]["algo"], "scrypt")

        os.environ[cred.PASS_ENV] = "wrong horse"
        with self.assertRaises(cred.VaultError):
            v.get("x")

    # —— doctor ——

    def test_doctor_flags_legacy_plaintext_and_bad_perms(self):
        self.v.put("x", {"v": 1})
        cred.LEGACY_TOKEN.write_text("{}")
        os.chmod(self.key_path, 0o640)
        items = {r["item"]: r["level"] for r in self.v.doctor()}
        self.assertEqual(items["legacy_plaintext"], "warn")
        self.assertEqual(items["master_key"], "BLOCK")

    def test_cli_put_get_list_doctor(self):
        argv = ["--vault", str(self.vault_path), "--key-file", str(self.key_path)]
        self.assertEqual(cred.main(argv + ["init"]), 0)
        src = self.dir / "in.json"
        src.write_text(json.dumps({"token": "ya29.tok", "refresh_token": "1//r"}))
        self.assertEqual(
            cred.main(
                argv + ["put", "colab/oauth", "--from-file", str(src), "--meta", "account=x@y"]
            ),
            0,
        )
        self.assertEqual(cred.main(argv + ["get", "colab/oauth", "--field", "token"]), 0)
        self.assertEqual(cred.main(argv + ["list"]), 0)
        self.assertEqual(cred.main(argv + ["doctor"]), 0)
        # strict 的含义：有 warn/BLOCK/FAIL 就非 0。先造一个明文残留再验。
        cred.LEGACY_TOKEN.write_text("{}")
        self.assertEqual(cred.main(argv + ["doctor", "--strict"]), 1, "legacy 明文存在时应非 0")


if __name__ == "__main__":
    unittest.main(verbosity=2)
