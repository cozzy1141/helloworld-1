#!/usr/bin/env python3
"""租约池区定向单测：fixture 解析 / 标记双格式 round-trip / 导入校验 / 未鉴权 401。

离线：池路径全部指向临时目录，探针用假函数，不碰真实网络与家目录。
"""

from __future__ import annotations

import http.client
import json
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


class StubLeaseManager:
    """survival 池的假 LeaseManager：只实现池区用到的三个方法。"""

    def __init__(self):
        self.rows = []
        self.stopped = []
        self.drained = []

    def list(self):
        return [dict(r) for r in self.rows]

    def stop(self, lease_id, *, force_unassign=False, reason="", async_=True):
        self.stopped.append((lease_id, reason))
        return {"id": lease_id, "status": "stopping", "reason": reason}

    def mark_draining(self, lease_id):
        self.drained.append(lease_id)
        return {"id": lease_id, "draining": True}


class AdminPoolsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.store.upsert(sch.Account(slug="primary", email="p@x"))
        self.uploads = upload_store.UploadStore(base / "uploads")
        self.pools_paths = ap.PoolPaths(
            kaggle_state_file=str(base / "kg-state.json"),
            modelscope_state_file=str(base / "ms-state.json"),
            kaggle_budget_file=str(base / "kg-budget.json"),
            modelscope_budget_file=str(base / "ms-budget.json"),
            survival_state_file=str(base / "colab-lease.json"),
            kaggle_accounts_file=str(base / "kg-accounts.json"),
            modelscope_sites_file=str(base / "ms-accounts.json"),
            sentinel_marker_file=str(base / "marker.json"),
            survival_log_file=str(base / "survival.jsonl"),
            token_dir=str(base / "tokens"),
        )
        Path(self.pools_paths.kaggle_accounts_file).write_text(json.dumps({
            "version": 1, "max_starts_per_day": 10,
            "accounts": [{"slug": "balsercamps", "username": "balsercamps",
                          "token_file": "x", "enabled": True, "max_starts_per_day": 10}],
        }))
        Path(self.pools_paths.modelscope_sites_file).write_text(json.dumps({
            "version": 1, "max_deploys_per_day": 20, "sites": {}, "accounts": [],
        }))
        self.probe_calls = []

        def fake_probe(provider, entry):
            self.probe_calls.append((provider, entry["slug"]))
            return (entry["token"] != "bad-token-000", "fake")

        self.leases_stub = StubLeaseManager()
        self.app = aa.App(
            vault=self.vault, store=self.store, uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0, job_timeout=30, cpu_timeout=5,
            cpu_work_root=base / "work",
            lease_manager=self.leases_stub,
            pools_paths=self.pools_paths,
            pool_probe=fake_probe,
        )
        self.audit_path = base / "audit.jsonl"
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

    def req(self, method, path, body=None, csrf=True):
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
        conn.close()
        return resp.status, json.loads(data or b"{}")

    def login(self):
        code, body = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, body)

    def write_kg(self, leases, marker=None, budget=None):
        Path(self.pools_paths.kaggle_state_file).write_text(
            json.dumps({"version": 1, "updated": 1, "leases": leases}))
        if marker is not None:
            Path(self.pools_paths.sentinel_marker_file).write_text(json.dumps(marker))
        if budget is not None:
            Path(self.pools_paths.kaggle_budget_file).write_text(json.dumps(budget))

    def audit_events(self):
        if not self.audit_path.exists():
            return []
        return [json.loads(l).get("event") for l in self.audit_path.read_text().splitlines()]

    # —— 未鉴权 401 ——

    def test_pool_routes_require_auth(self):
        for method, path in [
            ("GET", "/api/pools/kaggle"), ("GET", "/api/pools/modelscope"),
            ("GET", "/api/pools/survival"),
            ("POST", "/api/pools/kaggle/L1/stop"),
            ("POST", "/api/pools/kaggle/L1/takeover"),
            ("POST", "/api/pools/kaggle/L1/sentinel"),
            ("POST", "/api/accounts/import"),
        ]:
            code, body = self.req(method, path, {} if method == "POST" else None, csrf=False)
            self.assertEqual(code, 401, (method, path, body))
            self.assertEqual(body["error_code"], "unauthenticated")

    # —— fixture 解析 ——

    def test_kaggle_fixture_parsing(self):
        self.login()
        self.write_kg(
            {"L1": {"id": "L1", "account": "balsercamps", "backend": "kaggle-balsercamps",
                    "status": "active", "started": 100, "expires_at": 4600, "queue_latency_s": 12,
                    "endpoint": "m-1"}},
            marker={"lease_id": "L1", "provider": "kaggle"},  # 旧格式标记
            budget={"day": "20261205", "accounts": {"balsercamps": 3}},
        )
        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertEqual(code, 200, snap)
        self.assertEqual(snap["provider"], "kaggle")
        self.assertEqual(len(snap["leases"]), 1)
        card = snap["leases"][0]
        self.assertEqual(card["status_text"], "在线服务中")
        self.assertEqual(card["queue_latency_s"], 12)
        self.assertEqual(card["budget"], {"day": "20261205", "used": 3, "limit": 10})
        self.assertTrue(card["sentinel"])  # 旧 lease_id 标记也能识别哨兵
        self.assertEqual(card["register"]["timeout_s"], 5400)
        self.assertEqual(snap["accounts"][0]["slug"], "balsercamps")

    def test_modelscope_and_survival_snapshot(self):
        self.login()
        Path(self.pools_paths.modelscope_state_file).write_text(json.dumps(
            {"leases": {"M1": {"id": "M1", "account": "stickland", "site": "cn",
                               "status": "starting", "started": 5}}}))
        self.leases_stub.rows = [{"id": "S1", "account": "primary", "status": "active",
                                  "created": 1, "expires_at": 9999}]
        code, ms = self.req("GET", "/api/pools/modelscope")
        self.assertEqual(code, 200)
        self.assertEqual(ms["leases"][0]["status_text"], "启动中（等 REGISTER）")
        code, sv = self.req("GET", "/api/pools/survival")
        self.assertEqual(code, 200, sv)
        self.assertEqual(sv["leases"][0]["id"], "S1")
        self.assertIn("survival_log", sv)

    # —— 标记双格式 round-trip ——

    def test_marker_roundtrip_dual_format(self):
        self.login()
        self.write_kg({"L1": {"id": "L1", "account": "balsercamps", "status": "active"}},
                      marker={"lease_id": "L1", "provider": "kaggle"})
        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertTrue(snap["leases"][0]["sentinel"])  # 旧格式可读
        # 开哨兵：写回必须是 leases 字典格式
        code, out = self.req("POST", "/api/pools/kaggle/L1/sentinel", {"enabled": True})
        self.assertEqual(code, 200, out)
        doc = json.loads(Path(self.pools_paths.sentinel_marker_file).read_text())
        self.assertIn("leases", doc)
        self.assertNotIn("lease_id", doc)
        self.assertIn("L1", doc["leases"])
        # 关哨兵：从字典摘除
        code, out = self.req("POST", "/api/pools/kaggle/L1/sentinel", {"enabled": False})
        self.assertEqual(code, 200)
        doc = json.loads(Path(self.pools_paths.sentinel_marker_file).read_text())
        self.assertNotIn("L1", doc.get("leases", {}))
        code, snap = self.req("GET", "/api/pools/kaggle")
        self.assertFalse(snap["leases"][0]["sentinel"])

    # —— 控制操作 + 审计 ——

    def test_stop_takeover_and_audit(self):
        self.login()
        self.write_kg({"L1": {"id": "L1", "account": "balsercamps", "status": "active"}})
        code, out = self.req("POST", "/api/pools/kaggle/L1/takeover", {})
        self.assertEqual(code, 200, out)
        self.assertTrue(out["lease"]["draining"])
        code, out = self.req("POST", "/api/pools/kaggle/L1/stop", {})
        self.assertEqual(code, 200, out)
        self.assertEqual(out["lease"]["status"], "stopped")
        code, out = self.req("POST", "/api/pools/kaggle/NOPE/stop", {})
        self.assertEqual(code, 404)
        events = self.audit_events()
        self.assertIn("pool_takeover", events)
        self.assertIn("pool_stop", events)

    def test_survival_control_via_manager(self):
        self.login()
        code, out = self.req("POST", "/api/pools/survival/S1/stop", {})
        self.assertEqual(code, 200, out)
        self.assertEqual(self.leases_stub.stopped, [("S1", "manual")])
        code, out = self.req("POST", "/api/pools/survival/S1/takeover", {})
        self.assertEqual(self.leases_stub.drained, ["S1"])

    # —— 导入：校验 / 探针先行 / 0600 / 不回显 ——

    def test_import_rejects_bad_payload(self):
        self.login()
        code, body = self.req("POST", "/api/accounts/import",
                              {"provider": "unknown", "account": {"slug": "a", "token": "tokentoken"}})
        self.assertEqual(code, 400, body)
        code, body = self.req("POST", "/api/accounts/import", {"provider": "kaggle"})
        self.assertEqual(code, 400, body)

    def test_import_probe_first_and_no_secret_echo(self):
        self.login()
        # 探针失败：不落盘、不进账号配置、422
        code, body = self.req("POST", "/api/accounts/import", {
            "provider": "kaggle",
            "account": {"slug": "acct9", "username": "u9", "token": "bad-token-000"}})
        self.assertEqual(code, 422, body)
        self.assertFalse(body["results"][0]["ok"])
        self.assertEqual(body["results"][0]["error_code"], "probe_failed")
        self.assertFalse(list(Path(self.pools_paths.token_dir).glob("*"))) if Path(
            self.pools_paths.token_dir).exists() else None
        # 探针通过：token 落 0600 文件，账号配置与响应都不含 token 明文
        code, body = self.req("POST", "/api/accounts/import", {
            "provider": "kaggle",
            "account": {"slug": "acct1", "username": "u1", "token": "good-token-123456"}})
        self.assertEqual(code, 200, body)
        r = body["results"][0]
        self.assertTrue(r["ok"])
        self.assertNotIn("good-token-123456", json.dumps(body))
        tf = Path(r["token_file"])
        self.assertTrue(tf.exists())
        self.assertEqual(stat.S_IMODE(tf.stat().st_mode), 0o600)
        self.assertEqual(tf.read_text().strip(), "good-token-123456")
        acct_doc = json.loads(Path(self.pools_paths.kaggle_accounts_file).read_text())
        self.assertNotIn("good-token-123456", json.dumps(acct_doc))
        self.assertEqual(acct_doc["accounts"][-1]["slug"], "acct1")
        self.assertEqual(acct_doc["accounts"][-1]["token_file"], r["token_file"])
        self.assertIn("account_import", self.audit_events())

    def test_import_422_body_carries_per_item_error(self):
        """F2 前提：422 响应体带 results[].error/error_code（前端逐条展示的数据源）。"""
        self.login()
        code, body = self.req("POST", "/api/accounts/import", {
            "provider": "kaggle",
            "account": {"slug": "acct9", "username": "u9", "token": "bad-token-000"}})
        self.assertEqual(code, 422, body)
        self.assertNotIn("error", body, "顶层不应有 error 字段（前端须读 results[]）")
        row = body["results"][0]
        self.assertEqual(row["error_code"], "probe_failed")
        self.assertTrue(str(row["error"]).startswith("探针未通过："), row["error"])

    def test_import_batch_mixed(self):
        self.login()
        code, body = self.req("POST", "/api/accounts/import", {
            "provider": "modelscope",
            "accounts": [
                {"slug": "ms1", "site": "cn", "token": "good-token-111111"},
                {"slug": "ms2", "site": "cn", "token": "bad-token-000"},
                {"slug": "bad slug", "site": "cn", "token": "good-token-222222"},
            ]})
        self.assertEqual(code, 200, body)
        oks = [r["ok"] for r in body["results"]]
        self.assertEqual(oks, [True, False, False])
        self.assertEqual(body["results"][2]["error_code"], "bad_slug")
        self.assertNotIn("good-token", json.dumps(body))
        self.assertEqual(len(self.probe_calls), 2)  # 校验失败的不探针


class _FakeResp:
    """最小 urlopen 响应替身：支持 with 上下文 + status + read。"""

    def __init__(self, status=200, body=b"{}"):
        self.status = status
        self._body = body

    def read(self, n=None):  # noqa: D401
        return self._body if n is None else self._body[:n]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class DefaultProbeF1Test(unittest.TestCase):
    """F1 回归：modelscope 探针必须真校验凭据（旧 /models 列表端点假 token 也 200）。"""

    FAKE = "faketokenFAKE1234567890abcdef"

    def setUp(self):
        self.calls = []
        self._orig = ap.urllib.request.urlopen

    def tearDown(self):
        ap.urllib.request.urlopen = self._orig

    def _install(self, handler):
        def fake_urlopen(req, timeout=None):
            self.calls.append(req)
            return handler(req)

        ap.urllib.request.urlopen = fake_urlopen

    def test_modelscope_fake_token_401_is_rejected_without_fallback(self):
        def handler(req):
            raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                req.full_url, 401, "Unauthorized", None, None)

        self._install(handler)
        ok, detail = ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "cn"})
        self.assertFalse(ok)
        self.assertEqual(detail, "HTTPError")
        self.assertEqual(len(self.calls), 1, "401 后不得再回退兜圈")
        self.assertIn("/openapi/v1/users/me", self.calls[0].full_url)
        self.assertNotIn("/models?", self.calls[0].full_url)

    def test_modelscope_403_on_ai_site_is_rejected(self):
        def handler(req):
            raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                req.full_url, 403, "Forbidden", None, None)

        self._install(handler)
        ok, detail = ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "ai"})
        self.assertFalse(ok)
        self.assertEqual(detail, "HTTPError")
        self.assertTrue(self.calls[0].full_url.startswith("https://www.modelscope.ai/openapi/v1/users/me"))

    def test_modelscope_valid_token_ok(self):
        self._install(lambda req: _FakeResp(200))
        ok, detail = ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "cn"})
        self.assertTrue(ok)
        self.assertEqual(detail, "http_200")
        self.assertEqual(len(self.calls), 1)

    def test_modelscope_falls_back_to_login_on_non_auth_error(self):
        def handler(req):
            if "/openapi/v1/users/me" in req.full_url:
                raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                    req.full_url, 404, "Not Found", None, None)
            return _FakeResp(200)

        self._install(handler)
        ok, detail = ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "cn"})
        self.assertTrue(ok, detail)
        self.assertEqual(len(self.calls), 2)
        self.assertIn("/api/v1/login", self.calls[1].full_url)
        self.assertEqual(self.calls[1].get_method(), "POST")

    def test_modelscope_fallback_rejection_is_failure(self):
        def handler(req):
            code = 404 if "/openapi/v1/users/me" in req.full_url else 400
            raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                req.full_url, code, "x", None, None)

        self._install(handler)
        ok, detail = ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "cn"})
        self.assertFalse(ok)
        self.assertEqual(detail, "HTTPError_404/HTTPError")

    def test_probe_never_hits_unauthenticated_models_list(self):
        """回归护栏：探针不得再打不校验凭据的模型列表端点。"""
        self._install(lambda req: _FakeResp(200))
        ap.default_probe("modelscope", {"slug": "p", "token": self.FAKE, "site": "cn"})
        for req in self.calls:
            self.assertNotIn("/models?pageSize", req.full_url)

    def test_kaggle_probe_unchanged(self):
        self._install(lambda req: _FakeResp(200))
        ok, detail = ap.default_probe("kaggle", {"slug": "p", "token": self.FAKE, "username": "u"})
        self.assertTrue(ok)
        self.assertEqual(detail, "http_200")
        self.assertIn("kaggle.com/api/v1/kernels/list", self.calls[0].full_url)
        self.assertTrue(self.calls[0].headers.get("Authorization", "").startswith("Basic "))

        def handler(req):
            raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                req.full_url, 401, "Unauthenticated", None, None)

        self.calls = []
        self._install(handler)
        ok, detail = ap.default_probe("kaggle", {"slug": "p", "token": self.FAKE, "username": "u"})
        self.assertFalse(ok)
        self.assertEqual(detail, "HTTPError")


class ImportFakeTokenNoWriteTest(unittest.TestCase):
    """F1 端到端：真实 default_probe + 服务端 401 → 422 语义（ok=False）且不落盘。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.paths = ap.PoolPaths(
            modelscope_state_file=str(base / "ms-state.json"),
            modelscope_budget_file=str(base / "ms-budget.json"),
            modelscope_sites_file=str(base / "ms-accounts.json"),
            kaggle_accounts_file=str(base / "kg-accounts.json"),
            kaggle_budget_file=str(base / "kg-budget.json"),
            survival_state_file=str(base / "colab-lease.json"),
            sentinel_marker_file=str(base / "marker.json"),
            survival_log_file=str(base / "survival.jsonl"),
            token_dir=str(base / "tokens"),
        )
        self.base = base
        self._orig = ap.urllib.request.urlopen

    def tearDown(self):
        ap.urllib.request.urlopen = self._orig
        self.tmp.cleanup()

    def test_modelscope_fake_token_no_token_file_no_account_row(self):
        def handler(req):
            raise __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
                req.full_url, 401, "Unauthorized", None, None)

        ap.urllib.request.urlopen = lambda req, timeout=None: handler(req)
        results = ap.import_accounts(
            "modelscope",
            [{"slug": "msfake", "site": "cn", "token": "faketokenFAKE1234567890abcdef"}],
            self.paths,
        )
        self.assertEqual(len(results), 1)
        self.assertFalse(results[0]["ok"])
        self.assertEqual(results[0]["error_code"], "probe_failed")
        self.assertNotIn("faketoken", json.dumps(results))
        token_dir = self.base / "tokens"
        self.assertFalse(token_dir.exists() and list(token_dir.glob("*")))
        self.assertFalse((self.base / "ms-accounts.json").exists())


class UiImportErrorSurfaceTest(unittest.TestCase):
    """F2/F3：422 逐条错误要在页面展示；失败路径也要清空口令输入。"""

    UI = Path(__file__).resolve().parent.parent / "harness" / "admin_ui.html"

    def test_api_preserves_422_body(self):
        """api() 不能只 throw 'HTTP 422'，必须带上响应体供调用方逐条展示。"""
        src = self.UI.read_text()
        self.assertIn("err.data = data", src)
        self.assertIn("err.status = res.status", src)
        self.assertNotIn("if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));", src)

    def test_pool_import_catch_renders_results_and_clears_input(self):
        src = self.UI.read_text()
        start = src.index("async function poolImport(")
        end = src.index("function formatImportResults(", start)
        body = src[start:end]
        self.assertIn("e.data.results", body)
        self.assertIn("formatImportResults(results)", body)
        self.assertIn("} finally {", body)
        finally_block = body[body.index("} finally {"):]
        self.assertIn("$('#poolImportToken').value = ''", finally_block)
        self.assertIn("$('#poolImportBatch').value = ''", finally_block)

    def test_node_ui_harness_behaviour(self):
        """真跑抽取出来的 api()/poolImport()：422 逐条 error 渲染 + 失败清空 + 成功不回归。"""
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node:
            self.skipTest("node 不可用，跳过 JS 行为证据（静态断言已覆盖）")
        harness = Path(__file__).resolve().parent / "ui_harness_pool_import.mjs"
        proc = subprocess.run([node, str(harness)], capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("UI_HARNESS_OK", proc.stdout)

    def test_admin_ui_html_exposes_harness_hooks(self):
        """harness 依赖的函数名必须存在（防抽取式证据悄悄失效）。"""
        src = self.UI.read_text()
        for fn in ("async function api(", "async function poolImport(", "function formatImportResults("):
            self.assertIn(fn, src)


if __name__ == "__main__":
    unittest.main()
