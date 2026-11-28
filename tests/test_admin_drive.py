#!/usr/bin/env python3
"""Drive 管理页面后端测试：status / test / crypt rotate / revoke / oauth start 错误路径。

rclone 全部用注入的 FakeRclone；OAuth start 只生成授权 URL，不联网。
"""

from __future__ import annotations

import configparser
import http.client
import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402
import vault_backup  # noqa: E402

PASSWORD = "test-password-123"


class _FakeCredentials:
    def __init__(self) -> None:
        self.token = "tok-new"
        self.refresh_token = "ref-new"
        self.expiry = None


class _FakeFlow:
    """替代 InstalledAppFlow：不联网，直接给一个成功换来的 token。"""

    def __init__(self) -> None:
        self.redirect_uri = ""
        self.credentials: _FakeCredentials | None = None

    @classmethod
    def from_client_config(cls, config, scopes):
        return cls()

    def fetch_token(self, authorization_response=None, code_verifier=None):
        self.credentials = _FakeCredentials()


class FakeRclone:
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
        if cmd == "moveto":
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "copy":
            positional = [a for a in rest if not a.startswith("-")]
            src, dst = positional[0], positional[1].rstrip("/")
            src_dir = Path(src)
            if src_dir.is_dir():
                for path in sorted(src_dir.rglob("*")):
                    if path.is_file():
                        rel = path.relative_to(src_dir).as_posix()
                        self.files[f"{dst}/{rel}"] = path.read_bytes()
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsf":
            prefix = [a for a in rest if not a.startswith("-")][0].rstrip("/")
            out = [
                key[len(prefix) + 1 :]
                for key in self.files
                if key.startswith(prefix + "/")
                and ("/" not in key[len(prefix) + 1 :] or "-R" in rest)
            ]
            return subprocess.CompletedProcess(argv, 0, "\n".join(sorted(out)), "")
        if cmd in ("purge", "delete", "deletefile"):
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
            drive_quota_cache_path=self.base / "drive-quota-cache.json",
            drive_backup_state_path=self.base / "backup-state.json",
            drive_sync_state_path=self.base / "drive-sync.json",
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

    def test_status_with_oauth_reports_local_state_without_rclone(self):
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
        # 首屏只读本地 vault：配额未知、且一次 rclone 都没跑。
        self.assertIsNone(data["quota"])
        self.assertIsNone(data["accounts"][0]["quota"])
        self.assertEqual(self.fake.calls, [])
        # 点「测试」才实时探测并写缓存，之后 status 用缓存秒回。
        _, tested = self.req("POST", "/api/drive/test", {})
        self.assertTrue(tested["ok"])
        self.assertEqual(tested["quota"]["total"], 15 * 1024**3)
        _, data2 = self.req("GET", "/api/drive/status")
        self.assertEqual(data2["quota"]["total"], 15 * 1024**3)
        self.assertEqual(data2["accounts"][0]["quota"]["total"], 15 * 1024**3)
        self.assertIsNotNone(data2["quota_checked_at"])
        self.assertFalse(data2["quota_stale"])

    def test_oauth_start_defaults_to_rclone_official_client(self):
        # 不再要求手填 client，也不复用 vault 里已停用项目的 client。
        self.vault.put(
            "drive/oauth/old",
            {"client_id": "1014160490159-old.apps.googleusercontent.com",
             "client_secret": "OLDSECRET", "account": "old@example.com"},
        )
        self.login()
        code, data = self.req("POST", "/api/drive/oauth/start", {})
        self.assertEqual(code, 200, data)
        self.assertIn(aa.RCLONE_DRIVE_CLIENT_ID, data["auth_url"])
        self.assertNotIn("1014160490159", data["auth_url"])
        state = self.app._drive_oauth_states[data["state"]]
        self.assertEqual(state["client_id"], aa.RCLONE_DRIVE_CLIENT_ID)
        self.assertNotIn("OLDSECRET", json.dumps(data))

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

    # —— Phase 2：业务数据同步 ——

    def _app_with_data(self, data_dir):
        app = aa.App(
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
            drive_data_dir=data_dir,
            drive_data_remote="fake:data",
            drive_sync_state_path=self.base / "drive-sync.json",
            drive_quota_cache_path=self.base / "drive-quota-cache-2.json",
        )
        app.auth.set_password(PASSWORD)
        httpd = aa.make_server("127.0.0.1", 0, app)
        return app, httpd

    def test_drive_status_reports_data_sync_section(self):
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertIn("data_sync", data)
        self.assertEqual(data["data_remote"], "gdrive:colab-lab-data")

    def test_drive_sync_not_configured_when_no_data_dir(self):
        self.login()
        code, data = self.req("POST", "/api/drive/sync", {})
        self.assertEqual(code, 200, data)
        self.assertFalse(data["configured"])
        self.assertEqual(data["status"], "not_configured")

    def test_drive_sync_runs_and_updates_state(self):
        src = self.base / "bizdata"
        src.mkdir()
        (src / "rows.jsonl").write_text("a\nb\n")
        app, httpd = self._app_with_data(src)
        self.app = app
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        old_port = self.port
        self.port = port
        try:
            self.login()
            code, data = self.req("POST", "/api/drive/sync", {"trigger": "t5"})
            self.assertEqual(code, 200, data)
            self.assertTrue(data["configured"])
            self.assertIn(data["status"], ("ok", "unchanged"))
            # 状态文件已写，并在 status 里体现
            _, status = self.req("GET", "/api/drive/status")
            self.assertIsNotNone(status["data_sync"])
            self.assertEqual(status["data_sync"]["files"], 1)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)
            self.port = old_port

    def test_drive_sync_requires_csrf(self):
        self.login()
        code, data = self.req("POST", "/api/drive/sync", csrf=False)
        self.assertEqual(code, 403)
        self.assertEqual(data["error_code"], "csrf_missing")

    # —— 多账号 ——

    def _seed_account(self, slug, email, access="a", expiry="2030-01-01T00:00:00.000000Z"):
        self.vault.put(
            f"drive/oauth/{slug}",
            {
                "client_id": f"cid-{slug}",
                "client_secret": f"sec-{slug}",
                "access_token": access,
                "refresh_token": f"ref-{slug}",
                "expiry": expiry,
                "scope": "drive.file",
                "account": email,
            },
            {"account": email},
        )

    def _config(self):
        cp = configparser.RawConfigParser()
        cp.read(self.config)
        return cp

    def test_status_migrates_legacy_oauth_to_slug(self):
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
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertNotIn("drive/oauth", self.vault.names())
        self.assertIn("drive/oauth/u", self.vault.names())
        self.assertEqual([a["slug"] for a in data["accounts"]], ["u"])
        self.assertEqual(data["accounts"][0]["email"], "u@example.com")
        self.assertTrue(data["accounts"][0]["primary"])
        # 迁移后配置立即物化成多段（含遗留允许的别名段）
        self.assertIn("gdrive-u", self._config().sections())

    def test_status_reports_accounts_array(self):
        self._seed_account("cozzy1147", "cozzy1147@gmail.com")
        self._seed_account("backup2", "backup2@gmail.com", access="b")
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        accounts = data["accounts"]
        self.assertEqual([a["slug"] for a in accounts], ["backup2", "cozzy1147"])
        # 遗留默认账号优先当主账号
        primary = [a for a in accounts if a["primary"]]
        self.assertEqual(len(primary), 1)
        self.assertEqual(primary[0]["slug"], "cozzy1147")
        self.assertEqual(data["primary"], "cozzy1147")
        self.assertEqual(data["account"], "cozzy1147@gmail.com")
        for entry in accounts:
            self.assertTrue(entry["has_oauth"])
            # 配额走缓存：没点「测试」前不探测（status 不跑 rclone）。
            self.assertIsNone(entry["quota"])
            self.assertFalse(entry["token_expired"])
        self.assertEqual(self.fake.calls, [])
        # 单账号「测试」只刷新该账号缓存，其它账号仍保持未知。
        _, tested = self.req("POST", "/api/drive/test", {"slug": "backup2"})
        self.assertTrue(tested["ok"], tested)
        self.assertEqual(tested["remote"], "gdrive-backup2:")
        _, data2 = self.req("GET", "/api/drive/status")
        by_slug = {a["slug"]: a for a in data2["accounts"]}
        self.assertEqual(by_slug["backup2"]["quota"]["total"], 15 * 1024**3)
        self.assertIsNone(by_slug["cozzy1147"]["quota"])

    def test_status_refreshes_expired_token_for_account_with_email(self):
        # 回归：邮箱已知的账号 token 过期后，status 也要顺手换票，否则 vault 里的
        # expiry 永远停在 1 小时前，UI 会一直显示“token 已过期”。
        self._seed_account(
            "cozzy1147",
            "cozzy1147@gmail.com",
            access="stale",
            expiry="2000-01-01T00:00:00.000000Z",
        )
        refreshed: list[str] = []

        def refresh(payload):
            refreshed.append(payload["refresh_token"])
            return {"access_token": "fresh", "expiry": "2030-01-01T00:00:00.000000Z"}

        self.app._drive_refresh_fn = refresh
        self.login()
        _, data = self.req("GET", "/api/drive/status")
        self.assertEqual(refreshed, ["ref-cozzy1147"])
        self.assertFalse(data["accounts"][0]["token_expired"])
        self.assertFalse(data["token_expired"])
        payload = vault_backup.get_drive_oauth(self.vault, "cozzy1147")
        self.assertEqual(payload["access_token"], "fresh")
        self.assertEqual(payload["expiry"], "2030-01-01T00:00:00.000000Z")
        # 换票成功后 expiry 变新，第二次 status 不应再调 refresh。
        _, data2 = self.req("GET", "/api/drive/status")
        self.assertEqual(refreshed, ["ref-cozzy1147"])
        self.assertFalse(data2["accounts"][0]["token_expired"])

    def test_status_keeps_expired_when_refresh_fails(self):
        self._seed_account(
            "cozzy1147",
            "cozzy1147@gmail.com",
            access="stale",
            expiry="2000-01-01T00:00:00.000000Z",
        )
        self.app._drive_refresh_fn = lambda payload: {}
        self.login()
        _, data = self.req("GET", "/api/drive/status")
        self.assertTrue(data["accounts"][0]["token_expired"])
        self.assertTrue(data["token_expired"])

    def test_delete_account_endpoint(self):
        self._seed_account("a", "a@example.com")
        self._seed_account("b", "b@example.com", access="b")
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/delete", {"slug": "a"})
        self.assertEqual(code, 200, data)
        self.assertTrue(data["deleted"])
        self.assertNotIn("drive/oauth/a", self.vault.names())
        self.assertIn("drive/oauth/b", self.vault.names())
        cp = self._config()
        self.assertNotIn("gdrive-a", cp.sections())
        self.assertIn("gdrive-b", cp.sections())
        _, status = self.req("GET", "/api/drive/status")
        self.assertEqual([e["slug"] for e in status["accounts"]], ["b"])
        self.assertTrue(status["accounts"][0]["primary"])

    def test_delete_unknown_account_is_404(self):
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/delete", {"slug": "nope"})
        self.assertEqual(code, 404, data)

    def test_set_primary_endpoint_rewrites_alias(self):
        self._seed_account("cozzy1147", "cozzy1147@gmail.com", access="acc-a")
        self._seed_account("backup2", "backup2@gmail.com", access="acc-b")
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/primary", {"slug": "backup2"})
        self.assertEqual(code, 200, data)
        self.assertEqual(data["primary"], "backup2")
        cp = self._config()
        # 主账号别名段指向 backup2
        self.assertEqual(json.loads(cp["gdrive"]["token"])["access_token"], "acc-b")
        self.assertEqual(cp["colab-lab-backup"]["remote"], "gdrive:colab-lab-backup")
        _, status = self.req("GET", "/api/drive/status")
        self.assertEqual(status["primary"], "backup2")
        self.assertEqual(status["account"], "backup2@gmail.com")

    def test_set_primary_unknown_is_404(self):
        self._seed_account("a", "a@example.com")
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/primary", {"slug": "zzz"})
        self.assertEqual(code, 404, data)

    def test_revoke_specific_account_keeps_others(self):
        self._seed_account("a", "a@example.com")
        self._seed_account("b", "b@example.com", access="b")
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        self.login()
        code, data = self.req("POST", "/api/drive/revoke", {"slug": "b"})
        self.assertEqual(code, 200, data)
        self.assertTrue(data["deleted"])
        self.assertEqual(data["slug"], "b")
        self.assertIn("drive/oauth/a", self.vault.names())
        self.assertNotIn("drive/oauth/b", self.vault.names())

    def test_accounts_array_never_leaks_secrets(self):
        self._seed_account("u", "u@example.com", access="ACCESSTOKEN")
        self.vault.put("drive/crypt", {"password": "SUPERSECRET1", "password2": "SUPERSECRET2"})
        self.login()
        _, data = self.req("GET", "/api/drive/status")
        blob = json.dumps(data)
        for secret in ("ACCESSTOKEN", "SUPERSECRET1", "SUPERSECRET2", "sec-u", "ref-u"):
            self.assertNotIn(secret, blob)

    # —— 「未记录邮箱」修复：userinfo 补全 / OAuth finish / 本地缓存 ——

    def test_status_backfills_missing_email_via_userinfo(self):
        self._seed_account("cozzy1147", "")
        calls: list[str] = []

        def userinfo(token):
            calls.append(token)
            return "cozzy1147@gmail.com"

        self.app._drive_userinfo_fn = userinfo
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertEqual(data["account"], "cozzy1147@gmail.com")
        self.assertEqual(data["accounts"][0]["email"], "cozzy1147@gmail.com")
        self.assertEqual(
            vault_backup.get_drive_oauth(self.vault, "cozzy1147")["account"],
            "cozzy1147@gmail.com",
        )
        self.assertEqual(self.vault.meta("drive/oauth/cozzy1147")["account"], "cozzy1147@gmail.com")
        self.assertEqual(calls, ["a"])
        # 邮箱已在本地后不再打 userinfo（即便函数改成会报错）。
        self.app._drive_userinfo_fn = lambda token: (_ for _ in ()).throw(RuntimeError("boom"))
        _, data2 = self.req("GET", "/api/drive/status")
        self.assertEqual(data2["account"], "cozzy1147@gmail.com")
        self.assertEqual(len(calls), 1)

    def test_status_migrates_and_backfills_legacy_record_without_email(self):
        self.vault.put(
            "drive/oauth",
            {
                "client_id": "cid",
                "client_secret": "sec",
                "access_token": "a",
                "refresh_token": "r",
                "expiry": "2030-01-01T00:00:00.000000Z",
                "scope": "drive.file",
                "account": "",
            },
            {"account": ""},
        )
        self.app._drive_userinfo_fn = lambda token: "cozzy1147@gmail.com"
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertNotIn("drive/oauth", self.vault.names())
        self.assertEqual([a["slug"] for a in data["accounts"]], ["cozzy1147"])
        self.assertEqual(data["account"], "cozzy1147@gmail.com")
        payload = vault_backup.get_drive_oauth(self.vault, "cozzy1147")
        self.assertEqual(payload["account"], "cozzy1147@gmail.com")

    def test_status_backfill_refreshes_expired_token_first(self):
        self._seed_account("legacy", "", access="old", expiry="2000-01-01T00:00:00.000000Z")
        refreshed: list[str] = []

        def refresh(payload):
            refreshed.append(payload["refresh_token"])
            return {"access_token": "fresh", "expiry": "2030-01-01T00:00:00.000000Z"}

        self.app._drive_refresh_fn = refresh
        self.app._drive_userinfo_fn = lambda token: "legacy@gmail.com" if token == "fresh" else ""
        self.login()
        _, data = self.req("GET", "/api/drive/status")
        self.assertEqual(data["account"], "legacy@gmail.com")
        self.assertEqual(refreshed, ["ref-legacy"])
        payload = vault_backup.get_drive_oauth(self.vault, "legacy")
        self.assertEqual(payload["access_token"], "fresh")
        self.assertFalse(data["token_expired"])

    def _inject_oauth_state(self, state: str = "st1") -> None:
        with self.app._lock:
            self.app._drive_oauth_states[state] = {
                "verifier": "v",
                "redirect_uri": aa.DRIVE_REDIRECT_URI,
                "client_id": "cid",
                "client_secret": "sec",
                "account": "",
                "slug": "",
                "created": 0,
            }

    def _finish_oauth(self, state: str = "st1"):
        return self.req(
            "POST",
            "/api/drive/oauth/finish",
            {"redirect_url": f"http://localhost:8765/?code=abc&state={state}"},
        )

    def test_oauth_finish_writes_real_email_from_userinfo(self):
        try:
            import google_auth_oauthlib.flow as gflow
        except ImportError:
            self.skipTest("google_auth_oauthlib 未安装")
        self.app._drive_userinfo_fn = lambda token: (
            "newuser@gmail.com" if token == "tok-new" else ""
        )
        self._inject_oauth_state()
        self.login()
        with mock.patch.object(gflow, "InstalledAppFlow", _FakeFlow):
            code, data = self._finish_oauth()
        self.assertEqual(code, 200, data)
        self.assertEqual(data["account"], "newuser@gmail.com")
        self.assertEqual(data["slug"], "newuser")
        payload = vault_backup.get_drive_oauth(self.vault, "newuser")
        self.assertEqual(payload["account"], "newuser@gmail.com")
        self.assertEqual(self.vault.meta("drive/oauth/newuser")["account"], "newuser@gmail.com")
        _, status = self.req("GET", "/api/drive/status")
        self.assertEqual(status["account"], "newuser@gmail.com")

    def test_oauth_finish_never_writes_empty_account(self):
        try:
            import google_auth_oauthlib.flow as gflow
        except ImportError:
            self.skipTest("google_auth_oauthlib 未安装")
        self.app._drive_userinfo_fn = lambda token: ""  # userinfo 解析不到
        self._inject_oauth_state()
        self.login()
        with mock.patch.object(gflow, "InstalledAppFlow", _FakeFlow):
            code, data = self._finish_oauth()
        self.assertEqual(code, 200, data)
        self.assertTrue(data["account"])
        self.assertEqual(data["slug"], "cozzy1147")  # 无邮箱时沿用遗留默认 slug 兜底
        self.assertEqual(data["account"], "cozzy1147")
        payload = vault_backup.get_drive_oauth(self.vault, "cozzy1147")
        self.assertEqual(payload["account"], "cozzy1147")
        _, status = self.req("GET", "/api/drive/status")
        self.assertEqual(status["account"], "cozzy1147")

    def test_oauth_finish_same_email_overwrites_existing_account(self):
        try:
            import google_auth_oauthlib.flow as gflow
        except ImportError:
            self.skipTest("google_auth_oauthlib 未安装")
        self._seed_account("cozzy1147", "cozzy1147@gmail.com")
        self.app._drive_userinfo_fn = lambda token: "cozzy1147@gmail.com"
        self._inject_oauth_state()
        self.login()
        with mock.patch.object(gflow, "InstalledAppFlow", _FakeFlow):
            code, data = self._finish_oauth()
        self.assertEqual(code, 200, data)
        self.assertEqual(data["slug"], "cozzy1147")
        self.assertEqual(vault_backup.drive_account_slugs(self.vault), ["cozzy1147"])
        self.assertEqual(
            vault_backup.get_drive_oauth(self.vault, "cozzy1147")["access_token"], "tok-new"
        )

    def test_status_backup_in_sync_from_local_state_without_rclone(self):
        self.vault.put("marker", {"v": 1})
        sha = vault_backup._sha256((self.base / "vault.json").read_bytes())
        remote_file, _, _ = vault_backup.remote_paths(aa.config.backup_remote())
        vault_backup._write_state(
            self.base / "backup-state.json",
            {"sha256": sha, "remote_file": remote_file, "uploaded_at": "2026-11-26T00:00:00Z"},
        )
        self.login()
        code, data = self.req("GET", "/api/drive/status")
        self.assertEqual(code, 200, data)
        self.assertTrue(data["backup"]["in_sync"])
        self.assertEqual(data["backup"]["uploaded_at"], "2026-11-26T00:00:00Z")
        self.assertIsNone(data["backup_error"])
        self.assertEqual(self.fake.calls, [])


class _LocalGoogleStub:
    """本地 HTTP 服务：让补全链路（refresh + userinfo）真实走 urllib，而不是注入函数。"""

    def __init__(self, email="wire@gmail.com", new_token="tok-wire", userinfo_status=200):
        self.email = email
        self.new_token = new_token
        self.userinfo_status = userinfo_status
        self.userinfo_auth: list[str] = []
        self.token_forms: list[dict[str, list[str]]] = []
        stub = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):  # noqa: D401 - 静音测试日志
                return

            def _send(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path != "/userinfo":
                    self.send_error(404)
                    return
                stub.userinfo_auth.append(self.headers.get("Authorization", ""))
                if stub.userinfo_status != 200:
                    self._send(stub.userinfo_status, {"error": "unauthorized"})
                    return
                self._send(200, {"email": stub.email})

            def do_POST(self):
                if self.path != "/token":
                    self.send_error(404)
                    return
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length).decode("utf-8")
                stub.token_forms.append(urllib.parse.parse_qs(raw))
                self._send(200, {"access_token": stub.new_token, "expires_in": 3600})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def userinfo_url(self):
        return f"http://127.0.0.1:{self.port}/userinfo"

    @property
    def token_url(self):
        return f"http://127.0.0.1:{self.port}/token"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class AdminDriveWireTest(unittest.TestCase):
    """端到端验证邮箱补全：真实 HTTP 请求打到本地 stub（只替换 Google 端点）。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = cred.Vault.init(
            path=self.base / "vault.json", key_path=self.base / "master.key"
        )
        self.store = sch.StateStore(self.base / "state.json")
        self.config = self.base / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self.stub = _LocalGoogleStub()

    def tearDown(self):
        self.stub.close()
        self._tmp.cleanup()

    def _app(self):
        return aa.App(
            vault=self.vault,
            store=self.store,
            min_interval_s=0.0,
            log_dir=self.base / "logs",
            job_log_dir=self.base / "logs" / "jobs",
            drive_rclone_bin="rclone",
            drive_rclone_config=self.base / "rclone.conf",
            rclone_runner=FakeRclone(),
            drive_quota_cache_path=self.base / "drive-quota-cache.json",
            drive_backup_state_path=self.base / "backup-state.json",
            drive_sync_state_path=self.base / "drive-sync-state.json",
            drive_userinfo_url=self.stub.userinfo_url,
            drive_token_url=self.stub.token_url,
        )

    def _seed(self, slug, email="", access="tok-old", expiry="2030-01-01T00:00:00.000000Z"):
        self.vault.put(
            f"drive/oauth/{slug}",
            {
                "client_id": f"cid-{slug}",
                "client_secret": f"sec-{slug}",
                "access_token": access,
                "refresh_token": f"ref-{slug}",
                "expiry": expiry,
                "scope": "drive.file",
                "account": email,
            },
            {"account": email},
        )

    def test_status_backfill_over_real_userinfo_http(self):
        self._seed("cozzy1147", "")
        status = self._app().drive_status()
        self.assertEqual(status["account"], "wire@gmail.com")
        self.assertEqual(status["accounts"][0]["email"], "wire@gmail.com")
        payload = vault_backup.get_drive_oauth(self.vault, "cozzy1147")
        self.assertEqual(payload["account"], "wire@gmail.com")
        self.assertEqual(self.vault.meta("drive/oauth/cozzy1147")["account"], "wire@gmail.com")
        # 真发了带 Bearer 的 GET；token 未过期所以不该换票。
        self.assertEqual(self.stub.userinfo_auth, ["Bearer tok-old"])
        self.assertEqual(self.stub.token_forms, [])

    def test_status_backfill_refreshes_via_real_token_http(self):
        self._seed("cozzy1147", "", access="stale", expiry="2000-01-01T00:00:00.000000Z")
        status = self._app().drive_status()
        self.assertEqual(status["account"], "wire@gmail.com")
        self.assertFalse(status["token_expired"])
        payload = vault_backup.get_drive_oauth(self.vault, "cozzy1147")
        self.assertEqual(payload["access_token"], "tok-wire")
        self.assertTrue(payload["expiry"].startswith("20"), payload["expiry"])
        form = self.stub.token_forms[0]
        self.assertEqual(form["grant_type"], ["refresh_token"])
        self.assertEqual(form["refresh_token"], ["ref-cozzy1147"])
        self.assertEqual(form["client_id"], ["cid-cozzy1147"])
        self.assertEqual(self.stub.userinfo_auth, ["Bearer tok-wire"])

    def test_status_backfill_never_writes_empty_email_when_userinfo_rejects(self):
        self.stub.userinfo_status = 401
        self._seed("cozzy1147", "")
        status = self._app().drive_status()
        self.assertEqual(status["accounts"][0]["email"], "")
        # 卡片层用 slug 兜底，vault 里绝不写入空账号。
        self.assertEqual(status["accounts"][0]["slug"], "cozzy1147")
        self.assertEqual(vault_backup.get_drive_oauth(self.vault, "cozzy1147")["account"], "")
        self.assertEqual(self.stub.userinfo_auth, ["Bearer tok-old"])


class AdminDriveUiTest(unittest.TestCase):
    """Drive tab 静态结构：精简后的纵向账号卡 + 折叠的高级项 + 手机紧凑样式。"""

    def test_drive_tab_layout(self):
        html = (ROOT / "harness" / "admin_ui.html").read_text(encoding="utf-8")
        drive = html.split("<!-- Drive")[1].split("<!-- 调度")[0]
        # Drive tab 里只有一个发起授权按钮（卡头的 #driveStartOauth）。
        buttons = re.findall(r"<button[^>]*>发起授权</button>", drive)
        self.assertEqual(len(buttons), 1, buttons)
        self.assertIn('id="driveStartOauth"', buttons[0])
        # Colab 账号 tab 的发起授权（#startOauth）是另一个 tab 的，不动它。
        self.assertIn('id="startOauth"', html)
        # 精简后保留的元素：账号列表 / 共享区 / 授权流程 / 折叠的高级项 / 同步卡。
        # OAuth client 输入与重复的删除入口已移除：默认 rclone 官方客户端，
        # 每卡头部直接有删除按钮。
        for element_id in (
            "driveAccounts",
            "driveSharedRows",
            "driveRefresh",
            "driveTest",
            "driveCryptRotate",
            "driveFinishRow",
            "driveRedirectUrl",
            "driveFinishOauth",
            "onedriveAccounts",
            "onedriveAuthStart",
            "onedriveTokenJson",
            "backupTarget",
            "backupRunOnce",
            "driveDataSummary",
            "driveDataRows",
            "driveSyncNow",
            "driveSyncDryRun",
        ):
            self.assertIn(f'id="{element_id}"', html, element_id)
        # 手填邮箱 / 单独打开授权按钮已移除：邮箱自动从 Google 获取。
        self.assertNotIn('id="driveAccount"', html)
        self.assertNotIn('id="driveOpenAuth"', html)
        self.assertNotIn("未记录邮箱", html)
        # 辅助说明折叠进 <details class="advanced">，不占首屏。
        self.assertGreaterEqual(drive.count('class="advanced"'), 3)
        # 每张卡默认单行，其余细节靠 data-drive-toggle 展开。
        self.assertIn("data-drive-toggle", html)
        # 每卡的单账号动作（测试 / 设主账号 / 删除，删除在卡头不必展开详情）。
        self.assertNotIn("driveAddAccount", html)
        self.assertNotIn("driveRevoke", html)
        self.assertNotIn("driveClientId", html)
        self.assertNotIn("driveClientSecret", html)
        for marker in ("data-drive-test", "data-drive-primary", "data-drive-delete"):
            self.assertIn(marker, html, marker)
        self.assertIn('data-tab="onedrive"', html)
        # 手机紧凑样式（360px 宽可用）与配额单位到 GiB/TiB。
        self.assertIn("@media (max-width: 480px)", html)
        mobile = html[html.index("@media (max-width: 480px)") :]
        mobile = mobile[: mobile.index("@media (prefers-reduced-motion")]
        self.assertIn("flex-wrap: nowrap", mobile)  # 卡片头保持单行
        self.assertIn("text-overflow: ellipsis", mobile)  # 长邮箱截断不换行
        self.assertIn(".account-card { padding: 8px 10px", mobile)  # 收紧卡片内边距
        self.assertIn('class="account-detail" hidden', html)  # 细节默认折叠
        self.assertIn("'GiB'", html)
        # 旧的状态表 #driveRows 已被账号卡片取代，不应残留。
        self.assertNotIn("driveRows", html)
        # 全页 id 不重复。
        ids = re.findall(r'id="([^"]+)"', html)
        self.assertEqual(len(ids), len(set(ids)), sorted({i for i in ids if ids.count(i) > 1}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
