#!/usr/bin/env python3
"""Drive 授权客户端一致性 / 删号全链路 / OneDrive 并列远端。

全部离线：rclone 用注入的假 runner，Microsoft/Google token 用假 flow 或直接
注入 rclone authorize 返回的 JSON。不碰真实 vault / rclone.conf / 远端。
"""

from __future__ import annotations

import configparser
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(ROOT / "tests"))

import admin_app as aa  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402
import vault_backup as vb  # noqa: E402
from test_admin_drive import FakeRclone  # noqa: E402

PASSWORD = "test-password-123"
SUSPENDED_CLIENT_ID = "329602659191-abcdef.apps.googleusercontent.com"
TOKEN = {
    "access_token": "ACCESS",
    "token_type": "Bearer",
    "refresh_token": "REFRESH",
    "expiry": "2030-01-01T00:00:00.000000Z",
}


def _drive_payload(slug: str, *, suspended: bool = True) -> dict:
    return {
        "client_id": SUSPENDED_CLIENT_ID if suspended else vb.RCLONE_OFFICIAL_CLIENT_ID,
        "client_secret": "OLD-CLIENT-SECRET",
        "access_token": f"acc-{slug}",
        "refresh_token": f"ref-{slug}",
        "expiry": TOKEN["expiry"],
        "scope": "drive.file",
        "account": f"{slug}@example.com",
    }


class _AppCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = cred.Vault.init(self.base / "vault.json", self.base / "master.key")
        self.store = sch.StateStore(self.base / "state.json")
        self.config = self.base / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self.fake = FakeRclone()
        self.data_dir = self.base / "biz"
        self.data_dir.mkdir()
        (self.data_dir / "rows.jsonl").write_text("a\nb\n")
        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0},
            probe=lambda token: {"verdict": "AUTH_OK", "reason": "x", "entries": 0},
            min_interval_s=0.0,
            log_dir=self.base / "logs",
            job_log_dir=self.base / "logs" / "jobs",
            drive_rclone_bin="rclone",
            drive_rclone_config=self.config,
            rclone_runner=self.fake,
            drive_data_dir=self.data_dir,
            drive_sync_state_path=self.base / "drive-sync.json",
            drive_quota_cache_path=self.base / "quota-cache.json",
            drive_backup_state_path=self.base / "backup-state.json",
        )
        self.app.auth.set_password(PASSWORD)
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.base / "audit.jsonl"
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

    def req(self, method: str, path: str, body: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {"Content-Type": "application/json", aa.CSRF_HEADER: "1"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        conn.request(method, path, json.dumps(body).encode() if body is not None else None, headers)
        resp = conn.getresponse()
        raw = resp.read().decode()
        cookie = resp.getheader("Set-Cookie")
        if cookie and cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = cookie.split(";")[0]
        conn.close()
        return resp.status, json.loads(raw)

    def login(self) -> None:
        code, data = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, data)

    def sections(self) -> configparser.RawConfigParser:
        cp = configparser.RawConfigParser()
        cp.read(self.config)
        return cp

    def seed_drive(self, *slugs: str) -> None:
        for slug in slugs:
            self.vault.put(
                f"drive/oauth/{slug}",
                _drive_payload(slug),
                {"source": "test", "account": f"{slug}@example.com"},
            )
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        vb.set_drive_primary(self.vault, slugs[0])

    def seed_onedrive(self, slug: str = "o1") -> None:
        self.vault.put(
            vb.ONEDRIVE_ACCOUNT_PREFIX + slug,
            {**TOKEN, "account": "one@example.com", "scope": vb.ONEDRIVE_DEFAULT_SCOPE,
             "drive_type": "personal"},
            {"source": "test", "account": "one@example.com"},
        )
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})


class DriveDeleteEndToEndTest(_AppCase):
    def test_delete_account_removes_vault_conf_and_list_immediately(self):
        self.seed_drive("a", "b", "c")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        self.app._drive_cache_store_quota("b", {"used": 1, "total": 2, "free": 1}, None)
        self.login()

        cp = self.sections()
        self.assertIn("gdrive-b", cp.sections())
        code, data = self.req("POST", "/api/drive/accounts/delete", {"slug": "b"})
        self.assertEqual(code, 200, data)
        self.assertTrue(data["deleted"])

        self.assertNotIn("drive/oauth/b", self.vault.names())
        cp = self.sections()
        for section in ("gdrive-b", "colab-lab-backup-b"):
            self.assertNotIn(section, cp.sections())
        self.assertIn("gdrive-a", cp.sections())

        # 前端刷新拿到的列表立刻没有该账号；再次刷新也不会「复活」。
        for _ in range(2):
            code, status = self.req("GET", "/api/drive/status")
            self.assertEqual(code, 200, status)
            self.assertEqual([a["slug"] for a in status["accounts"]], ["a", "c"])
            self.assertNotIn("b", [a["slug"] for a in status["accounts"]])
        self.assertNotIn("b", self.app._drive_cache()["accounts"])

    def test_deleting_last_account_clears_gdrive_sections(self):
        self.seed_drive("only")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/delete", {"slug": "only"})
        self.assertEqual(code, 200, data)
        cp = self.sections()
        self.assertFalse(any(name.startswith("gdrive") for name in cp.sections()))
        # 配置已存在时，备份流程的 ensure 不会把旧凭证带回来。
        vb.ensure_rclone_config(self.vault.path, self.config)
        self.assertFalse(any(name.startswith("gdrive") for name in self.sections().sections()))
        _, status = self.req("GET", "/api/drive/status")
        self.assertFalse(status["has_oauth"])
        self.assertEqual(status["accounts"], [])

    def test_delete_unknown_account_is_404_without_changing_conf(self):
        self.seed_drive("a")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        before = self.config.read_bytes()
        self.login()
        code, data = self.req("POST", "/api/drive/accounts/delete", {"slug": "nope"})
        self.assertEqual(code, 404, data)
        self.assertEqual(self.config.read_bytes(), before)


class RcloneClientConsistencyTest(_AppCase):
    def test_suspended_client_is_stripped_from_vault_and_conf(self):
        self.seed_drive("old")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        payload = vb.get_drive_oauth(self.vault, "old")
        self.assertNotIn("client_id", payload)
        self.assertNotIn("client_secret", payload)
        text = self.config.read_text()
        self.assertNotIn(SUSPENDED_CLIENT_ID, text)
        self.assertNotIn("client_secret", text)
        self.assertIn("type = drive", text)

    def test_official_client_needs_no_secret_in_conf(self):
        self.vault.put(
            "drive/oauth/new",
            {**TOKEN, "client_id": vb.RCLONE_OFFICIAL_CLIENT_ID, "account": "new@example.com"},
        )
        self.vault.put("drive/crypt", {"password": "p1", "password2": "p2"})
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        cp = self.sections()
        self.assertNotIn("client_id", cp["gdrive-new"])
        self.assertNotIn("client_secret", cp["gdrive-new"])
        self.assertEqual(json.loads(cp["gdrive-new"]["token"])["refresh_token"], "REFRESH")

    def test_oauth_start_and_finish_use_same_official_client(self):
        self.login()
        code, started = self.req("POST", "/api/drive/oauth/start", {})
        self.assertEqual(code, 200, started)
        self.assertIn(vb.RCLONE_OFFICIAL_CLIENT_ID, started["auth_url"])
        self.assertNotIn(aa.DRIVE_CLIENT_SECRET_ENV, started["auth_url"])

        class _Creds:
            token = "fresh-access"
            refresh_token = "fresh-refresh"
            expiry = datetime.now(UTC) + timedelta(hours=1)

        class _Flow:
            credentials = _Creds()

            def __init__(self) -> None:
                self.redirect_uri = ""

            @classmethod
            def from_client_config(cls, config, scopes):
                cls.config = config
                return cls()

            def fetch_token(self, authorization_response=None, code_verifier=None):
                return None

        self.app._drive_userinfo_fn = lambda token: "fresh@example.com"
        with mock.patch("google_auth_oauthlib.flow.InstalledAppFlow", _Flow):
            code, finished = self.req(
                "POST",
                "/api/drive/oauth/finish",
                {"redirect_url": f"http://localhost:8765/?code=x&state={started['state']}"},
            )
        self.assertEqual(code, 200, finished)
        self.assertEqual(_Flow.config["installed"]["client_id"], vb.RCLONE_OFFICIAL_CLIENT_ID)
        payload = vb.get_drive_oauth(self.vault, finished["slug"])
        self.assertEqual(payload["access_token"], "fresh-access")
        self.assertNotIn("client_id", payload)
        self.assertNotIn("client_secret", payload)
        cp = self.sections()
        self.assertNotIn("client_secret", cp["gdrive"])
        self.assertEqual(json.loads(cp["gdrive"]["token"])["access_token"], "fresh-access")


    def test_drive_oauth_state_survives_restart(self):
        """start 后 state 落盘；内存清空（模拟重启）后 load 能恢复，finish 仍能走通。"""
        self.login()
        code, started = self.req("POST", "/api/drive/oauth/start", {})
        self.assertEqual(code, 200, started)
        state = started["state"]
        # state 已落盘，且文件 0600
        p = self.base / "oauth-states.json"
        self.assertTrue(p.exists(), "oauth-states.json not written")
        self.assertEqual(oct(p.stat().st_mode & 0o777), "0o600")
        saved = json.loads(p.read_text())
        self.assertIn(state, saved.get("drive", {}))
        # 模拟重启：清空内存，再 load
        self.app._drive_oauth_states.clear()
        self.app._oauth_states_load()
        self.assertIn(state, self.app._drive_oauth_states)

        class _Creds:
            token = "fresh-access"
            refresh_token = "fresh-refresh"
            expiry = datetime.now(UTC) + timedelta(hours=1)

        class _Flow:
            credentials = _Creds()

            def __init__(self) -> None:
                self.redirect_uri = ""

            @classmethod
            def from_client_config(cls, config, scopes):
                return cls()

            def fetch_token(self, authorization_response=None, code_verifier=None):
                return None

        self.app._drive_userinfo_fn = lambda token: "fresh@example.com"
        with mock.patch("google_auth_oauthlib.flow.InstalledAppFlow", _Flow):
            code, finished = self.req(
                "POST",
                "/api/drive/oauth/finish",
                {"redirect_url": f"http://localhost:8765/?code=x&state={state}"},
            )
        self.assertEqual(code, 200, finished)


class OneDriveTest(_AppCase):
    def test_remote_sections_are_generated_alongside_drive(self):
        self.seed_drive("d1")
        self.seed_onedrive("o1")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        cp = self.sections()
        for section in (
            "gdrive-d1", "colab-lab-backup-d1", "onedrive-o1", "onedrive",
            "colab-lab-backup-onedrive",
        ):
            self.assertIn(section, cp.sections(), section)
        self.assertEqual(cp["onedrive"]["type"], "onedrive")
        self.assertEqual(cp["colab-lab-backup-onedrive"]["remote"], "onedrive:colab-lab-backup")
        self.assertNotIn("client_secret", cp["onedrive"])
        self.assertEqual(json.loads(cp["onedrive"]["token"])["refresh_token"], "REFRESH")
        names = vb.materialize_rclone(config_path=self.config, vault=self.vault)["sections"]
        self.assertIn("onedrive-o1", names)
        self.assertIn("gdrive-d1", names)

    def test_onedrive_token_storage_is_independent_of_drive(self):
        self.seed_drive("d1")
        self.seed_onedrive("o1")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        self.assertTrue(vb.delete_drive_account(self.vault, "d1"))
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        self.assertIn("onedrive/oauth/o1", self.vault.names())
        self.assertIn("onedrive", self.sections().sections())
        self.assertNotIn("gdrive", self.sections().sections())
        self.assertTrue(vb.delete_onedrive_account(self.vault, "o1"))
        self.assertNotIn("drive/oauth/d1", self.vault.names())

    def test_target_switch_defaults_to_gdrive_and_can_run_once_on_onedrive(self):
        self.seed_drive("d1")
        self.seed_onedrive("o1")
        vb.materialize_rclone(config_path=self.config, vault=self.vault)
        self.login()

        _, status = self.req("GET", "/api/drive/status")
        self.assertEqual(status["backup_target"]["provider"], "gdrive")
        code, denied = self.req("POST", "/api/backup/target", {"provider": "onedrive2"})
        self.assertEqual(code, 400, denied)

        code, switched = self.req("POST", "/api/backup/target", {"provider": "onedrive"})
        self.assertEqual(code, 200, switched)
        target = vb.get_backup_target(self.vault)
        self.assertEqual(target["data_remote"], vb.ONEDRIVE_DATA_REMOTE)
        self.assertEqual(target["backup_remote"], vb.ONEDRIVE_BACKUP_REMOTE)

        _, quota = self.req("POST", "/api/onedrive/test", {"slug": "o1"})
        self.assertTrue(quota["ok"])
        code, result = self.req("POST", "/api/backup/run-once", {})
        self.assertEqual(code, 200, result)
        self.assertEqual(result["target"]["provider"], "onedrive")
        self.assertTrue(result["capacity"]["ok"])
        self.assertEqual(result["status"], "ok")

        code, reverted = self.req("POST", "/api/backup/target", {"provider": "gdrive"})
        self.assertEqual(code, 200, reverted)
        self.assertEqual(vb.get_backup_target(self.vault)["provider"], "gdrive")

    def test_capacity_estimate_rejects_personal_over_5gib(self):
        quota = {"total": 5 * 1024**3, "used": 5 * 1024**3, "free": 0}
        estimate = vb.estimate_backup_bytes(self.vault.path, self.data_dir)
        self.assertGreater(estimate["data_bytes"], 0)
        plan = vb.check_capacity(quota, estimate["required_bytes"])
        self.assertTrue(plan["personal"])
        self.assertFalse(plan["ok"])
        self.assertIn("5 GiB", plan["message"])

        big = {"total": 1024 * 1024**3, "used": 10 * 1024**3, "free": 1014 * 1024**3}
        self.assertTrue(vb.check_capacity(big, 2 * 1024**3)["ok"])

        # 上限触发时备份端点直接拒绝，不调用 drive_scheduler。
        self.seed_onedrive()
        self.login()
        self.req("POST", "/api/backup/target", {"provider": "onedrive"})
        self.app._onedrive_cache_store_quota(
            "o1", quota, None
        )
        with mock.patch("drive_scheduler.sync_once") as sync:
            code, result = self.req("POST", "/api/backup/run-once", {})
        self.assertEqual(code, 200, result)
        self.assertEqual(result["status"], "capacity_alert")
        sync.assert_not_called()

    def test_onedrive_browser_oauth_uses_microsoft_endpoints_and_pkce(self):
        self.login()
        with mock.patch.dict(os.environ, {"COLAB_LAB_ONEDRIVE_CLIENT_ID": "my-ms-app-id"}):
            code, started = self.req("POST", "/api/onedrive/oauth/start", {})
        self.assertEqual(code, 200, started)
        self.assertEqual(started["mode"], "browser")
        self.assertIn("login.microsoftonline.com", started["auth_url"])
        self.assertIn("my-ms-app-id", started["auth_url"])
        self.assertIn("code_challenge", started["auth_url"])
        self.assertNotIn("client_secret", started["auth_url"])
        info = self.app._onedrive_oauth_states[started["state"]]
        self.assertEqual(info["client_id"], "my-ms-app-id")
        self.assertTrue(info["verifier"])

    def test_onedrive_authorize_token_json_creates_account_and_conf(self):
        self.login()
        code, started = self.req("POST", "/api/onedrive/oauth/start", {})
        self.assertEqual(code, 200, started)
        self.assertEqual(started["mode"], "rclone")
        self.assertEqual(started["command"], "rclone authorize onedrive")
        code, saved = self.req(
            "POST",
            "/api/onedrive/oauth/finish",
            {
                "token_json": json.dumps(TOKEN),
                "account": "one@example.com",
                "drive_type": "personal",
            },
        )
        self.assertEqual(code, 200, saved)
        self.assertEqual(saved["slug"], "one")
        record = vb.get_onedrive_oauth(self.vault, "one")
        self.assertEqual(record["refresh_token"], "REFRESH")
        self.assertEqual(record["drive_type"], "personal")
        self.assertIn("onedrive-one", self.sections().sections())
        _, status = self.req("GET", "/api/onedrive/status")
        self.assertEqual(status["accounts"][0]["email"], "one@example.com")
        self.assertTrue(status["accounts"][0]["has_oauth"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
