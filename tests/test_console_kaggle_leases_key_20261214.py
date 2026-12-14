#!/usr/bin/env python3
"""控制台 Kaggle 区：租约分区/排序 + 账号凭据（添加/校验/0600/不回显/删除/禁用）。

全部离线：探针注入假实现，不碰真实 Kaggle 凭据与网络。
"""

from __future__ import annotations

import http.client
import json
import os
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import admin_pools as ap  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"
FAKE_KEY = "kaggle-key-do-not-echo-0123456789"


def card(lease_id, status, *, slot=0, remaining=None, started=1000, expires=0,
         updated=0, submitted=0, account="acct"):
    return {
        "id": lease_id, "provider": "kaggle", "account": account, "backend": f"kg-{lease_id}",
        "slot": slot, "status": status, "state": status, "remaining_s": remaining,
        "started": started, "submitted": submitted or started, "expires_at": expires,
        "updated": updated, "queue_latency_s": 12, "failure_reason": "",
    }


class LeaseSectionsTest(unittest.TestCase):
    """租约分区/排序/计数：当前在场首屏，历史折叠。"""

    def test_current_and_history_split_with_counts(self):
        rows = [
            card("a-lost-1", "lost", updated=900),
            card("a-stopped-1", "stopped", updated=950),
            card("a-active-1", "active", slot=1, remaining=100),
            card("a-active-2", "active", slot=2, remaining=9000),
            card("a-queued-1", "queued", slot=3, remaining=8600),
            card("a-warm-1", "warm", slot=4, remaining=9000),
            card("a-starting-1", "starting", slot=5, remaining=8000),
        ]
        out = ap.lease_sections(rows, now=1000)
        self.assertEqual(out["counts"]["current"], 5)
        self.assertEqual(out["counts"]["history"], 2)
        self.assertEqual(out["counts"]["active"], 2)
        self.assertEqual(out["counts"]["by_status"]["lost"], 1)
        self.assertEqual([c["id"] for c in out["current"]], [
            "a-active-2", "a-active-1", "a-warm-1", "a-starting-1", "a-queued-1",
        ])
        # 历史按最后更新倒序（最近的在前）。
        self.assertEqual([c["id"] for c in out["history"]], ["a-stopped-1", "a-lost-1"])

    def test_unknown_status_falls_back_to_expiry(self):
        out = ap.lease_sections([
            card("u-live", "probing", expires=5000),
            card("u-dead", "probing", expires=500),
            card("u-remaining", "", remaining=60),
        ], now=1000)
        current_ids = [c["id"] for c in out["current"]]
        self.assertIn("u-remaining", current_ids)
        self.assertIn("u-live", current_ids)  # 未过期的未知状态按在场兜底
        self.assertEqual([c["id"] for c in out["history"]], ["u-dead"])

    def test_history_does_not_leak_into_current(self):
        # 143 条历史（12-04 那批 lost/stopped）不应占首屏。
        rows = [card(f"h-{i}", "lost", updated=i) for i in range(87)]
        rows += [card(f"s-{i}", "stopped", updated=i) for i in range(51)]
        rows += [card(f"live-{i}", "active", slot=i, remaining=9 * 3600) for i in range(5)]
        out = ap.lease_sections(rows, now=1000)
        self.assertEqual(out["counts"]["current"], 5)
        self.assertEqual(out["counts"]["history"], 138)
        self.assertTrue(all(c["status"] == "active" for c in out["current"]))

    def test_build_card_exposes_slot_submitted_and_reason(self):
        rec = {
            "id": "L1", "account": "balsercamps", "slot": 3, "status": "lost",
            "created": 100, "pushed_at": 120, "started": 200, "updated": 900,
            "expires_at": 1000, "lost_reason": "kernel_error",
        }
        built = ap.build_card("kaggle", rec, {}, {"day": "", "accounts": {}},
                              ap.PoolPaths(), now=500)
        self.assertEqual(built["slot"], 3)
        self.assertEqual(built["submitted"], 100)
        self.assertEqual(built["pushed_at"], 120)
        self.assertEqual(built["updated"], 900)
        self.assertEqual(built["failure_reason"], "kernel_error")

    def test_snapshot_pool_adds_sections_without_changing_leases(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            paths = ap.PoolPaths(
                kaggle_state_file=str(base / "kg.json"),
                kaggle_accounts_file=str(base / "acct.json"),
                sentinel_marker_file=str(base / "marker.json"),
                token_dir=str(base / "tok"),
            )
            Path(paths.kaggle_state_file).write_text(json.dumps({"version": 1, "leases": {
                "b-old": {"id": "b-old", "account": "a", "status": "lost", "updated": 10},
                "a-active": {"id": "a-active", "account": "a", "status": "active",
                             "slot": 1, "expires_at": 9999, "started": 5},
            }}))
            snap = ap.snapshot_pool("kaggle", paths, now=1000)
            self.assertEqual([c["id"] for c in snap["leases"]], ["a-active", "b-old"])
            self.assertEqual([c["id"] for c in snap["current_leases"]], ["a-active"])
            self.assertEqual([c["id"] for c in snap["history_leases"]], ["b-old"])
            self.assertEqual(snap["lease_counts"]["current"], 1)


class KaggleAccountsTest(unittest.TestCase):
    """Kaggle 凭据：先校验后落盘、0600、列表/响应不回显、删除/禁用。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.paths = ap.PoolPaths(
            kaggle_accounts_file=str(self.base / "kg-accounts.json"),
            modelscope_sites_file=str(self.base / "ms-accounts.json"),
            kaggle_state_file=str(self.base / "kg-state.json"),
            token_dir=str(self.base / "tokens"),
        )
        self.probe_calls = []

        def probe(provider, entry):
            self.probe_calls.append((provider, entry["slug"], entry["username"]))
            return (entry["token"] != "bad-key-000000", "fake")

        self.probe = probe

    def tearDown(self):
        self._tmp.cleanup()

    def accounts_doc(self):
        return json.loads(Path(self.paths.kaggle_accounts_file).read_text())

    def token_files(self):
        d = Path(self.paths.token_dir)
        return sorted(d.iterdir()) if d.exists() else []

    def test_add_username_and_key_writes_0600_and_no_echo(self):
        res = ap.add_kaggle_account(
            {"username": "Alice.K", "key": FAKE_KEY, "slug": "alice"},
            self.paths, probe=self.probe,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["slug"], "alice")
        self.assertEqual(res["username"], "Alice.K")
        blob = json.dumps(res)
        self.assertNotIn(FAKE_KEY, blob)
        files = self.token_files()
        self.assertEqual(len(files), 1)
        mode = stat.S_IMODE(files[0].stat().st_mode)
        self.assertEqual(mode, 0o600)
        self.assertEqual(stat.S_IMODE(files[0].parent.stat().st_mode), 0o700)
        self.assertEqual(files[0].read_text().strip(), FAKE_KEY)
        doc_text = Path(self.paths.kaggle_accounts_file).read_text()
        self.assertNotIn(FAKE_KEY, doc_text)
        row = self.accounts_doc()["accounts"][0]
        self.assertEqual(row["username"], "Alice.K")
        self.assertEqual(row["token_file"], str(files[0]))
        self.assertTrue(row["enabled"])

    def test_add_from_kaggle_json_string_derives_slug(self):
        payload = json.dumps({"username": "bob_99", "key": FAKE_KEY})
        res = ap.add_kaggle_account({"kaggle_json": payload}, self.paths, probe=self.probe)
        self.assertTrue(res["ok"])
        self.assertEqual(res["slug"], "bob_99")
        self.assertEqual(res["username"], "bob_99")
        self.assertNotIn(FAKE_KEY, json.dumps(res))

    def test_probe_failure_writes_nothing(self):
        res = ap.add_kaggle_account(
            {"username": "carol", "key": "bad-key-000000"}, self.paths, probe=self.probe,
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["error_code"], "probe_failed")
        self.assertFalse(Path(self.paths.kaggle_accounts_file).exists())
        self.assertEqual(self.token_files(), [])
        self.assertEqual(self.probe_calls, [("kaggle", "carol", "carol")])

    def test_invalid_payload_rejected_before_probe(self):
        for entry, code in [
            ({"username": "x", "key": "short"}, "bad_key"),
            ({"key": FAKE_KEY}, "bad_username"),
            ({"username": "x", "kaggle_json": "{not json"}, "bad_kaggle_json"),
            ({"username": "x", "key": FAKE_KEY, "slug": "BAD SLUG"}, "bad_slug"),
        ]:
            with self.assertRaises(ap.PoolError) as ctx:
                ap.add_kaggle_account(entry, self.paths, probe=self.probe)
            self.assertEqual(ctx.exception.error_code, code)
        self.assertEqual(self.probe_calls, [])

    def test_list_shows_username_and_status_only(self):
        ap.add_kaggle_account({"username": "alice", "key": FAKE_KEY}, self.paths, probe=self.probe)
        rows = ap.load_pool_accounts("kaggle", self.paths)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["username"], "alice")
        self.assertEqual(rows[0]["status_text"], "可用")
        self.assertTrue(rows[0]["credential_ok"])
        self.assertNotIn("key", {k for k in rows[0] if k != "credential_ok"})
        self.assertNotIn(FAKE_KEY, json.dumps(rows))
        ap.set_pool_account_enabled("kaggle", "alice", False, self.paths)
        self.assertEqual(ap.load_pool_accounts("kaggle", self.paths)[0]["status_text"], "已禁用")

    def test_toggle_and_delete(self):
        ap.add_kaggle_account({"username": "alice", "key": FAKE_KEY}, self.paths, probe=self.probe)
        out = ap.set_pool_account_enabled("kaggle", "alice", False, self.paths)
        self.assertEqual(out, {"slug": "alice", "enabled": False})
        self.assertFalse(self.accounts_doc()["accounts"][0]["enabled"])
        files = self.token_files()
        self.assertEqual(len(files), 1)  # 禁用不动凭据文件
        out = ap.delete_pool_account("kaggle", "alice", self.paths)
        self.assertTrue(out["deleted"])
        self.assertTrue(out["token_file_removed"])
        self.assertEqual(self.accounts_doc()["accounts"], [])
        self.assertEqual(self.token_files(), [])

    def test_delete_does_not_remove_files_outside_whitelist(self):
        outside = self.base / "outside-key"
        outside.write_text(FAKE_KEY)
        os.chmod(outside, 0o600)
        Path(self.paths.kaggle_accounts_file).write_text(json.dumps({"accounts": [
            {"slug": "x", "username": "x", "token_file": str(outside), "enabled": True}
        ]}))
        out = ap.delete_pool_account("kaggle", "x", self.paths)
        self.assertFalse(out["token_file_removed"])
        self.assertTrue(outside.exists())

    def test_delete_does_not_follow_symlink(self):
        real = self.base / "real-key"
        real.write_text(FAKE_KEY)
        link = Path(self.paths.token_dir) / "kaggle-x.token"
        Path(self.paths.token_dir).mkdir(parents=True)
        link.symlink_to(real)
        Path(self.paths.kaggle_accounts_file).write_text(json.dumps({"accounts": [
            {"slug": "x", "username": "x", "token_file": str(link), "enabled": True}
        ]}))
        out = ap.delete_pool_account("kaggle", "x", self.paths)
        self.assertFalse(out["token_file_removed"])
        self.assertTrue(real.exists())

    def test_delete_and_toggle_unknown_account_404(self):
        for fn in (lambda: ap.delete_pool_account("kaggle", "nope", self.paths),
                   lambda: ap.set_pool_account_enabled("kaggle", "nope", True, self.paths)):
            with self.assertRaises(ap.PoolError) as ctx:
                fn()
            self.assertEqual(ctx.exception.status, 404)

    def test_test_endpoint_uses_stored_credential_and_reports_only_status(self):
        ap.add_kaggle_account({"username": "alice", "key": FAKE_KEY}, self.paths, probe=self.probe)
        out = ap.test_pool_account("kaggle", "alice", self.paths, probe=self.probe)
        self.assertTrue(out["ok"])
        self.assertNotIn(FAKE_KEY, json.dumps(out))
        # 凭据文件丢了：报缺凭据，不报值。
        for f in self.token_files():
            f.unlink()
        out = ap.test_pool_account("kaggle", "alice", self.paths, probe=self.probe)
        self.assertFalse(out["ok"])
        self.assertEqual(out["error_code"], "missing_credential")


class KaggleConsoleRoutesTest(unittest.TestCase):
    """HTTP 面：添加/列表/禁用/删除；响应与列表都不回显 key。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=self.base / "vault.json", key_path=self.base / "master.key")
        self.store = sch.StateStore(self.base / "state.json")
        self.store.upsert(sch.Account(slug="primary", email="p@x"))
        self.uploads = upload_store.UploadStore(self.base / "uploads")
        self.paths = ap.PoolPaths(
            kaggle_state_file=str(self.base / "kg-state.json"),
            modelscope_state_file=str(self.base / "ms-state.json"),
            kaggle_budget_file=str(self.base / "kg-budget.json"),
            modelscope_budget_file=str(self.base / "ms-budget.json"),
            survival_state_file=str(self.base / "colab-lease.json"),
            kaggle_accounts_file=str(self.base / "kg-accounts.json"),
            modelscope_sites_file=str(self.base / "ms-accounts.json"),
            sentinel_marker_file=str(self.base / "marker.json"),
            survival_log_file=str(self.base / "survival.jsonl"),
            token_dir=str(self.base / "tokens"),
            provider_status_dir=str(self.base / "provider-status"),
        )
        Path(self.paths.kaggle_state_file).write_text(json.dumps({"version": 1, "leases": {
            "live-1": {"id": "live-1", "account": "alice", "slot": 1, "status": "active",
                       "started": 100, "created": 90, "expires_at": int(9e12)},
            "old-1": {"id": "old-1", "account": "alice", "status": "lost",
                      "updated": 10, "lost_reason": "kernel_error"},
        }}))
        self.probe_calls = []

        def probe(provider, entry):
            self.probe_calls.append((provider, entry["slug"]))
            return (entry["token"] != "bad-key-000000", "fake")

        self.app = aa.App(
            vault=self.vault, store=self.store, uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0, job_timeout=30, cpu_timeout=5,
            cpu_work_root=self.base / "work",
            pools_paths=self.paths,
            pool_probe=probe,
        )
        self.audit_path = self.base / "audit.jsonl"
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.audit_path
        self.app.auth.set_password(PASSWORD)
        self.httpd = aa.make_server("127.0.0.1", 0, self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = None

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def req(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = {"Content-Type": "application/json", aa.CSRF_HEADER: "1"}
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        set_cookie = resp.getheader("Set-Cookie")
        if set_cookie and set_cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = set_cookie.split(";")[0]
        conn.close()
        return resp.status, json.loads(data or b"{}")

    def login(self):
        code, body = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, body)

    def test_requires_auth(self):
        for method, path in [
            ("POST", "/api/pools/kaggle/accounts"),
            ("POST", "/api/pools/kaggle/accounts/alice/toggle"),
            ("POST", "/api/pools/kaggle/accounts/alice/test"),
            ("DELETE", "/api/pools/kaggle/accounts/alice"),
        ]:
            code, _ = self.req(method, path, {} if method == "POST" else None)
            self.assertEqual(code, 401, (method, path))

    def test_add_list_disable_delete_flow(self):
        self.login()
        code, body = self.req("POST", "/api/pools/kaggle/accounts",
                              {"username": "alice", "key": FAKE_KEY})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])
        self.assertNotIn(FAKE_KEY, json.dumps(body))

        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertEqual(code, 200)
        self.assertEqual([a["username"] for a in snap["accounts"]], ["alice"])
        self.assertEqual(snap["accounts"][0]["status_text"], "可用")
        self.assertNotIn(FAKE_KEY, json.dumps(snap))
        # 首屏只给 current；历史单独折叠。
        self.assertEqual([c["id"] for c in snap["current_leases"]], ["live-1"])
        self.assertEqual([c["id"] for c in snap["history_leases"]], ["old-1"])

        code, agg = self.req("GET", "/api/pools")
        self.assertEqual(agg["account_providers"], ["kaggle"])
        kg = next(p for p in agg["providers"] if p["provider"] == "kaggle")
        self.assertEqual([c["id"] for c in kg["current_leases"]], ["live-1"])
        self.assertEqual(kg["lease_counts"]["history"], 1)

        code, body = self.req("POST", "/api/pools/kaggle/accounts/alice/test", {})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])

        code, body = self.req("POST", "/api/pools/kaggle/accounts/alice/toggle", {"enabled": False})
        self.assertEqual(code, 200, body)
        self.assertFalse(body["enabled"])
        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertEqual(snap["accounts"][0]["status_text"], "已禁用")

        code, body = self.req("DELETE", "/api/pools/kaggle/accounts/alice")
        self.assertEqual(code, 200, body)
        self.assertTrue(body["token_file_removed"])
        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertEqual(snap["accounts"], [])

    def test_add_invalid_returns_422_without_secret(self):
        self.login()
        code, body = self.req("POST", "/api/pools/kaggle/accounts",
                              {"username": "alice", "key": "bad-key-000000"})
        self.assertEqual(code, 422, body)
        self.assertFalse(body["ok"])
        self.assertEqual(body["error_code"], "probe_failed")
        self.assertNotIn("bad-key-000000", json.dumps(body))
        self.assertFalse(Path(self.paths.kaggle_accounts_file).exists())

    def test_non_managed_provider_rejected(self):
        self.login()
        code, body = self.req("GET", "/api/pools/modelscope/accounts")
        self.assertEqual(code, 400, body)
        self.assertEqual(body["error_code"], "bad_provider")

    def test_add_from_kaggle_json_over_http(self):
        self.login()
        payload = json.dumps({"username": "bob", "key": FAKE_KEY})
        code, body = self.req("POST", "/api/pools/kaggle/accounts", {"kaggle_json": payload})
        self.assertEqual(code, 200, body)
        self.assertEqual(body["slug"], "bob")

    def test_audit_never_contains_key(self):
        self.login()
        self.req("POST", "/api/pools/kaggle/accounts", {"username": "alice", "key": FAKE_KEY})
        self.req("POST", "/api/pools/kaggle/accounts/alice/toggle", {"enabled": False})
        self.req("DELETE", "/api/pools/kaggle/accounts/alice")
        text = self.audit_path.read_text()
        self.assertNotIn(FAKE_KEY, text)
        for event in ("pool_account_add", "pool_account_toggle", "pool_account_delete"):
            self.assertIn(event, text)

    def test_ui_static_hooks_present(self):
        ui = (ROOT / "harness" / "admin_ui.html").read_text()
        for hook in ("id=\"credList\"", "id=\"credAddBtn\"", "id=\"credFile\"",
                     "function renderCredentialAccounts(", "function addCredentialAccount(",
                     "function credentialAction(", "current_leases", "history_leases"):
            self.assertIn(hook, ui)


class UiConsoleCredsHarnessTest(unittest.TestCase):
    """真跑抽取出来的渲染/添加/删除函数（node 可用时）：首屏分区 + 凭据不回显。"""

    def test_node_harness_behaviour(self):
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node:
            self.skipTest("node 不可用，跳过 JS 行为证据（静态断言已覆盖）")
        harness = Path(__file__).resolve().parent / "ui_harness_console_creds.mjs"
        proc = subprocess.run([node, str(harness)], capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("UI_CONSOLE_CREDS_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
