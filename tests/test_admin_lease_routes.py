#!/usr/bin/env python3
"""执行端租约的 HTTP 接口与二进制下载测试（离线、假 runtime）。"""

from __future__ import annotations

import http.client
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import cred  # noqa: E402
import executor_lease as el  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"
RELAY_TOKEN = "relay-shared-secret-for-admin-test"
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_NODE__ 22.23.4\n"
    "__BRIDGE_PI__ 1.8.0\n"
    "__BRIDGE_STATE__ cached\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)


class FakeRuntime:
    def __init__(self):
        self.allocate_calls = []
        self.unassigns = []
        self.keepalives = []
        self.execs = []
        self.endpoint = "m-s-test"

    def allocate(self, token, accelerator, notebook_hash=None):
        self.allocate_calls.append((token, accelerator, notebook_hash))
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": "proxy-token",
        }

    def start_keepalive(self, token, endpoint):
        ev = threading.Event()
        self.keepalives.append(ev)
        return ev

    def create_session(self, proxy_url, proxy_token):
        return "kernel-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        if "__BRIDGE_PROBE__" in code:
            return (
                'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true}\n'
                '__BRIDGE_PI_PROBE__ {"ok": true, "missing": false, "version": "1.8.0", '
                '"expected": "1.8.0", "warning": "", "repair_attempted": false, '
                '"repair": "", "repair_ok": false}\n'
            ), "", 0
        if "__BRIDGE_KILLED__" in code:
            return "__BRIDGE_KILLED__ 1\n", "", 0
        self.execs.append(code)
        return OK_STDOUT, "", 0

    def unassign(self, token, endpoint):
        self.unassigns.append((token, endpoint))


class AdminLeaseRoutesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.store.upsert(sch.Account(slug="primary", email="p@x"))
        self.uploads = upload_store.UploadStore(base / "uploads")
        self.bridge = base / "bridge"
        self.bridge.write_bytes(b"#!/bin/sh\necho bridge\n")
        self.rt = FakeRuntime()
        # create() 预检源头凭据：临时根下造一份假凭据，不碰真实文件。
        cred_dir = base / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        (cred_dir / "git-credentials").write_text(
            "https://sentinel-user:sentinel-pass@github.com\n"
        )
        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0,
            job_timeout=30,
            cpu_timeout=5,
            cpu_work_root=base / "work",
            bridge_bin=str(self.bridge),
            bridge_url="https://example.invalid/dl/bridge/" + el.sha256_file(self.bridge),
            lease_manager=el.LeaseManager(
                self.store,
                token_for=lambda slug: f"token-{slug}",
                relay_token=RELAY_TOKEN,
                config=el.LeaseConfig(
                    bridge_path=str(self.bridge),
                    bridge_url="",
                    bridge_sha256=el.sha256_file(self.bridge),
                    ttl_s=3600,
                    monitor_interval_s=0.02,
                    # create() 预检源头凭据：指到临时根并造假凭据，不碰真实文件。
                    workspace_src_root=str(base),
                ),
                allocate=self.rt.allocate,
                start_keepalive=self.rt.start_keepalive,
                create_session=self.rt.create_session,
                execute_code=self.rt.execute_code,
                unassign=self.rt.unassign,
            ),
        )
        self.sha = el.sha256_file(self.bridge)
        self.audit_path = base / "audit.jsonl"
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.audit_path
        self.app.auth.set_password(PASSWORD)
        self.httpd = aa.make_server("127.0.0.1", 0, self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.app.start_worker()
        self.cookie: str | None = None

    def tearDown(self):
        self.app.stop_worker()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def req(self, method, path, body=None, csrf=True, raw=False):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = {"Content-Type": "application/json"}
        if csrf:
            hdrs[aa.CSRF_HEADER] = "1"
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        set_cookie = resp.getheader("Set-Cookie")
        if set_cookie and set_cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = set_cookie.split(";")[0]
        headers = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        if raw:
            return resp.status, headers, data
        return resp.status, json.loads(data or b"{}")

    def login(self):
        code, body = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, body)

    def wait_status(self, lease_id, status, timeout=5.0):
        deadline = time.time() + timeout
        rec = None
        while time.time() < deadline:
            code, rec = self.req("GET", f"/api/leases/{lease_id}")
            if code == 200 and rec.get("status") == status:
                return rec
            time.sleep(0.02)
        self.fail(f"租约 {lease_id} 没有进入 {status}：{rec}")

    # —— 租约接口 ——

    def test_lease_requires_login(self):
        code, body = self.req("GET", "/api/leases", csrf=False)
        self.assertEqual(code, 401)
        self.assertEqual(body["error_code"], "unauthenticated")

    def test_create_list_get_stop(self):
        self.login()
        code, rec = self.req("POST", "/api/leases", {"account": "primary"})
        self.assertEqual(code, 202, rec)
        self.assertIn(rec["status"], (el.LEASE_STARTING, el.LEASE_ACTIVE))
        self.assertEqual(rec["accelerator"], "CPU")
        rec = self.wait_status(rec["id"], el.LEASE_ACTIVE)
        self.assertEqual(rec["account"], "primary")
        self.assertEqual(
            self.rt.allocate_calls[0][:2], ("token-primary", ""), "必须用 CPU：accelerator=''"
        )
        self.assertEqual(self.rt.allocate_calls[0][2], el.notebook_hash_for("primary", "colab"))
        self.assertIn(
            RELAY_TOKEN, self.rt.execs[-1], "bootstrap 的 BRIDGE_TOKEN 必须是 relay 共享密钥"
        )
        self.assertNotIn(
            "token-primary", self.rt.execs[-1], "Colab OAuth token 不应进入 kernel 代码"
        )

        code, listing = self.req("GET", "/api/leases")
        self.assertEqual(code, 200)
        self.assertEqual([r["id"] for r in listing["leases"]], [rec["id"]])
        self.assertEqual(listing["config"]["accelerator"], "CPU")
        self.assertEqual(listing["config"]["bridge_sha256"], self.sha)

        code, got = self.req("GET", f"/api/leases/{rec['id']}")
        self.assertEqual(code, 200)
        self.assertEqual(got["id"], rec["id"])

        code, stopped = self.req("DELETE", f"/api/leases/{rec['id']}")
        self.assertEqual(code, 202, stopped)
        out = self.wait_status(rec["id"], el.LEASE_STOPPED)
        self.assertEqual(out["status"], el.LEASE_STOPPED)
        self.assertEqual(self.rt.unassigns, [], "默认停止不 unassign")

    def test_ensure_is_idempotent(self):
        self.login()
        code, body = self.req("POST", "/api/leases/ensure", {"account": "primary"})
        self.assertEqual(code, 202, body)
        self.assertTrue(body["created"])
        lease_id = body["lease"]["id"]
        self.wait_status(lease_id, el.LEASE_ACTIVE)

        # 第二次 ensure 必须复用同一个租约，不能新分配 runtime。
        code, body = self.req("POST", "/api/leases/ensure", {"account": "primary"})
        self.assertEqual(code, 200, body)
        self.assertFalse(body["created"])
        self.assertEqual(body["lease"]["id"], lease_id)
        self.assertEqual(len(self.rt.allocate_calls), 1)

        code, body = self.req("POST", "/api/leases/ensure", {"account": "nope"})
        self.assertEqual(code, 404)
        code, body = self.req("POST", "/api/leases/ensure", {"account": "primary", "ttl_s": -1})
        self.assertEqual(code, 400)
        self.assertEqual(body["error_code"], "bad_ttl")

    def test_refresh_bridge_sha_updates_required_version(self):
        # 受管 bridge 二进制被替换后，sha/url/expected version 必须一起更新，
        # 否则旧 expected 会把旧 lane 判成 current（refresh 永不触发）。
        self.bridge.write_text("#!/bin/sh\necho bridge br-new-20261215\n")
        self.bridge.chmod(0o755)
        self.app._refresh_bridge_sha()
        self.assertEqual(self.app.bridge_version, "br-new-20261215")
        self.assertEqual(self.app.lease_config.bridge_version, "br-new-20261215")

    def test_app_ensure_lease_is_idempotent(self):
        rec, created = self.app.ensure_lease("primary")
        self.assertTrue(created)
        rec2, created2 = self.app.ensure_lease("primary")
        self.assertFalse(created2)
        self.assertEqual(rec2["id"], rec["id"])
        with self.assertRaises(el.LeaseNotFound):
            self.app.ensure_lease("nope")

    def test_duplicate_account_conflict(self):
        self.login()
        code, rec = self.req("POST", "/api/leases", {"account": "primary"})
        self.assertEqual(code, 202, rec)
        self.wait_status(rec["id"], el.LEASE_ACTIVE)
        code, body = self.req("POST", "/api/leases", {"account": "primary"})
        self.assertEqual(code, 409)
        self.assertEqual(body["error_code"], "lease_conflict")

    def test_unknown_account_and_unknown_lease(self):
        self.login()
        code, body = self.req("POST", "/api/leases", {"account": "nope"})
        self.assertEqual(code, 404)
        self.assertEqual(body["error_code"], "unknown_account")
        code, body = self.req("GET", "/api/leases/000000000000")
        self.assertEqual(code, 404)
        self.assertEqual(body["error_code"], "lease_not_found")

    def test_non_finite_ttl_rejected(self):
        self.login()
        for bad in (float("nan"), float("inf"), -1):
            code, body = self.req("POST", "/api/leases", {"account": "primary", "ttl_s": bad})
            self.assertEqual(code, 400, body)
            self.assertEqual(body["error_code"], "bad_ttl")
        self.assertEqual(self.store.leases(), [])

    def test_csrf_required_for_create_and_delete(self):
        self.login()
        code, body = self.req("POST", "/api/leases", {"account": "primary"}, csrf=False)
        self.assertEqual(code, 403)
        self.assertEqual(body["error_code"], "csrf_missing")

    def test_cannot_create_lease_while_gpu_job_holds_account(self):
        self.login()
        with self.app._lock:
            self.app._holders["primary"] = "job-1"
        try:
            code, body = self.req("POST", "/api/leases", {"account": "primary"})
        finally:
            with self.app._lock:
                self.app._holders.pop("primary", None)
        self.assertEqual(code, 409, body)
        self.assertEqual(body["error_code"], "lease_conflict")

    def test_cannot_delete_account_with_holding_lease(self):
        self.login()
        code, rec = self.req("POST", "/api/leases", {"account": "primary"})
        self.assertEqual(code, 202, rec)
        self.wait_status(rec["id"], el.LEASE_ACTIVE)
        code, body = self.req("DELETE", "/api/accounts/primary")
        self.assertEqual(code, 409, body)
        self.assertEqual(body["error_code"], "account_lease_active")
        self.req("DELETE", f"/api/leases/{rec['id']}")
        self.wait_status(rec["id"], el.LEASE_STOPPED)
        code, body = self.req("DELETE", "/api/accounts/primary")
        self.assertEqual(code, 200, body)

    # —— 二进制下载 ——

    def test_bridge_download_public_and_exact_sha(self):
        code, headers, data = self.req("GET", f"/dl/bridge/{self.sha}", csrf=False, raw=True)
        self.assertEqual(code, 200)
        self.assertEqual(data, self.bridge.read_bytes())
        self.assertEqual(headers["x-bridge-sha256"], self.sha)
        self.assertIn("attachment", headers["content-disposition"])

        code, _, _ = self.req("GET", "/dl/bridge/" + "0" * 64, csrf=False, raw=True)
        self.assertEqual(code, 404)
        code, _, _ = self.req("GET", "/dl/bridge/not-a-sha", csrf=False, raw=True)
        self.assertEqual(code, 404)

    def test_bridge_download_rate_limited(self):
        for _ in range(aa.BRIDGE_DL_MAX_HITS):
            code, _, _ = self.req("GET", f"/dl/bridge/{self.sha}", csrf=False, raw=True)
            self.assertEqual(code, 200)
        code, headers, _ = self.req("GET", f"/dl/bridge/{self.sha}", csrf=False, raw=True)
        self.assertEqual(code, 429)
        self.assertIn("retry-after", headers)

    def test_bridge_download_reuses_one_in_memory_copy(self):
        first = self.app.bridge_download(self.sha)
        second = self.app.bridge_download(self.sha)
        self.assertIs(first[1], second[1], "同一 sha 不应每个请求都 read_bytes() 一份")

    def test_relay_token_file_is_refreshed_per_lease(self):
        token_file = self.bridge.parent / "relay.token"
        token_file.write_text("n" * 32)
        self.app.relay_token_file = str(token_file)
        self.app.leases.relay_token = "old-token"
        self.login()
        code, rec = self.req("POST", "/api/leases", {"account": "primary"})
        self.assertEqual(code, 202, rec)
        self.wait_status(rec["id"], el.LEASE_ACTIVE)
        self.assertIn(
            "n" * 32, self.rt.execs[-1], "token 轮换后 admin 不能继续用启动时缓存的旧 relay token"
        )


if __name__ == "__main__":
    unittest.main()
