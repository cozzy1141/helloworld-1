#!/usr/bin/env python3
"""Drive 管理页面后端测试：status / test / crypt rotate / revoke / oauth start 错误路径。

rclone 全部用注入的 FakeRclone；OAuth start 只生成授权 URL，不联网。
"""

from __future__ import annotations

import configparser
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402

PASSWORD = "test-password-123"


class FakeRclone:
    _VALUE_FLAGS = {
        "--config",
        "--log-level",
        "--retries",
        "--low-level-retries",
        "--timeout",
        "--contimeout",
    }

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.about_text = "Total: 15 GiB\nUsed: 2 GiB\nFree: 13 GiB\n"
        self.calls: list[list[str]] = []

    def _parse(self, argv):
        i = 1
        while i < len(argv):
            if argv[i] in self._VALUE_FLAGS:
                i += 2
            elif argv[i].startswith("-"):
                i += 1
            else:
                return argv[i], argv[i + 1 :]
        raise AssertionError(argv)

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        cmd, rest = self._parse(argv)
        if cmd == "about":
            return subprocess.CompletedProcess(argv, 0, self.about_text, "")
        if cmd == "lsd":
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsjson":
            remote = [a for a in rest if not a.startswith("-")][0]
            data = self.files.get(remote)
            if data is None:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            return subprocess.CompletedProcess(argv, 0, json.dumps({"Size": len(data)}), "")
        if cmd == "copyto":
            positional = [a for a in rest if not a.startswith("-")]
            src, dst = positional[0], positional[-1]
            if ":" in src and not Path(src).exists():
                data = self.files.get(src)
                if data is None:
                    return subprocess.CompletedProcess(argv, 1, "", "not found")
                Path(dst).write_bytes(data)
            else:
                self.files[dst] = Path(src).read_bytes()
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd in ("moveto", "purge", "delete"):
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected {cmd}")


class AdminDriveTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.base = base
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.log_dir = base / "logs"
        self.config = base / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self.fake = FakeRclone()
        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0},
            probe=lambda token: {"verdict": "AUTH_OK", "reason": "x", "entries": 0},
            min_interval_s=0.0,
            log_dir=self.log_dir,
            job_log_dir=self.log_dir / "jobs",
            drive_rclone_bin="rclone",
            drive_rclone_config=self.config,
            rclone_runner=self.fake,
        )
        self.audit_path = base / "audit.jsonl"
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.audit_path
        self.app.auth.set_password(PASSWORD)
        self.httpd = aa.make_server("127.0.0.1", 0, self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.cookie: str | None = None

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def req(self, method, path, body=None, csrf=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {"Content-Type": "application/json"}
        if csrf:
            headers[aa.CSRF_HEADER] = "1"
        if self.cookie:
            headers["Cookie"] = self.cookie
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode()
        cookie = resp.getheader("Set-Cookie")
        if cookie and cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = cookie.split(";")[0]
        conn.close()
        try:
            return resp.status, json.loads(raw)
        except json.JSONDecodeError:
            return resp.status, {"_raw": raw}

    def login(self):
        code, data = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, data)

    # —— 测试 ——

    def test_status_requires_login_and_csrf(self):
        code, _ = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 401)
        self.login()
        code, data = self.req("POST", "/api/drive/test", csrf=False)
        self.assertEqual(code, 403)
        self.assertEqual(data["error_code"], "csrf_missing")

    def test_status_without_oauth(self):
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertFalse(data["has_oauth"])
        self.assertFalse(data["crypt_ok"])
        self.assertIsNone(data["quota"])
        self.assertIn("backup", data)

    def test_test_endpoint_reports_quota(self):
        self.login()
        code, data = self.req("POST", "/api/drive/test")
        self.assertEqual(code, 200, data)
        self.assertTrue(data["ok"])
        self.assertEqual(data["quota"]["total"], 15 * 1024**3)
        self.assertEqual(data["quota"]["used"], 2 * 1024**3)

    def test_crypt_rotate_writes_config(self):
        self.login()
        code, data = self.req("POST", "/api/drive/crypt/rotate")
        self.assertEqual(code, 200, data)
        self.assertTrue(data["ok"])
        self.assertIn("drive/crypt", self.vault.names())
        self.assertEqual(os.stat(self.config).st_mode & 0o777, 0o600)
        cp = configparser.RawConfigParser()
        cp.read(self.config)
        self.assertIn("colab-lab-backup", cp.sections())
        self.assertNotIn("gdrive", cp.sections())
        crypt = self.vault.get("drive/crypt")
        self.assertEqual(len(crypt["password"]), aa.CRYPT_PASSWORD_LEN)

    def test_revoke_removes_oauth_and_clears_gdrive(self):
        self.vault.put(
            "drive/oauth",
            {
                "client_id": "cid",
                "client_secret": "sec",
                "access_token": "a",
                "refresh_token": "r",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": "u@example.com",
            },
        )
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("POST", "/api/drive/revoke")
        self.assertEqual(code, 200, data)
        self.assertTrue(data["ok"])
        self.assertNotIn("drive/oauth", self.vault.names())
        cp = configparser.RawConfigParser()
        cp.read(self.config)
        self.assertNotIn("gdrive", cp.sections())
        self.assertIn("colab-lab-backup", cp.sections())

    def test_status_with_oauth_reports_quota_and_expiry(self):
        self.vault.put(
            "drive/oauth",
            {
                "client_id": "cid",
                "client_secret": "sec",
                "access_token": "a",
                "refresh_token": "r",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": "u@example.com",
            },
            {"account": "u@example.com"},
        )
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertTrue(data["has_oauth"])
        self.assertTrue(data["crypt_ok"])
        self.assertEqual(data["account"], "u@example.com")
        self.assertFalse(data["token_expired"])
        self.assertEqual(data["quota"]["total"], 15 * 1024**3)

    def test_oauth_start_requires_client(self):
        self.login()
        code, data = self.req("POST", "/api/drive/oauth/start", {})
        self.assertEqual(code, 400, data)
        self.assertEqual(data["error_code"], "drive_client_missing")

    def test_oauth_start_builds_auth_url(self):
        import importlib.util

        if importlib.util.find_spec("requests") is None:
            self.skipTest("google_auth_oauthlib 需要 requests；本环境未安装")
        self.login()
        code, data = self.req(
            "POST",
            "/api/drive/oauth/start",
            {"client_id": "cid.apps.googleusercontent.com", "client_secret": "s"},
        )
        self.assertEqual(code, 200, data)
        self.assertIn("accounts.google.com", data["auth_url"])
        self.assertIn("drive.file", data["auth_url"])
        self.assertTrue(data["state"])

    def test_crypt_values_never_leak_in_status(self):
        self.vault.put("drive/crypt", {"password": "SUPERSECRET1", "password2": "SUPERSECRET2"})
        self.vault.put(
            "drive/oauth",
            {
                "client_id": "cid",
                "client_secret": "CLIENTSECRET",
                "access_token": "ACCESSTOKEN",
                "refresh_token": "REFRESHTOKEN",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": "u@example.com",
            },
        )
        self.login()
        _, data = self.req("GET", "/api/drive/status")
        blob = json.dumps(data)
        for secret in (
            "SUPERSECRET1",
            "SUPERSECRET2",
            "CLIENTSECRET",
            "ACCESSTOKEN",
            "REFRESHTOKEN",
        ):
            self.assertNotIn(secret, blob)


if __name__ == "__main__":
    unittest.main(verbosity=2)
