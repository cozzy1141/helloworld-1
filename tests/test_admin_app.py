#!/usr/bin/env python3
"""管理员后台的 HTTP 层测试：真的起一个 server，用真 cookie / 真 CSRF 头去打。

远端一律用假的（token_for / run_code / probe 三个钩子），所以整组测试离线、无额度消耗。
重点仍然是失败路径：未登录、错口令、无 CSRF 头、无可用账号、远端报错。
"""

from __future__ import annotations

import http.client
import json
import re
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
import scheduler as sch  # noqa: E402

PASSWORD = "test-password-123"


class AdminHTTPTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.log_dir = base / "logs"
        self.job_log_dir = self.log_dir / "jobs"

        self.run_calls: list[dict] = []
        self.run_result = {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0}

        def fake_run_code(token, code, accelerator, timeout):
            self.run_calls.append({"token": token, "code": code, "accelerator": accelerator})
            return self.run_result

        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            token_for=lambda slug: f"token-{slug}",
            run_code=fake_run_code,
            probe=lambda token: {"verdict": "AUTH_OK", "reason": "假探针", "entries": 0},
            min_interval_s=0.0,
            job_timeout=30,
            log_dir=self.log_dir,
            job_log_dir=self.job_log_dir,
        )
        aa.logging_setup.configure("admin", log_dir=self.log_dir, console=False)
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
        aa.logging_setup.reset("admin")
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    # —— HTTP 小工具 ——

    def req(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        csrf: bool = True,
        headers_ip: str | None = None,
    ) -> tuple[int, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {"Content-Type": "application/json"}
        if csrf:
            headers[aa.CSRF_HEADER] = "1"
        if self.cookie:
            headers["Cookie"] = self.cookie
        if headers_ip:
            headers["CF-Connecting-IP"] = headers_ip
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode()
        set_cookie = resp.getheader("Set-Cookie")
        if set_cookie and set_cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = set_cookie.split(";")[0]
        conn.close()
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            data = {"_raw": raw}
        return resp.status, data

    def login(self) -> None:
        code, data = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, data)
        self.assertIsNotNone(self.cookie)

    def add_account(self, slug: str, email: str = "") -> None:
        self.vault.put(f"colab/account/{slug}", {"token": f"tok-{slug}", "refresh_token": "r"})
        self.store.upsert(sch.Account(slug=slug, email=email or f"{slug}@x"))

    def wait_job(self, job_id: str, timeout: float = 10.0) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            _, data = self.req("GET", "/api/overview")
            for job in data["jobs"]:
                if job["id"] == job_id and job["status"] not in ("queued", "running"):
                    return job
            time.sleep(0.05)
        self.fail(f"任务 {job_id} 在 {timeout}s 内没有结束")

    # —— 认证 ——

    def test_requires_login(self):
        code, data = self.req("GET", "/api/overview")
        self.assertEqual(code, 401)
        self.assertIn("未登录", data["error"])

    def test_session_endpoint_is_public(self):
        code, data = self.req("GET", "/api/session")
        self.assertEqual(code, 200)
        self.assertFalse(data["authenticated"])
        self.assertTrue(data["configured"])

    def test_wrong_password_then_lockout(self):
        code, data = self.req("POST", "/api/login", {"password": "wrong"})
        self.assertEqual(code, 401)
        self.assertIsNone(self.cookie)
        for _ in range(aa.LOGIN_MAX_FAILS):
            self.req("POST", "/api/login", {"password": "wrong"})
        code, data = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 429, "连续失败后必须限速，哪怕口令对了")
        self.assertIn("失败次数过多", data["error"])

    def test_csrf_header_required(self):
        self.login()
        code, data = self.req("POST", "/api/jobs", {"script": "env_report.py"}, csrf=False)
        self.assertEqual(code, 403)
        self.assertIn(aa.CSRF_HEADER, data["error"])

    def test_logout_invalidates_cookie(self):
        self.login()
        old_cookie = self.cookie
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("POST", "/api/logout", headers={"Cookie": old_cookie, aa.CSRF_HEADER: "1"})
        resp = conn.getresponse()
        resp.read()
        set_cookie = resp.getheader("Set-Cookie") or ""
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertIn("Max-Age=0", set_cookie, "登出响应必须清掉 Cookie")
        # 旧 Cookie 本身必须被服务端吊销，而不只是靠客户端丢弃。
        self.cookie = old_cookie
        code, _ = self.req("GET", "/api/overview")
        self.assertEqual(code, 401)

    def test_tampered_cookie_rejected(self):
        self.login()
        good = self.cookie
        self.cookie = good[:-4] + "0000"
        code, _ = self.req("GET", "/api/overview")
        self.assertEqual(code, 401, "签名不对必须拒绝")
        self.cookie = good
        self.assertEqual(self.req("GET", "/api/overview")[0], 200)

    # —— 账号管理 ——

    def test_toggle_and_delete_account(self):
        self.login()
        self.add_account("acc1", "a1@x")
        code, data = self.req("POST", "/api/accounts/acc1/toggle", {"enabled": False})
        self.assertEqual((code, data["ok"]), (200, True))
        _, ov = self.req("GET", "/api/overview")
        row = ov["accounts"][0]
        self.assertFalse(row["enabled"])
        self.assertFalse(row["ok"])
        self.assertIn("停用", row["reason"])

        code, data = self.req("DELETE", "/api/accounts/acc1")
        self.assertEqual((code, data["ok"]), (200, True))
        self.assertNotIn("colab/account/acc1", self.vault.names(), "删账号必须连凭据一起删")
        code, _ = self.req("DELETE", "/api/accounts/acc1")
        self.assertEqual(code, 404)

    def test_test_account_returns_verdict(self):
        self.login()
        self.add_account("acc1")
        code, data = self.req("POST", "/api/accounts/acc1/test")
        self.assertEqual(code, 200)
        self.assertEqual(data["verdict"], "AUTH_OK")

    def test_overview_never_leaks_token(self):
        self.login()
        self.add_account("acc1")
        _, ov = self.req("GET", "/api/overview")
        blob = json.dumps(ov)
        self.assertNotIn("tok-acc1", blob)
        self.assertNotIn("refresh_token", blob)
        self.assertTrue(ov["accounts"][0]["has_token"])

    # —— 任务 ——

    def test_job_runs_on_scheduled_account(self):
        self.login()
        self.add_account("acc1", "a1@x")
        code, job = self.req(
            "POST", "/api/jobs", {"script": "env_report.py", "argv": ["--size", "8"]}
        )
        self.assertEqual(code, 200)
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertEqual(done["account"], "acc1")
        self.assertEqual(done["exit_code"], 0)
        # 传给远端的是包好的脚本源码，且 --out 由服务端注入
        self.assertEqual(len(self.run_calls), 1)
        self.assertEqual(self.run_calls[0]["token"], "token-acc1")
        self.assertIn("__PI_EXIT__", self.run_calls[0]["code"])
        self.assertIn(f"/tmp/{job['id']}.json", self.run_calls[0]["code"])

    def test_job_log_persisted_and_served(self):
        self.login()
        self.add_account("acc1")
        code, job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.assertEqual(code, 200)
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertIn("log", done, "overview 里的任务行应带日志元数据")
        self.assertTrue(done["log"]["available"])

        code, data = self.req("GET", f"/api/jobs/{job['id']}/log")
        self.assertEqual(code, 200)
        text = data.get("_raw", "")
        self.assertIn("# colab-lab job log", text)
        self.assertIn("--- stdout ---", text)
        self.assertIn("__PI_EXIT__ 0", text)

        code, _ = self.req("GET", "/api/jobs/000000000000/log")
        self.assertEqual(code, 404)

    def test_logs_endpoint_filter_and_download(self):
        self.login()
        # 访问日志在响应写完后的 finally 里落盘；给请求线程一点时间再读。
        time.sleep(0.05)
        code, data = self.req("GET", "/api/logs?limit=50")
        self.assertEqual(code, 200)
        events = [row.get("event") for row in data["entries"]]
        self.assertIn("login_ok", events)
        self.assertIn("http_access", events)
        self.assertTrue(any(f["name"] == "admin.jsonl" for f in data["files"]))
        self.assertTrue(all("ts" in row for row in data["entries"]))

        code, data = self.req("GET", "/api/logs?level=LOUD")
        self.assertEqual(code, 400)
        self.assertEqual(data["error_code"], "bad_level")

        code, data = self.req("GET", "/api/logs?q=login_ok")
        self.assertEqual(code, 200)
        self.assertTrue(data["entries"])
        self.assertTrue(all(row["event"] == "login_ok" for row in data["entries"]))

        code, data = self.req("GET", "/api/logs/download?file=admin.jsonl")
        self.assertEqual(code, 200)
        self.assertIn('"event": "login_ok"', data.get("_raw", ""))

        code, data = self.req("GET", "/api/logs/download?file=../admin.jsonl")
        self.assertEqual(code, 404)
        self.assertEqual(data["error_code"], "no_log_file")

    def test_job_without_account_is_marked_no_account(self):
        self.login()
        code, job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.assertEqual(code, 200)
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "no_account")
        self.assertIn("没有可用账号", done["error"])
        self.assertEqual(self.run_calls, [], "没号可用时绝不能真去分配 runtime")

    # —— GPU 直跑 ——

    def test_gpu_accounts_lists_candidates(self):
        self.login()
        self.add_account("acc1", "a1@x")
        self.add_account("acc2", "a2@x")
        code, data = self.req("GET", "/api/gpu/accounts")
        self.assertEqual(code, 200)
        self.assertEqual(data["default_accelerator"], "T4")
        self.assertEqual(data["accelerators"], ["T4", "L4", "A100"])
        self.assertEqual([a["slug"] for a in data["accounts"]], ["acc1", "acc2"])
        self.assertTrue(all(a["has_token"] for a in data["accounts"]))
        self.assertNotIn("tok-acc1", json.dumps(data))

    def test_gpu_run_direct_returns_result(self):
        self.login()
        self.add_account("acc1", "a1@x")
        code, data = self.req(
            "POST",
            "/api/gpu/run",
            {"code": "print('hi')\n", "account": "acc1", "accelerator": "T4"},
        )
        self.assertEqual(code, 200, data)
        self.assertTrue(data["ok"])
        self.assertEqual(data["account"], "acc1")
        self.assertEqual(data["rc"], 0)
        self.assertEqual(len(self.run_calls), 1)
        self.assertEqual(self.run_calls[0]["token"], "token-acc1")
        self.assertEqual(self.run_calls[0]["accelerator"], "T4")
        # 直跑也写一条终态 job 记录，任务列表可见
        _, ov = self.req("GET", "/api/overview")
        self.assertEqual(ov["jobs"][0]["id"], data["job_id"])
        self.assertEqual(ov["jobs"][0]["status"], "ok")

    def test_gpu_run_fails_over_to_next_account(self):
        self.login()
        self.add_account("acc1")
        self.add_account("acc2")
        orig = self.app._run_code

        def flaky(token, code, accelerator, timeout):
            if token == "token-acc1":
                raise RuntimeError("QUOTA_EXCEEDED: quota exhausted")
            return orig(token, code, accelerator, timeout)

        self.app._run_code = flaky
        code, data = self.req("POST", "/api/gpu/run", {"code": "print('hi')\n"})
        self.assertEqual(code, 200, data)
        self.assertEqual(data["account"], "acc2")
        self.assertEqual(data["attempts"][0]["account"], "acc1")
        self.assertEqual(data["attempts"][0]["kind"], "quota_exceeded")
        self.assertEqual(self.store.get("acc1").consecutive_failures, 1)

    def test_gpu_run_rejects_bad_account_and_accelerator(self):
        self.login()
        self.add_account("acc1")
        code, data = self.req("POST", "/api/gpu/run", {"code": "print(1)\n", "account": "zzz"})
        self.assertEqual(code, 400)
        self.assertEqual(data["error_code"], "unknown_account")
        code, data = self.req("POST", "/api/gpu/run", {"code": "print(1)\n", "accelerator": "V100"})
        self.assertEqual(code, 400)
        self.assertEqual(data["error_code"], "invalid_accelerator")

    def test_job_create_with_pinned_account_and_accelerator(self):
        self.login()
        self.add_account("acc1")
        self.add_account("acc2")
        code, job = self.req(
            "POST",
            "/api/jobs",
            {"script": "env_report.py", "account": "acc2", "accelerator": "L4"},
        )
        self.assertEqual(code, 200)
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertEqual(done["account"], "acc2")
        self.assertEqual(self.run_calls[0]["accelerator"], "L4")
        code, data = self.req("POST", "/api/jobs", {"script": "env_report.py", "account": "zzz"})
        self.assertEqual(code, 400)
        self.assertEqual(data["error_code"], "unknown_account")

    def test_failure_sets_backoff(self):
        self.login()
        self.add_account("acc1")
        self.run_result = {
            "stdout": "__PI_EXIT__ 1\n",
            "stderr": "CUDA out of memory",
            "exit_code": 1,
        }
        _, job = self.req("POST", "/api/jobs", {"script": "bench_matmul.py"})
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["exit_code"], 1)
        acc = self.store.get("acc1")
        self.assertEqual(acc.consecutive_failures, 1)
        self.assertGreater(acc.cooldown_until, time.time() - 1)

        # 下一个任务应该因为退避而拿不到号
        _, job2 = self.req("POST", "/api/jobs", {"script": "bench_matmul.py"})
        done2 = self.wait_job(job2["id"])
        self.assertEqual(done2["status"], "no_account")
        self.assertIn("退避中", done2["error"])

    def test_reset_account_clears_backoff(self):
        self.login()
        self.add_account("acc1")
        acc = self.store.get("acc1")
        sch.on_failure(acc, "boom")
        self.store.update(acc)
        code, data = self.req("POST", "/api/accounts/acc1/reset")
        self.assertEqual((code, data["ok"]), (200, True))
        acc = self.store.get("acc1")
        self.assertEqual((acc.consecutive_failures, acc.cooldown_until), (0, 0.0))

    def test_rejects_script_outside_allowlist(self):
        self.login()
        self.add_account("acc1")
        code, data = self.req("POST", "/api/jobs", {"script": "../../etc/passwd"})
        self.assertEqual(code, 400)
        self.assertIn("白名单", data["error"])

    def test_non_string_script_is_400_not_500(self):
        self.login()
        for source in ({"kind": "script", "script": {"a": 1}}, {"kind": "script", "script": ["x"]}):
            code, data = self.req("POST", "/api/jobs", {"source": source})
            self.assertEqual(code, 400, data)
            self.assertNotEqual(data.get("error_code"), "internal")

    def test_rejects_bad_argv_and_out_override(self):
        self.login()
        for argv in (["--out", "/tmp/x"], ["; rm -rf /"], ["$(id)"], ["--size", "1;id"]):
            code, data = self.req("POST", "/api/jobs", {"script": "env_report.py", "argv": argv})
            self.assertEqual(code, 400, f"{argv} 应被拒绝")
        self.assertEqual(self.run_calls, [])

    def test_worker_survives_runner_exception(self):
        self.login()
        self.add_account("acc1", "a1@x")
        self.add_account("acc2", "a2@x")

        def boom(token, code, accelerator, timeout):
            self.run_calls.append(token)
            raise RuntimeError("allocate failed: HTTP 412")

        self.app._run_code = boom
        _, job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        done = self.wait_job(job["id"])
        self.assertEqual(done["status"], "failed")
        self.assertIn("412", done["error"])
        # 账号必须放回池子（holders 不能泄漏，否则它永远"占用中"）
        _, ov = self.req("GET", "/api/overview")
        self.assertFalse(any(a["holding"] for a in ov["accounts"]))

        self.app._run_code = lambda *a, **k: {
            "stdout": "__PI_EXIT__ 0\n",
            "stderr": "",
            "exit_code": 0,
        }
        acc = self.store.get("acc1")
        acc.cooldown_until = 0.0
        self.store.update(acc)
        acc2 = self.store.get("acc2")
        acc2.cooldown_until = 0.0
        self.store.update(acc2)
        _, job2 = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.assertEqual(self.wait_job(job2["id"])["status"], "ok", "一个账号炸了不能让队列停摆")

    def test_output_tail_is_scrubbed(self):
        """脚本万一打印了 token，日志里必须是打码的。"""
        self.login()
        self.add_account("acc1")
        self.run_result = {
            "stdout": "leaked ya29.SECRETVALUE1234567890abc\n__PI_EXIT__ 0\n",
            "stderr": "",
            "exit_code": 0,
        }
        _, job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        done = self.wait_job(job["id"])
        self.assertNotIn("SECRETVALUE", json.dumps(done))
        self.assertIn("ya29.", done["tail"])

    # —— 安全加固 ——

    def test_security_headers_and_csp_nonce(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/")
        resp = conn.getresponse()
        body = resp.read().decode()
        hdrs = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        csp = hdrs["content-security-policy"]
        m = re.search(r"script-src 'nonce-([^']+)'", csp)
        self.assertIsNotNone(
            m, "CSP 的 nonce 必须带单引号（'nonce-xxx'）；裸 nonce-xxx 浏览器不认，内联脚本会被拦掉"
        )
        nonce = m.group(1)
        self.assertIn(f"style-src 'nonce-{nonce}'", csp, "style-src 的 nonce 同样必须带单引号")
        self.assertIn(
            "style-src-attr 'unsafe-inline'",
            csp,
            '页面用 style="..." 属性，CSP3 下必须单独放行 style-src-attr',
        )
        self.assertIn(
            f'<script nonce="{nonce}">', body, "CSP nonce 必须真的挂在 script 上，否则页面会白屏"
        )
        self.assertIn(f'<style nonce="{nonce}">', body)
        self.assertEqual(hdrs["x-frame-options"], "DENY")
        self.assertEqual(hdrs["referrer-policy"], "no-referrer")
        self.assertIn("default-src 'none'", csp)
        self.assertNotIn("python", hdrs.get("server", "").lower(), "别把服务端版本喷出去")
        self.assertNotIn("secure", hdrs.get("server", "").lower())

    def test_hsts_and_secure_cookie_behind_https_proxy(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        body = json.dumps({"password": PASSWORD}).encode()
        conn.request(
            "POST",
            "/api/login",
            body=body,
            headers={"Content-Type": "application/json", "X-Forwarded-Proto": "https"},
        )
        resp = conn.getresponse()
        resp.read()
        cookie = resp.getheader("Set-Cookie")
        hdrs = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        self.assertIn("Secure", cookie, "HTTPS 上 Cookie 必须带 Secure")
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertIn("max-age=31536000", hdrs["strict-transport-security"])

    def test_body_too_large_rejected(self):
        self.login()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        payload = json.dumps(
            {"script": "env_report.py", "argv": ["x" * (aa.MAX_BODY_BYTES + 100)]}
        ).encode()
        conn.request(
            "POST",
            "/api/jobs",
            body=payload,
            headers={
                "Content-Type": "application/json",
                aa.CSRF_HEADER: "1",
                "Cookie": self.cookie,
            },
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 413)

    def test_transfer_encoding_rejected(self):
        """chunked 请求体不能被当成 0 长度；否则残留 chunk 会污染下一条请求。"""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest("POST", "/api/login")
        conn.putheader("Transfer-Encoding", "chunked")
        conn.putheader("Content-Type", "application/json")
        conn.endheaders()
        conn.send(b"2\r\n{}\r\n0\r\n\r\n")
        resp = conn.getresponse()
        body = json.loads(resp.read())
        conn.close()
        self.assertEqual(resp.status, 400)
        self.assertEqual(body["error_code"], "unsupported_transfer_encoding")

    def test_trust_proxy_uses_cf_ip_for_lockout(self):
        self.httpd.RequestHandlerClass.trust_proxy = True
        for _ in range(aa.LOGIN_MAX_FAILS):
            self.req("POST", "/api/login", {"password": "nope"}, headers_ip="203.0.113.7")
        code, _ = self.req("POST", "/api/login", {"password": PASSWORD}, headers_ip="203.0.113.7")
        self.assertEqual(code, 429, "同一真实 IP 反复失败必须被锁")
        code, _ = self.req("POST", "/api/login", {"password": PASSWORD}, headers_ip="198.51.100.9")
        self.assertEqual(
            code, 200, "另一个真实 IP 不该被连坐（拿不到 CF 头就都是 127.0.0.1，那样会一起锁死）"
        )

    def test_login_attempt_reservation_is_atomic(self):
        """并发请求不能同时挤过 login_allowed；名额必须在校验前原子占用。"""
        n = 20
        barrier = threading.Barrier(n)
        results: list[bool] = []

        def worker():
            barrier.wait(5)
            results.append(self.app.login_allowed("192.0.2.55"))

        threads = [threading.Thread(target=worker) for _ in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertEqual(
            sum(results),
            aa.LOGIN_MAX_FAILS,
            f"最多只应有 {aa.LOGIN_MAX_FAILS} 个并发尝试被放行：{results}",
        )

    def test_method_not_allowed_does_not_leak_pending_cookie(self):
        self.login()
        issued = int(time.time()) - aa.SESSION_IDLE_S // 2
        expires = int(time.time()) + 3600
        old = f"{issued}.{expires}.{self.app.auth._sign(issued, expires)}"
        cookie = f"{aa.SESSION_COOKIE}={old}"
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/overview", headers={"Cookie": cookie})
        resp = conn.getresponse()
        resp.read()
        self.assertIsNotNone(resp.getheader("Set-Cookie"), "前提：GET 触发了续期")
        conn.request("PUT", "/api/overview", headers={"Cookie": cookie})
        resp2 = conn.getresponse()
        resp2.read()
        self.assertEqual(resp2.status, 405)
        self.assertIsNone(
            resp2.getheader("Set-Cookie"), "405 不能把上一条请求的续期 Cookie 再发一次"
        )
        conn.close()

    def test_idle_session_rejected(self):
        self.login()
        issued = int(time.time()) - aa.SESSION_IDLE_S - 60
        expires = int(time.time()) + 3600
        self.cookie = (
            f"{aa.SESSION_COOKIE}={issued}.{expires}.{self.app.auth._sign(issued, expires)}"
        )
        code, data = self.req("GET", "/api/overview")
        self.assertEqual(code, 401)
        self.assertIn("会话已失效", data["error"])

    def test_session_renewed_on_activity(self):
        self.login()
        issued = int(time.time()) - aa.SESSION_IDLE_S // 2
        expires = int(time.time()) + 3600
        old = f"{issued}.{expires}.{self.app.auth._sign(issued, expires)}"
        self.cookie = f"{aa.SESSION_COOKIE}={old}"
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/overview", headers={"Cookie": self.cookie})
        resp = conn.getresponse()
        resp.read()
        new_cookie = resp.getheader("Set-Cookie")
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertIn(f"Max-Age={aa.SESSION_TTL_S}", new_cookie or "")
        self.assertNotEqual(new_cookie.split(";")[0].split("=")[1], old, "活动中的会话应滑动续期")

    def test_logout_revokes_renewed_cookie_family(self):
        self.login()
        issued = int(time.time()) - aa.SESSION_IDLE_S // 2
        expires = int(time.time()) + 3600
        old = f"{issued}.{expires}.{self.app.auth._sign(issued, expires)}"
        renewed = self.app.auth.renew(old)
        self.assertEqual(self.app.auth.check(old), "ok")
        self.app.auth.revoke(renewed)
        self.assertIn(
            self.app.auth.check(old),
            ("revoked", "bad"),
            "登出必须撤销同一会话续期前的副本，而不只是当前 Cookie 字符串",
        )

    def test_logout_revocation_survives_process_restart(self):
        cookie = self.app.auth.issue()
        self.app.auth.revoke(cookie)
        fresh = aa.Auth(self.vault)  # 模拟 admin 重启后新建 Auth
        self.assertEqual(
            fresh.check(cookie), "bad", "登出后轮换签名密钥，旧 Cookie 在重启后也必须失效"
        )

    def test_short_password_rejected(self):
        with self.assertRaises(ValueError):
            self.app.auth.set_password("short")

    # —— 改口令 ——

    def test_change_password_requires_login(self):
        code, _ = self.req(
            "POST",
            "/api/password",
            {"current_password": PASSWORD, "new_password": "new-password-456"},
        )
        self.assertEqual(code, 401)

    def test_change_password_requires_csrf(self):
        self.login()
        code, data = self.req(
            "POST",
            "/api/password",
            {"current_password": PASSWORD, "new_password": "new-password-456"},
            csrf=False,
        )
        self.assertEqual(code, 403)
        self.assertEqual(data["error_code"], "csrf_missing")
        self.assertTrue(self.app.auth.verify_password(PASSWORD), "CSRF 失败不能改口令")

    def test_change_password_rejects_wrong_current(self):
        self.login()
        code, data = self.req(
            "POST",
            "/api/password",
            {"current_password": "not-the-password", "new_password": "new-password-456"},
        )
        self.assertEqual(code, 403)
        self.assertEqual(data["error_code"], "wrong_password")
        self.assertTrue(self.app.auth.verify_password(PASSWORD), "旧口令错误不能改口令")
        self.assertFalse(self.app.auth.verify_password("new-password-456"))

    def test_change_password_validates_new_password(self):
        self.login()
        cases = [
            ("short", "password_too_short"),
            (PASSWORD, "password_unchanged"),
            ("x" * (aa.MAX_PASSWORD_LEN + 1), "password_too_long"),
        ]
        for new, expected in cases:
            code, data = self.req(
                "POST", "/api/password", {"current_password": PASSWORD, "new_password": new}
            )
            self.assertEqual(code, 400, data)
            self.assertEqual(data["error_code"], expected)
            self.assertTrue(self.app.auth.verify_password(PASSWORD), "校验失败不能改口令")

    def test_change_password_rotates_sessions_and_syncs_plaintext(self):
        new_password = "new-password-456"
        # 模拟运维维护了明文条目：轮换后必须同步，否则 cred.py get 会拿到旧口令。
        self.vault.put("admin/web-password", {"text": PASSWORD})
        self.login()
        old_cookie = self.cookie
        self.assertIsNotNone(old_cookie)

        code, data = self.req(
            "POST", "/api/password", {"current_password": PASSWORD, "new_password": new_password}
        )
        self.assertEqual(code, 200, data)
        self.assertTrue(self.app.auth.verify_password(new_password))
        self.assertFalse(self.app.auth.verify_password(PASSWORD))
        self.assertEqual(self.vault.get("admin/web-password")["text"], new_password)

        # 伪造一条指向旧 Cookie 的请求：签名密钥已轮换，必须 401。
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/overview", headers={"Cookie": old_cookie})
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 401, "改口令后旧会话必须失效")

        # 当前会话拿到新 Cookie，仍可继续用。
        code, _ = self.req("GET", "/api/overview")
        self.assertEqual(code, 200)
        # 旧口令登录失败，新口令登录成功。
        code, _ = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 401)
        code, _ = self.req("POST", "/api/login", {"password": new_password})
        self.assertEqual(code, 200)

        audit = self.audit_path.read_text()
        self.assertIn('"event": "password_change"', audit)
        self.assertNotIn(PASSWORD, audit)
        self.assertNotIn(new_password, audit)

    def test_set_password_updates_existing_plaintext_entry(self):
        self.vault.put("admin/web-password", {"text": PASSWORD})
        self.app.auth.set_password("another-password-789")
        self.assertEqual(self.vault.get("admin/web-password")["text"], "another-password-789")

    def test_audit_log_records_actions(self):
        self.login()
        self.add_account("acc1")
        self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.req("POST", "/api/login", {"password": "bad"})
        text = self.audit_path.read_text()
        for event in ("login_ok", "job_submit", "login_fail"):
            self.assertIn(f'"event": "{event}"', text)
        self.assertNotIn(PASSWORD, text, "审计日志不能记口令")

    def test_static_ui_served(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/")
        resp = conn.getresponse()
        body = resp.read().decode()
        self.assertEqual(resp.status, 200)
        self.assertIn("colab-lab", body)
        self.assertIn("修改管理员口令", body)
        self.assertIn("运行日志", body)
        self.assertIn("租约时长", body)
        self.assertIn("leaseRows", body)
        self.assertIn("X-Frame-Options", str(resp.getheaders()))
        conn.close()

    def test_overview_includes_rotation_snapshot(self):
        # 调度层控制器挂在 overview 的 rotation 键上；测试里没有控制器
        # 时它是 None，但键必须在，UI 才能稳定地读同一份快照。
        self.login()
        _, ov = self.req("GET", "/api/overview")
        self.assertIn("rotation", ov)
        self.assertIsNone(ov["rotation"])
        self.assertIn("leases", ov)
        self.assertIsInstance(ov["leases"], list)

    def test_check_optional_deps_reports_status(self):
        # 自检本身不能把 OAuth 模块 import 进来（懒加载）。注意：全量运行时
        # 其它测试模块可能已经 import 过这些模块，所以断言的是“调用前后没有
        # 新增”，而不是“从来没 import 过”。
        def _oauth_mods():
            return {
                m
                for m in sys.modules
                if m in ("mcp_server_colab_exec", "google_auth_oauthlib")
                or m.startswith(("mcp_server_colab_exec.", "google_auth_oauthlib."))
            }

        # 可选依赖是否真的缺失，以独立探测为准（须在懒加载快照前完成，
        # 避免探测本身的副作用污染 before/after 对比）。check_optional_deps
        # 的语义是“缺失就报 missing、不阻止启动”，不是环境必装。
        import importlib.util
        import shutil

        actually_missing = {
            name
            for name in ("google_auth_oauthlib", "mcp_server_colab_exec")
            if importlib.util.find_spec(name) is None
        }
        if shutil.which("rclone") is None:
            actually_missing.add("rclone")
        if shutil.which("go") is None:
            actually_missing.add("go")

        before = _oauth_mods()
        deps = aa.check_optional_deps()
        # 懒加载是无条件不变量：无论依赖装没装，自检都不能新增 import。
        self.assertEqual(before, _oauth_mods())
        self.assertIn("google_auth_oauthlib", deps)
        self.assertIn("mcp_server_colab_exec", deps)
        self.assertIn("rclone", deps)
        self.assertIn("go", deps)
        self.assertEqual(
            set(deps), {"google_auth_oauthlib", "mcp_server_colab_exec", "rclone", "go"}
        )
        # 状态必须与真实安装情况一致：真缺失才许报 missing，真装了必须报
        # 版本（或模块在、发行元数据不在时的 "installed" 回退）。这样缺失
        # 环境不误报失败，已装环境也不会被“报 missing”蒙混过关。
        for name, status in deps.items():
            self.assertTrue(status, f"{name} 状态不应为空")
            if name in actually_missing:
                self.assertTrue(
                    status.startswith("missing"), f"{name} 真缺失时应报 missing，实际 {status!r}"
                )
            else:
                self.assertNotIn("missing", status, name)
        for name in ("google_auth_oauthlib", "mcp_server_colab_exec"):
            if name not in actually_missing:
                status = deps[name]
                self.assertTrue(
                    status == "installed" or status.startswith("v"),
                    f"{name} 已安装时应报版本，实际 {status!r}",
                )
        if actually_missing:
            # 版本格式之外的不变量上面已验；缺可选依赖的环境里没有完整
            # 版本状态可断言，明确 skip 而不是误报 FAIL。
            self.skipTest(
                f"可选依赖未安装，跳过完整版本状态断言: {sorted(actually_missing)}（deps={deps}）"
            )

    def test_oauth_start_missing_dep_raises_actionable_error(self):
        blocked = (
            "google_auth_oauthlib",
            "google_auth_oauthlib.flow",
            "mcp_server_colab_exec",
            "mcp_server_colab_exec.colab_runtime",
        )
        saved = {name: sys.modules.get(name) for name in blocked}
        try:
            for name in blocked:
                sys.modules[name] = None
            with self.assertRaises(RuntimeError) as ctx:
                self.app.oauth_start()
            self.assertIn("pip install -r requirements.txt", str(ctx.exception))
        finally:
            for name, mod in saved.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod


class RoutesTableTest(unittest.TestCase):
    """路由表本身的结构回归：条数、去重、pattern 可编译、handler 存在、
    公开路由集合不变。路由行为由 test_admin_extended 等 HTTP 套件覆盖。"""

    def test_routes_table_complete(self):
        self.assertEqual(len(aa.ROUTES), 63)
        seen = set()
        for method, pattern, name, needs_auth in aa.ROUTES:
            self.assertIn(method, ("GET", "POST", "DELETE"), pattern)
            self.assertNotIn((method, pattern), seen, f"duplicate route {method} {pattern}")
            seen.add((method, pattern))
            re.compile(pattern)  # 无效正则会直接抛错
            self.assertTrue(hasattr(aa.Handler, name), name)
            self.assertIsInstance(needs_auth, bool)
        public = {(m, p) for (m, p, _n, a) in aa.ROUTES if not a}
        self.assertEqual(
            public,
            {
                ("GET", "/"),
                ("GET", "/index\\.html"),
                ("GET", "/api/session"),
                ("POST", "/api/login"),
                ("POST", "/v1/executor/claim"),
            },
        )

    def test_route_patterns_match_their_paths(self):
        # 每个精确路径路由的 pattern 必须 fullmatch 它自己的路径；
        # 正则路由至少要能匹配一个符合格式的示例路径。
        examples = {
            "/api/leases/([0-9a-f]{12})": "/api/leases/abcdef012345",
            "/api/uploads/([0-9a-f]{12})": "/api/uploads/abcdef012345",
            "/api/jobs/([0-9a-f]{12})/artifact": "/api/jobs/abcdef012345/artifact",
            "/api/jobs/([0-9a-f]{12})/log": "/api/jobs/abcdef012345/log",
            "/api/jobs/([0-9a-f]{12})/cancel": "/api/jobs/abcdef012345/cancel",
            "/api/jobs/([0-9a-f]{12})": "/api/jobs/abcdef012345",
            "/api/accounts/([a-z0-9_-]{1,32})/toggle": "/api/accounts/foo-bar_1/toggle",
            "/api/accounts/([a-z0-9_-]{1,32})/test": "/api/accounts/foo-bar_1/test",
            "/api/accounts/([a-z0-9_-]{1,32})/reset": "/api/accounts/foo-bar_1/reset",
            "/api/accounts/([a-z0-9_-]{1,32})": "/api/accounts/foo-bar_1",
            "/api/pools/([a-z0-9_-]+)": "/api/pools/acme-1",
            "/api/pools/([a-z0-9_-]+)/([0-9A-Za-z_.-]{1,128})/stop": "/api/pools/kaggle/L1-2_3/stop",
            "/api/pools/([a-z0-9_-]+)/([0-9A-Za-z_.-]{1,128})/takeover": "/api/pools/kaggle/L1-2_3/takeover",
            "/api/pools/([a-z0-9_-]+)/([0-9A-Za-z_.-]{1,128})/sentinel": "/api/pools/kaggle/L1-2_3/sentinel",
            "/api/pools/([a-z0-9_-]+)/accounts": "/api/pools/kaggle/accounts",
            "/api/pools/([a-z0-9_-]+)/accounts/([a-z0-9_-]{1,32})/toggle":
                "/api/pools/kaggle/accounts/alice/toggle",
            "/api/pools/([a-z0-9_-]+)/accounts/([a-z0-9_-]{1,32})/test":
                "/api/pools/kaggle/accounts/alice/test",
            "/api/pools/([a-z0-9_-]+)/accounts/([a-z0-9_-]{1,32})":
                "/api/pools/kaggle/accounts/alice",
        }
        for _method, pattern, _name, _auth in aa.ROUTES:
            sample = examples.get(pattern, pattern.replace("\\.", "."))
            self.assertIsNotNone(re.fullmatch(pattern, sample), pattern)


if __name__ == "__main__":
    unittest.main(verbosity=2)
