#!/usr/bin/env python3
"""cred DB 双读 / 导入 / 对账 / 事件日志测试。

全部在临时目录里跑：临时 vault + 临时 bridge master key + 临时 SQLite DB，
不接触真实凭证、真实 bridge.db 或真实 master.key。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import cred  # noqa: E402
import cred_db  # noqa: E402
from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402

AAD_PREFIX = "credbridge-key-v1"
ENV_KEYS = (
    "COLAB_LAB_CONFIG",
    "COLAB_LAB_STATE",
    "COLAB_LAB_CRED_SOURCE",
    "COLAB_LAB_CRED_DB",
    "COLAB_LAB_CRED_KEY_FILE",
    "COLAB_LAB_PASS",
)


def _b64raw(raw: bytes) -> str:
    return base64.b64encode(raw).decode().rstrip("=")


def _bridge_aad(name: str, kind: str, version: int) -> bytes:
    return f"{AAD_PREFIX}|{name}|{kind}|{version}".encode()


def _bridge_fp(master: bytes, secret: str) -> str:
    fp_key = hmac.new(master, b"credbridge-fingerprint-v1", hashlib.sha256).digest()
    return hmac.new(fp_key, secret.encode(), hashlib.sha256).hexdigest()[:16]


def _seal(master: bytes, name: str, kind: str, version: int, secret: str, username: str = ""):
    payload = {"secret": secret}
    if username:
        payload["username"] = username
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
    nonce = os.urandom(12)
    ct = AESGCM(master).encrypt(nonce, body, _bridge_aad(name, kind, version))
    return _b64raw(nonce), _b64raw(ct), _bridge_fp(master, secret)


def _write_bridge_key(path: Path, raw: bytes | None = None, *, encoding: str = "hex") -> bytes:
    if raw is None:
        raw = os.urandom(32)
        while raw.strip() != raw:
            raw = os.urandom(32)
    path.parent.mkdir(parents=True, exist_ok=True)
    if encoding == "hex":
        path.write_text(raw.hex() + "\n")
    else:
        path.write_bytes(raw)
    os.chmod(path, 0o600)
    return raw


class CredDBTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault_path = self.base / "vault.json"
        self.vault_key_path = self.base / "vault-master.key"
        self.db_path = self.base / "bridge.db"
        self.bridge_key_path = self.base / "cred-broker" / "master.key"
        self.audit_path = self.base / "audit.jsonl"
        self._saved = {k: os.environ.pop(k, None) for k in ENV_KEYS}
        os.environ["COLAB_LAB_CONFIG"] = str(self.base)
        os.environ["COLAB_LAB_STATE"] = str(self.base / "state")
        os.environ["COLAB_LAB_CRED_DB"] = str(self.db_path)
        os.environ["COLAB_LAB_CRED_KEY_FILE"] = str(self.bridge_key_path)
        os.environ["COLAB_LAB_CRED_SOURCE"] = "db"
        cred.LEGACY_TOKEN = self.base / "legacy-token.json"
        self.v = cred.Vault.init(self.vault_path, self.vault_key_path)
        self.bridge_key = _write_bridge_key(self.bridge_key_path)
        cred_db.ensure_schema(self.db_path)

    def tearDown(self) -> None:
        for k, val in self._saved.items():
            if val is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = val
        self._tmp.cleanup()

    def _insert_row(
        self,
        name: str,
        secret: str,
        *,
        kind: str = "site",
        version: int = 1,
        username: str = "",
        master: bytes | None = None,
    ) -> None:
        master = master or self.bridge_key
        nonce, ct, fp = _seal(master, name, kind, version, secret, username)
        now = 1_700_000_000_000
        with sqlite3.connect(self.db_path) as conn:
            conn.execute(
                """INSERT OR REPLACE INTO cred_secrets
                (name,kind,cipher,enc_version,nonce,ciphertext,version,fingerprint,
                 username,upstream,policy_json,created_at,updated_at,expires_at,
                 rotate_after_days,last_used_at,use_count)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    name,
                    kind,
                    "aes-256-gcm",
                    1,
                    nonce,
                    ct,
                    version,
                    fp,
                    username,
                    "",
                    "{}",
                    now,
                    now,
                    0,
                    0,
                    0,
                    0,
                ),
            )

    def _db_events(self, event: str | None = None) -> list[dict]:
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            if event:
                rows = conn.execute(
                    "SELECT * FROM cred_events WHERE event=? ORDER BY id", (event,)
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM cred_events ORDER BY id").fetchall()
        return [dict(r) for r in rows]

    def _audit_rows(self) -> list[dict]:
        if not self.audit_path.exists():
            return []
        return [
            json.loads(line)
            for line in self.audit_path.read_text().splitlines()
            if line.strip()
        ]


class DualReadTest(CredDBTestBase):
    def test_db_wins_and_vault_is_fallback(self):
        self.v._vault_put("colab/oauth", {"token": "vault-old"}, {"account": "old@x"})
        self.v._vault_put("vault/only", {"token": "vault-only"})
        self._insert_row("colab/oauth", json.dumps({"token": "db-new"}))

        self.assertEqual(self.v.get("colab/oauth"), {"token": "db-new"})
        self.assertEqual(self.v.get("vault/only"), {"token": "vault-only"})
        self.assertEqual(self.v.names(), ["colab/oauth", "vault/only"])

        reads = self._db_events("cred.read")
        by_entry = {r["entry"]: r for r in reads}
        self.assertEqual(by_entry["colab/oauth"]["code"], "source_db")
        self.assertEqual(by_entry["colab/oauth"]["decision"], "allow")
        self.assertEqual(by_entry["vault/only"]["code"], "source_vault_fallback")
        for row in reads:
            self.assertNotIn("db-new", row["detail"] + row["metadata_json"])
            self.assertNotIn("vault-old", row["detail"] + row["metadata_json"])

    def test_db_entry_without_vault_entry_is_readable(self):
        self._insert_row("colab/account/new", json.dumps({"token": "db-token"}))
        self.assertEqual(self.v.get("colab/account/new"), {"token": "db-token"})
        self.assertIn("colab/account/new", self.v.names())

    def test_escape_switch_reads_vault_only(self):
        self.v._vault_put("colab/oauth", {"token": "vault-old"})
        self._insert_row("colab/oauth", json.dumps({"token": "db-new"}))
        self._insert_row("db/only", json.dumps({"token": "db-only"}))
        os.environ["COLAB_LAB_CRED_SOURCE"] = "vault"

        self.assertEqual(self.v.get("colab/oauth"), {"token": "vault-old"})
        self.assertEqual(self.v.names(), ["colab/oauth"])
        with self.assertRaises(cred.VaultError):
            self.v.get("db/only")
        reads = self._db_events("cred.read")
        self.assertTrue(reads)
        self.assertEqual(reads[-1]["code"], "source_vault_escape")

    def test_db_corrupt_row_falls_back_to_vault(self):
        self.v._vault_put("colab/oauth", {"token": "vault-old"})
        self._insert_row("colab/oauth", json.dumps({"token": "db-new"}), master=os.urandom(32))
        self.assertEqual(self.v.get("colab/oauth"), {"token": "vault-old"})
        reads = self._db_events("cred.read")
        self.assertEqual(reads[-1]["code"], "db_error_fallback")
        self.assertEqual(reads[-1]["result"], "ok")

    def test_missing_db_file_falls_back_without_creating_it(self):
        self.db_path.unlink()
        self.v._vault_put("colab/oauth", {"token": "vault-only"})
        self.assertEqual(self.v.get("colab/oauth"), {"token": "vault-only"})
        self.assertFalse(self.db_path.exists(), "读路径不能偷偷创建 bridge.db")

    def test_put_mirrors_to_db_when_active(self):
        self.v.put("colab/oauth", {"token": "v1"}, {"account": "a@x"})
        self.v.put("colab/oauth", {"token": "v2"}, {"account": "b@x"})
        # DB 优先读应看到最新值；envelope 保留 meta。
        self.assertEqual(self.v.get("colab/oauth"), {"token": "v2"})
        self.assertEqual(self.v.meta("colab/oauth"), {"account": "b@x"})
        with sqlite3.connect(self.db_path) as conn:
            row = conn.execute(
                "SELECT version, username FROM cred_secrets WHERE name=?", ("colab/oauth",)
            ).fetchone()
        self.assertEqual(row[0], 2)
        self.assertEqual(row[1], "b@x")

    def test_put_in_escape_mode_does_not_touch_db(self):
        os.environ["COLAB_LAB_CRED_SOURCE"] = "vault"
        self.v.put("colab/oauth", {"token": "vault-only"})
        with sqlite3.connect(self.db_path) as conn:
            n = conn.execute("SELECT COUNT(*) FROM cred_secrets").fetchone()[0]
        self.assertEqual(n, 0)


class ImportTest(CredDBTestBase):
    def _seed_vault(self, n: int = 4) -> dict[str, dict]:
        entries = {
            "colab/oauth": {"token": "ya29.secret-oauth", "refresh_token": "1//refresh"},
            "colab/account/a": {"token": "secret-account-a"},
            "drive/oauth/a": {"access_token": "secret-drive", "account": "a@example.com"},
            "admin/password": {"text": "secret-admin-password"},
        }
        for i in range(max(0, n - len(entries))):
            entries[f"test/extra-{i}"] = {"token": f"secret-extra-{i}"}
        for name, payload in entries.items():
            self.v._vault_put(name, payload, {"account": "a@example.com", "source": "test"})
        return entries

    def test_import_counts_fingerprints_events_and_no_secret_leak(self):
        entries = self._seed_vault(4)
        report = cred_db.import_vault(
            self.v, db_path=self.db_path, key_path=self.bridge_key_path
        )
        self.assertEqual(report["vault_total"], 4)
        self.assertEqual(report["imported"], 4)
        self.assertEqual(report["skipped_existing"], 0)
        self.assertEqual(report["failed"], 0)
        self.assertEqual(report["fingerprint_matched"], 4)
        self.assertEqual(report["fingerprint_mismatched"], 0)
        self.assertTrue(report["reconciled"])

        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute("SELECT * FROM cred_secrets ORDER BY name").fetchall()
        self.assertEqual([r["name"] for r in rows], sorted(entries))
        for row in rows:
            self.assertEqual(row["cipher"], "aes-256-gcm")
            self.assertEqual(row["kind"], "site")
            self.assertEqual(row["version"], 1)
            self.assertEqual(len(row["fingerprint"]), 16)
            nonce = base64.b64decode(row["nonce"] + "=" * (-len(row["nonce"]) % 4))
            ct = base64.b64decode(row["ciphertext"] + "=" * (-len(row["ciphertext"]) % 4))
            body = AESGCM(self.bridge_key).decrypt(
                nonce, ct, _bridge_aad(row["name"], row["kind"], row["version"])
            )
            sec = json.loads(body)
            self.assertEqual(row["fingerprint"], _bridge_fp(self.bridge_key, sec["secret"]))
            payload, meta = cred_db.decode_vault_secret(sec["secret"])
            self.assertEqual(payload, entries[row["name"]])
            self.assertEqual(meta["account"], "a@example.com")

        # 导入后走双读：DB 优先，payload/meta 都完整。
        for name, payload in entries.items():
            self.assertEqual(self.v.get(name), payload)
            self.assertEqual(self.v.meta(name), {"account": "a@example.com", "source": "test"})

        events = self._db_events("cred.import")
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertEqual(ev["decision"], "allow")
        self.assertEqual(ev["result"], "ok")
        meta = json.loads(ev["metadata_json"])
        self.assertEqual(meta["vault_total"], 4)
        self.assertEqual(meta["imported"], 4)
        self.assertEqual(meta["fingerprint_matched"], 4)
        self.assertEqual(meta["fingerprint_mismatched"], 0)
        self.assertEqual(ev["actor"], "colab-lab")

        audit = [r for r in self._audit_rows() if r.get("event") == "cred.import"]
        self.assertEqual(len(audit), 1)
        self.assertEqual(audit[0]["imported"], 4)

        # 明文、vault 密钥、bridge master key 都不得出现在 DB/audit/事件中。
        db_bytes = self.db_path.read_bytes()
        audit_bytes = self.audit_path.read_bytes()
        event_blob = json.dumps(events, ensure_ascii=False).encode()
        forbidden = [
            b"ya29.secret-oauth",
            b"1//refresh",
            b"secret-account-a",
            b"secret-drive",
            b"secret-admin-password",
            self.vault_key_path.read_bytes(),
            self.vault_key_path.read_bytes().hex().encode(),
            self.bridge_key,
            self.bridge_key.hex().encode(),
        ]
        for blob in (db_bytes, audit_bytes, event_blob):
            for needle in forbidden:
                self.assertNotIn(needle, blob)

    def test_import_is_idempotent_and_reconciles(self):
        self._seed_vault(4)
        first = cred_db.import_vault(self.v, db_path=self.db_path, key_path=self.bridge_key_path)
        self.assertEqual(first["imported"], 4)
        second = cred_db.import_vault(self.v, db_path=self.db_path, key_path=self.bridge_key_path)
        self.assertEqual(second["imported"], 0)
        self.assertEqual(second["skipped_existing"], 4)
        self.assertEqual(second["fingerprint_matched"], 4)
        self.assertTrue(second["reconciled"])
        with sqlite3.connect(self.db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM cred_secrets").fetchone()[0], 4)

    def test_import_detects_conflict_and_overwrite_updates_version(self):
        self._seed_vault(4)
        cred_db.import_vault(self.v, db_path=self.db_path, key_path=self.bridge_key_path)
        self.v._vault_put("colab/oauth", {"token": "changed"}, {"account": "a@example.com"})
        report = cred_db.import_vault(self.v, db_path=self.db_path, key_path=self.bridge_key_path)
        self.assertEqual(report["skipped_existing"], 4)
        self.assertEqual(report["fingerprint_mismatched"], 1)
        self.assertFalse(report["reconciled"])
        self.assertEqual(report["mismatched_names"], ["colab/oauth"])

        fixed = cred_db.import_vault(
            self.v,
            db_path=self.db_path,
            key_path=self.bridge_key_path,
            overwrite=True,
        )
        self.assertEqual(fixed["updated"], 1)
        self.assertEqual(fixed["fingerprint_mismatched"], 0)
        self.assertTrue(fixed["reconciled"])
        with sqlite3.connect(self.db_path) as conn:
            version = conn.execute(
                "SELECT version FROM cred_secrets WHERE name=?", ("colab/oauth",)
            ).fetchone()[0]
        self.assertEqual(version, 2)

    def test_import_missing_master_key_fails_closed(self):
        self._seed_vault(4)
        missing = self.base / "missing-master.key"
        with self.assertRaises(cred_db.CredDBError):
            cred_db.import_vault(self.v, db_path=self.db_path, key_path=missing)
        with sqlite3.connect(self.db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM cred_secrets").fetchone()[0], 0)

    def test_import_raw_master_key_format_supported(self):
        self._seed_vault(4)
        raw_key_path = self.base / "raw-master.key"
        _write_bridge_key(raw_key_path, encoding="raw")
        report = cred_db.import_vault(
            self.v, db_path=self.db_path, key_path=raw_key_path
        )
        self.assertEqual(report["imported"], 4)
        self.assertEqual(report["fingerprint_matched"], 4)

    def test_import_rejects_loose_master_key_permissions(self):
        self._seed_vault(4)
        os.chmod(self.bridge_key_path, 0o644)
        with self.assertRaises(cred_db.CredDBError):
            cred_db.import_vault(self.v, db_path=self.db_path, key_path=self.bridge_key_path)
        with sqlite3.connect(self.db_path) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM cred_secrets").fetchone()[0], 0)

    def test_import_cli_json_output_has_no_values(self):
        import contextlib
        import io

        self._seed_vault(4)
        import cred_import  # noqa: E402

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = cred_import.main(
                [
                    "--vault",
                    str(self.vault_path),
                    "--key-file",
                    str(self.vault_key_path),
                    "--db",
                    str(self.db_path),
                    "--cred-key-file",
                    str(self.bridge_key_path),
                    "--json",
                ]
            )
        self.assertEqual(rc, 0)
        self.assertEqual(self._db_events("cred.import")[0]["result"], "ok")
        text = out.getvalue()
        report = json.loads(text)
        self.assertEqual(report["imported"], 4)
        for needle in (
            "ya29.secret-oauth",
            "secret-account-a",
            self.bridge_key.hex(),
        ):
            self.assertNotIn(needle, text)


class SchemaAndConfigTest(CredDBTestBase):
    def test_schema_matches_bridge_v4_checksums(self):
        expected = {
            1: ("cred_events_and_capabilities", 3042, "5cc39d9643154a17"),
            2: ("cred_events_ref_indexes", 252, "9541f69c410020e1"),
            3: ("cred_secrets_table", 1197, "9d7d46a0bb03fea1"),
            4: ("cred_events_traffic_bytes", 323, "6e24ae61dd286774"),
        }
        self.assertEqual(len(cred_db.MIGRATIONS), 4)
        for version, name, sql in cred_db.MIGRATIONS:
            want_name, want_len, want_prefix = expected[version]
            self.assertEqual(name, want_name)
            self.assertEqual(len(sql.encode()), want_len)
            self.assertEqual(
                hashlib.sha256(sql.encode()).hexdigest()[:16], want_prefix
            )
        with sqlite3.connect(self.db_path) as conn:
            rows = conn.execute(
                "SELECT version,name,checksum FROM cred_schema_migrations ORDER BY version"
            ).fetchall()
            tables = {
                r[0]
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            uv = conn.execute("PRAGMA user_version").fetchone()[0]
        self.assertEqual([r[0] for r in rows], [1, 2, 3, 4])
        for r in rows:
            self.assertEqual(
                r[2], hashlib.sha256(cred_db.MIGRATIONS[r[0] - 1][2].encode()).hexdigest()
            )
        for table in ("cred_events", "cred_secrets", "cred_capabilities"):
            self.assertIn(table, tables)
        self.assertEqual(uv, 4)

    def test_cred_env_accessors_and_validation(self):
        import config

        saved = dict(os.environ)
        try:
            os.environ.pop("COLAB_LAB_CRED_SOURCE", None)
            os.environ.pop("COLAB_LAB_CRED_DB", None)
            os.environ.pop("COLAB_LAB_CRED_KEY_FILE", None)
            os.environ.pop("BRIDGE_DB", None)
            os.environ.pop("BRIDGE_STATE_DIR", None)
            self.assertEqual(config.cred_source(), "db")
            os.environ["COLAB_LAB_CRED_SOURCE"] = "vault"
            self.assertEqual(config.cred_source(), "vault")
            os.environ["COLAB_LAB_CRED_SOURCE"] = "bogus"
            with self.assertRaises(ValueError):
                config.cred_source()
            os.environ["COLAB_LAB_CRED_DB"] = "/tmp/explicit.db"
            self.assertEqual(config.cred_db_path(), Path("/tmp/explicit.db"))
            os.environ.pop("COLAB_LAB_CRED_DB")
            os.environ["BRIDGE_STATE_DIR"] = "/tmp/bstate"
            self.assertEqual(config.cred_db_path(), Path("/tmp/bstate/bridge.db"))
            os.environ["BRIDGE_DB"] = "/tmp/bdb/bridge.db"
            self.assertEqual(config.cred_db_path(), Path("/tmp/bdb/bridge.db"))
            os.environ["COLAB_LAB_CRED_KEY_FILE"] = "/tmp/ck.key"
            self.assertEqual(config.cred_key_file(), Path("/tmp/ck.key"))
        finally:
            os.environ.clear()
            os.environ.update(saved)

    def test_cred_cli_import_db_subcommand(self):
        self.v._vault_put("colab/oauth", {"token": "cli-token"}, {"account": "a@x"})
        rc = cred.main(
            [
                "--vault",
                str(self.vault_path),
                "--key-file",
                str(self.vault_key_path),
                "import-db",
                "--db",
                str(self.db_path),
                "--cred-key-file",
                str(self.bridge_key_path),
                "--json",
            ]
        )
        self.assertEqual(rc, 0)
        self.assertEqual(len(self._db_events("cred.import")), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
