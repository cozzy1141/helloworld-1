#!/usr/bin/env python3
"""Drive 管理页面后端测试：status / test / crypt rotate / revoke / oauth start 错误路径。

rclone 全部用注入的 FakeRclone；OAuth start 只生成授权 URL，不联网。
"""

from __future__ import annotations

import configparser
import http.client
import json
import os
import re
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
            self.assertEqual(entry["quota"]["total"], 15 * 1024**3)
            self.assertFalse(entry["token_expired"])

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


class AdminDriveUiTest(unittest.TestCase):
    """Drive tab 静态结构：多账号纵向列表 + 全 tab 只有一个“发起授权”按钮。"""

    def test_drive_tab_layout(self):
        html = (ROOT / "harness" / "admin_ui.html").read_text(encoding="utf-8")
        drive = html.split("<!-- Drive")[1].split("<!-- 调度")[0]
        # Drive tab 里只有一个发起授权按钮（卡头的 #driveStartOauth）。
        buttons = re.findall(r"<button[^>]*>发起授权</button>", drive)
        self.assertEqual(len(buttons), 1, buttons)
        self.assertIn('id="driveStartOauth"', buttons[0])
        # Colab 账号 tab 的发起授权（#startOauth）是另一个 tab 的，不动它。
        self.assertIn('id="startOauth"', html)
        # 多账号列表容器 + 共享区 + 授权流程元素都在。
        for element_id in (
            "driveAccounts",
            "driveSharedRows",
            "driveRefresh",
            "driveAddAccount",
            "driveTest",
            "driveRevoke",
            "driveOpenAuth",
            "driveFinishRow",
            "driveClientId",
            "driveClientSecret",
            "driveAccount",
        ):
            self.assertIn(f'id="{element_id}"', html, element_id)
        # 添加账号入口 + 每卡的单账号动作（测试 / 设主账号 / 删除）。
        self.assertIn("添加账号", drive)
        for marker in ("data-drive-test", "data-drive-primary", "data-drive-delete"):
            self.assertIn(marker, html, marker)
        # 旧的状态表 #driveRows 已被账号卡片取代，不应残留。
        self.assertNotIn("driveRows", html)
        # 全页 id 不重复。
        ids = re.findall(r'id="([^"]+)"', html)
        self.assertEqual(len(ids), len(set(ids)), sorted({i for i in ids if ids.count(i) > 1}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
