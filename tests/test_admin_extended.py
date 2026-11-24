#!/usr/bin/env python3
"""后台扩展测试：上传、CPU 双后端、取消、产物、错误码。

GPU 一律用注入的假 token_for / run_code；CPU 用例额外把这两个换成抛异常的炸弹，
从代码层面锁死“CPU 不碰 Colab 账号/配额”。整组测试离线。
"""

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
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"


class AdminExtendedTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.uploads = upload_store.UploadStore(base / "uploads")
        self.log_dir = base / "logs"

        self.run_calls: list[dict] = []
        self.run_result = {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0}

        def fake_run_code(token, code, accelerator, timeout, abort=None):
            self.run_calls.append(
                {"token": token, "code": code, "accelerator": accelerator, "timeout": timeout}
            )
            return self.run_result

        self.cpu_calls: list[dict] = []
        self.cpu_impl = self._default_cpu_impl

        def fake_cpu_run(
            src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn, abort
        ):
            self.cpu_calls.append(
                {
                    "src": src,
                    "name": name,
                    "argv": list(argv),
                    "workdir": str(workdir),
                    "timeout": timeout,
                    "limits": limits,
                    "abort": abort,
                }
            )
            return self.cpu_impl(
                src,
                name,
                argv,
                workdir=workdir,
                timeout=timeout,
                artifact_path=artifact_path,
                limits=limits,
                on_spawn=on_spawn,
                abort=abort,
            )

        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=fake_run_code,
            probe=lambda token: {"verdict": "AUTH_OK", "reason": "假探针", "entries": 0},
            cpu_run=fake_cpu_run,
            min_interval_s=0.0,
            job_timeout=30,
            cpu_workers=1,
            cpu_timeout=5,
            max_upload_bytes=64 * 1024,
            upload_budget_bytes=1024 * 1024,
            upload_ttl_days=30,
            cpu_work_root=base / "work",
            keep_workdir=False,
            log_dir=self.log_dir,
            job_log_dir=self.log_dir / "jobs",
        )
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

    @staticmethod
    def _default_cpu_impl(
        src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn, abort
    ):
        Path(artifact_path).write_text(json.dumps({"cpu": True, "argv": argv}))
        return {
            "stdout": "CPU-OK\n",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "duration_s": 0.01,
            "truncated": False,
        }

    # —— HTTP 工具 ——

    def req(self, method, path, body=None, csrf=True, headers=None, raw=False):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = {"Content-Type": "application/json", **(headers or {})}
        if csrf:
            hdrs[aa.CSRF_HEADER] = "1"
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        payload = (
            body
            if isinstance(body, bytes)
            else (json.dumps(body).encode() if body is not None else None)
        )
        conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        set_cookie = resp.getheader("Set-Cookie")
        if set_cookie and set_cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = set_cookie.split(";")[0]
        result_headers = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        if raw:
            return resp.status, result_headers, data
        try:
            return resp.status, json.loads(data)
        except json.JSONDecodeError:
            return resp.status, {"_raw": data.decode(errors="replace")}

    def login(self):
        code, data = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, data)

    def add_account(self, slug: str):
        self.vault.put(f"colab/account/{slug}", {"token": f"tok-{slug}"})
        self.store.upsert(sch.Account(slug=slug, email=f"{slug}@x"))

    def wait_status(
        self, job_id: str, wanted=("ok", "failed", "cancelled", "no_account"), timeout=10.0
    ) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            job = self.store.find_job(job_id)
            if job and job.get("status") in wanted:
                return job
            time.sleep(0.03)
        self.fail(f"任务 {job_id} 没有进入 {wanted}，当前 {self.store.find_job(job_id)}")

    def wait_until(self, predicate, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("等待条件超时")

    def upload(self, filename="train.py", code="print('upload')\n"):
        code_, data = self.req("POST", "/api/uploads", {"filename": filename, "code": code})
        self.assertEqual(code_, 201, data)
        return data

    # —— 上传 API ——

    def test_upload_roundtrip_list_detail_delete(self):
        self.login()
        meta = self.upload("train.py", "print('hello')\n")
        self.assertRegex(meta["id"], r"^[0-9a-f]{12}$")
        self.assertEqual(meta["filename"], "train.py")
        self.assertEqual(meta["size"], len("print('hello')\n"))
        self.assertEqual(len(meta["sha256"]), 64)

        code, listing = self.req("GET", "/api/uploads")
        self.assertEqual(code, 200)
        self.assertIn(meta["id"], [u["id"] for u in listing["uploads"]])
        self.assertEqual(listing["used_bytes"], meta["size"])

        code, detail = self.req("GET", f"/api/uploads/{meta['id']}")
        self.assertEqual(code, 200)
        self.assertIn("print('hello')", detail["preview"])
        self.assertEqual(detail["used_by"], [])
        self.assertNotIn("token", json.dumps(detail).lower())

        code, data = self.req("DELETE", f"/api/uploads/{meta['id']}")
        self.assertEqual((code, data["ok"]), (200, True))
        code, data = self.req("GET", f"/api/uploads/{meta['id']}")
        self.assertEqual(code, 404)
        self.assertEqual(data["error_code"], "unknown_upload")
        self.assertIn("request_id", data)

    def test_upload_base64_and_validation_errors(self):
        import base64

        self.login()
        code, meta = self.req(
            "POST",
            "/api/uploads",
            {"filename": "b64.py", "code_b64": base64.b64encode(b"print(64)\n").decode()},
        )
        self.assertEqual(code, 201, meta)
        self.assertEqual(meta["size"], len("print(64)\n"))

        cases = [
            ({"filename": "x.sh", "code": "echo hi\n"}, "invalid_ext"),
            ({"filename": "../x.py", "code": "print(1)\n"}, "invalid_filename"),
            ({"filename": "x.py", "code": " " * 3}, "empty_source"),
            (
                {"filename": "x.py", "code": "a" * (self.app.max_upload_bytes + 1)},
                "upload_too_large",
            ),
        ]
        for body, expected in cases:
            code, data = self.req("POST", "/api/uploads", body)
            self.assertEqual(code, 400, (body, data))
            self.assertEqual(data["error_code"], expected)

    def test_upload_auth_csrf_media_and_body_limit(self):
        code, data = self.req("POST", "/api/uploads", {"filename": "a.py", "code": "x\n"})
        self.assertEqual(code, 401)
        self.assertIn("未登录", data["error"])

        self.login()
        code, data = self.req(
            "POST", "/api/uploads", {"filename": "a.py", "code": "x\n"}, csrf=False
        )
        self.assertEqual(code, 403)
        self.assertIn(aa.CSRF_HEADER, data["error"])

        code, data = self.req(
            "POST",
            "/api/uploads",
            {"filename": "a.py", "code": "x\n"},
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(code, 415)
        self.assertEqual(data["error_code"], "unsupported_media_type")

        too_big = json.dumps(
            {"filename": "a.py", "code": "a" * (self.app.max_upload_bytes * 4 + 9000)}
        ).encode()
        code, data = self.req("POST", "/api/uploads", too_big)
        self.assertEqual(code, 413)
        self.assertEqual(data["error_code"], "body_too_large")

    def test_upload_preview_scrubs_token(self):
        self.login()
        meta = self.upload("leak.py", "TOKEN = 'ya29.SECRETVALUE1234567890abcdef'\n")
        _, detail = self.req("GET", f"/api/uploads/{meta['id']}")
        self.assertNotIn("SECRETVALUE", detail["preview"])
        self.assertIn("ya29.", detail["preview"])

    def test_delete_upload_in_use_is_conflict(self):
        self.login()
        self.add_account("acc1")
        meta = self.upload("busy.py", "print(1)\n")
        started = threading.Event()
        release = threading.Event()

        def blocking(token, code, accelerator, timeout, abort=None):
            started.set()
            release.wait(5)
            return {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0}

        self.app._run_code = blocking
        code, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "gpu", "source": {"kind": "upload", "upload_id": meta["id"]}},
        )
        self.assertEqual(code, 200, job)
        self.wait_until(started.is_set)
        code, data = self.req("DELETE", f"/api/uploads/{meta['id']}")
        self.assertEqual(code, 409)
        self.assertEqual(data["error_code"], "upload_in_use")
        release.set()
        self.assertEqual(self.wait_status(job["id"])["status"], "ok")

    # —— CPU 双后端：核心断言是“绝不碰账号” ——

    def test_cpu_job_never_touches_accounts_or_tokens(self):
        # CPU 任务不能新 import 账号/远端模块。注意：全量运行时其它测试模块
        # 可能已经 import 过 mcp_server_colab_exec，所以断言“调用前后没有新增”。
        mods_before = {m for m in sys.modules if m in ("mcp_server_colab_exec", "google.colab")}
        self.login()
        self.add_account("acc1")
        self.add_account("acc2")
        a2 = self.store.get("acc2")
        a2.consecutive_failures = 2
        a2.cooldown_until = time.time() + 600
        a2.last_error = "退避中"
        self.store.update(a2)
        before = {
            a.slug: (a.last_used, a.consecutive_failures, a.cooldown_until, a.last_error)
            for a in self.store.accounts()
        }

        def bomb(*args, **kwargs):
            raise AssertionError("CPU 任务不许取 token / 调远端")

        self.app._token_for = bomb
        self.app._run_code = bomb
        code, job = self.req(
            "POST",
            "/api/jobs",
            {
                "device": "cpu",
                "source": {"kind": "script", "script": "env_report.py"},
                "argv": ["--skip-net"],
            },
        )
        self.assertEqual(code, 200, job)
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "ok", done)
        self.assertEqual(done["account"], None)
        self.assertEqual(done["executor"], "local")
        self.assertEqual(done["device"], "cpu")
        self.assertEqual(done["accelerator"], None)
        self.assertEqual(self.run_calls, [], "CPU 绝不能调 run_code")

        after = {
            a.slug: (a.last_used, a.consecutive_failures, a.cooldown_until, a.last_error)
            for a in self.store.accounts()
        }
        self.assertEqual(before, after, "CPU 任务不能改任何账号状态")
        _, ov = self.req("GET", "/api/overview")
        self.assertFalse(any(a["holding"] for a in ov["accounts"]))
        mods_after = {m for m in sys.modules if m in ("mcp_server_colab_exec", "google.colab")}
        self.assertEqual(mods_before, mods_after, "CPU 任务不能新 import 账号/远端模块")

    def test_cpu_failure_does_not_change_scheduling(self):
        self.login()
        self.add_account("acc1")
        self.cpu_impl = lambda *a, **k: {
            "stdout": "",
            "stderr": "boom",
            "exit_code": 2,
            "timed_out": False,
            "duration_s": 0.01,
            "truncated": False,
        }
        _, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.wait_status(job["id"])["status"], "failed")
        acc = self.store.get("acc1")
        self.assertEqual(acc.consecutive_failures, 0)
        self.assertEqual(acc.cooldown_until, 0.0)

        _, job2 = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        done2 = self.wait_status(job2["id"])
        self.assertEqual(done2["status"], "ok")
        self.assertEqual(done2["account"], "acc1")
        self.assertEqual(len(self.run_calls), 1)

    def test_upload_source_runs_on_cpu_and_artifact_downloads(self):
        self.login()
        meta = self.upload("hello.py", "print('hello-cpu')\n")
        code, job = self.req(
            "POST",
            "/api/jobs",
            {
                "device": "cpu",
                "source": {"kind": "upload", "upload_id": meta["id"]},
                "timeout_s": 3,
            },
        )
        self.assertEqual(code, 200, job)
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertEqual(done["source"]["filename"], "hello.py")

        code, data = self.req("GET", f"/api/jobs/{job['id']}")
        self.assertEqual(code, 200)
        self.assertEqual(data["device"], "cpu")
        self.assertEqual(data["executor"], "local")
        self.assertIsInstance(data["artifact"], dict)
        self.assertIn("name", data["artifact"])

        code, headers, raw = self.req("GET", f"/api/jobs/{job['id']}/artifact", raw=True)
        self.assertEqual(code, 200)
        self.assertEqual(headers["content-type"], "application/octet-stream")
        self.assertIn("attachment", headers["content-disposition"])
        artifact = json.loads(raw)
        self.assertTrue(artifact["cpu"])
        self.assertEqual(artifact["argv"][-2], "--out")
        self.assertTrue(artifact["argv"][-1].endswith("out.json"))
        self.assertEqual(done["artifact_size"], len(raw))

    def test_cpu_concurrency_is_bounded(self):
        self.login()
        active = 0
        peak = 0
        lock = threading.Lock()

        def slow(src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn, abort):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.3)
            Path(artifact_path).write_text(json.dumps({"ok": True}))
            with lock:
                active -= 1
            return {
                "stdout": "slow-ok\n",
                "stderr": "",
                "exit_code": 0,
                "timed_out": False,
                "duration_s": 0.3,
                "truncated": False,
            }

        self.app._cpu_run = slow
        ids = []
        for _ in range(3):
            code, job = self.req(
                "POST",
                "/api/jobs",
                {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
            )
            self.assertEqual(code, 200)
            ids.append(job["id"])
        for job_id in ids:
            self.assertEqual(self.wait_status(job_id)["status"], "ok")
        self.assertEqual(peak, 1, "cpu_workers=1 时峰值并发只能是 1")

    def test_cancel_queued_cpu_job_never_runs(self):
        self.login()
        started = threading.Event()
        release = threading.Event()

        def blocking(src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn, abort):
            self.cpu_calls.append({"src": src, "argv": list(argv)})
            started.set()
            release.wait(5)
            Path(artifact_path).write_text(json.dumps({"first": True}))
            return {
                "stdout": "first\n",
                "stderr": "",
                "exit_code": 0,
                "timed_out": False,
                "duration_s": 0.1,
                "truncated": False,
            }

        self.app._cpu_run = blocking
        _, first = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.wait_until(started.is_set)
        _, second = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.store.find_job(second["id"])["status"], "queued")

        code, data = self.req("POST", f"/api/jobs/{second['id']}/cancel", {})
        self.assertEqual((code, data["status"]), (200, "cancelled"))
        self.assertEqual(self.store.find_job(second["id"])["status"], "cancelled")
        self.assertEqual(len(self.cpu_calls), 1, "排队中被取消的任务不能再执行")

        release.set()
        self.assertEqual(self.wait_status(first["id"])["status"], "ok")

    def test_cancel_running_cpu_job_sets_abort(self):
        self.login()
        started = threading.Event()

        def waiting(src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn, abort):
            started.set()
            while not abort.wait(0.05):
                pass
            return {
                "stdout": "",
                "stderr": "",
                "exit_code": -15,
                "timed_out": False,
                "duration_s": 0.1,
                "truncated": False,
            }

        self.app._cpu_run = waiting
        _, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.wait_until(started.is_set)
        code, data = self.req("POST", f"/api/jobs/{job['id']}/cancel", {})
        self.assertEqual((code, data["status"]), (200, "cancelled"))
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "cancelled")
        self.assertEqual(done["exit_code"], -15)
        self.assertNotIn(job["id"], self.app._cancel_requested)
        self.assertNotIn(job["id"], self.app._procs)

    def test_cancel_running_gpu_is_marking_then_cancelled(self):
        self.login()
        self.add_account("acc1")
        started = threading.Event()
        release = threading.Event()

        def blocking(token, code, accelerator, timeout, abort=None):
            started.set()
            release.wait(5)
            return {"stdout": "__PI_EXIT__ 0\n", "stderr": "", "exit_code": 0}

        self.app._run_code = blocking
        _, job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.wait_until(started.is_set)
        code, data = self.req("POST", f"/api/jobs/{job['id']}/cancel", {})
        self.assertEqual((code, data["status"]), (200, "cancelling"))
        self.assertEqual(self.store.find_job(job["id"])["status"], "cancelling")
        acc_before = self.store.get("acc1").consecutive_failures

        release.set()
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "cancelled")
        self.assertEqual(
            self.store.get("acc1").consecutive_failures, acc_before, "取消不算账号失败"
        )
        self.assertEqual(self.app._holders, {})
        self.assertEqual(self.store.get("acc1").last_error, "")

    def test_cancel_terminal_and_unknown(self):
        self.login()
        self.cpu_impl = lambda *a, **k: {
            "stdout": "ok\n",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "duration_s": 0.01,
            "truncated": False,
        }
        _, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.wait_status(job["id"])["status"], "ok")
        code, data = self.req("POST", f"/api/jobs/{job['id']}/cancel", {})
        self.assertEqual(code, 409)
        self.assertEqual(data["error_code"], "job_finished")
        code, data = self.req("POST", "/api/jobs/abcdef123456/cancel", {})
        self.assertEqual(code, 404)
        self.assertEqual(data["error_code"], "unknown_job")

    # —— GPU 回归与错误码 ——

    def test_legacy_gpu_body_still_uses_account_and_t4(self):
        self.login()
        self.add_account("acc1")
        code, job = self.req(
            "POST", "/api/jobs", {"script": "env_report.py", "argv": ["--size", "8"]}
        )
        self.assertEqual(code, 200)
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertEqual(done["account"], "acc1")
        self.assertEqual(done["device"], "gpu")
        self.assertEqual(done["executor"], "colab")
        self.assertEqual(self.run_calls[0]["accelerator"], "T4")
        self.assertIn("__PI_EXIT__", self.run_calls[0]["code"])
        self.assertIn(f'/tmp/{job["id"]}.json', self.run_calls[0]["code"])

    def test_upload_source_works_on_gpu_and_out_is_server_decided(self):
        self.login()
        self.add_account("acc1")
        meta = self.upload("train.py", "print('gpu-upload')\n")
        code, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "gpu", "source": {"kind": "upload", "upload_id": meta["id"]}},
        )
        self.assertEqual(code, 200, job)
        done = self.wait_status(job["id"])
        self.assertEqual(done["status"], "ok")
        self.assertEqual(len(self.run_calls), 1)
        self.assertIn("gpu-upload", self.run_calls[0]["code"])
        self.assertIn(f'/tmp/{job["id"]}.json', self.run_calls[0]["code"])

    def test_artifact_path_traversal_is_rejected(self):
        self.login()
        self.cpu_impl = lambda *a, **k: {
            "stdout": "",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "duration_s": 0.01,
            "truncated": False,
        }
        _, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.wait_status(job["id"])["status"], "ok")
        self.store.update_job(job["id"], artifact="/etc/passwd")
        code, data = self.req("GET", f"/api/jobs/{job['id']}/artifact")
        self.assertEqual(code, 404)
        self.assertEqual(data["error_code"], "artifact_gone")
        code, data = self.req("GET", f"/api/jobs/{job['id']}")
        self.assertIsNone(data["artifact"])

    def test_job_without_artifact_returns_no_artifact(self):
        self.login()
        self.cpu_impl = lambda *a, **k: {
            "stdout": "",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "duration_s": 0.01,
            "truncated": False,
        }
        _, job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.wait_status(job["id"])["status"], "ok")
        code, data = self.req("GET", f"/api/jobs/{job['id']}/artifact")
        self.assertEqual(code, 404)
        self.assertEqual(data["error_code"], "no_artifact")

    def test_error_bodies_keep_chinese_and_add_codes(self):
        code, data = self.req("GET", "/api/overview")
        self.assertEqual((code, data["error_code"]), (401, "unauthenticated"))
        self.assertIn("未登录", data["error"])
        self.assertRegex(data["request_id"], r"^[0-9a-f]{8}$")

        self.login()
        code, data = self.req("POST", "/api/jobs", {"script": "../../etc/passwd"})
        self.assertEqual(code, 400)
        self.assertEqual(data["error_code"], "script_not_allowed")
        self.assertIn("白名单", data["error"])

        code, data = self.req("GET", "/api/jobs/abcdef123456")
        self.assertEqual((code, data["error_code"]), (404, "unknown_job"))

        code, data = self.req("GET", "/api/jobs?limit=999")
        self.assertEqual((code, data["error_code"]), (400, "bad_query"))

    def test_method_not_allowed(self):
        self.login()
        code, headers, _ = self.req("PUT", "/api/jobs/abcdef123456", {}, raw=True)
        self.assertEqual(code, 405)
        self.assertEqual(headers["allow"], "GET, POST, DELETE")
        code, data = self.req("PATCH", "/api/overview", {})
        self.assertEqual((code, data["error_code"]), (405, "method_not_allowed"))

    def test_job_list_filters_and_overview_config(self):
        self.login()
        self.add_account("acc1")
        _, cpu_job = self.req(
            "POST",
            "/api/jobs",
            {"device": "cpu", "source": {"kind": "script", "script": "env_report.py"}},
        )
        self.assertEqual(self.wait_status(cpu_job["id"])["status"], "ok")
        _, gpu_job = self.req("POST", "/api/jobs", {"script": "env_report.py"})
        self.assertEqual(self.wait_status(gpu_job["id"])["status"], "ok")

        code, data = self.req("GET", "/api/jobs?device=cpu&limit=10")
        self.assertEqual(code, 200)
        self.assertTrue(all(j["device"] == "cpu" for j in data["jobs"]))
        self.assertGreaterEqual(data["total"], 1)

        _, ov = self.req("GET", "/api/overview")
        self.assertEqual(ov["config"]["devices"], ["cpu", "gpu"])
        self.assertEqual(ov["config"]["cpu_workers"], 1)
        self.assertEqual(ov["cpu"]["workers"], 1)
        self.assertIn("queue_len", ov["config"])
        self.assertIn("max_upload_bytes", ov["config"])

    def test_ui_contains_new_controls(self):
        code, headers, body = self.req("GET", "/", raw=True)
        self.assertEqual(code, 200)
        text = body.decode()
        for marker in ('id="jobDevice"', 'id="uploadFile"', "data-cancel", 'id="sourceKind"'):
            self.assertIn(marker, text)
        self.assertIn("CPU", text)

    def test_error_response_closes_connection(self):
        """错误响应必须关闭连接：未读的请求体不能被当成下一条请求。"""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request(
            "POST",
            "/api/uploads",
            body=b'{"filename":"a.py","code":"print(1)"}',
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        self.assertEqual(resp.status, 401)
        self.assertEqual(resp.getheader("Connection"), "close")
        resp.read()
        conn.close()

    def test_success_path_drains_unread_body_on_keepalive(self):
        """成功但没读 body 的接口（如 logout）不能让残留字节污染下一条请求。

        回归：``POST /api/logout`` 只处理会话、不读 body，残留的 ``{}`` 会被当成
        下一条请求行（``{}GET ...``），客户端收到 501 Unsupported method。
        """
        self.login()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        hdrs = {"Content-Type": "application/json", aa.CSRF_HEADER: "1", "Cookie": self.cookie}
        conn.request("POST", "/api/logout", body=b'{"pad":"0123456789"}', headers=hdrs)
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        resp.read()
        # 同一条连接：下一条请求必须仍被正确解析（而不是 501/400）
        conn.request("GET", "/api/session", headers={"Cookie": self.cookie})
        resp2 = conn.getresponse()
        data = json.loads(resp2.read())
        self.assertEqual(resp2.status, 200, data)
        self.assertTrue(data.get("configured"))
        conn.close()

    def test_logout_revokes_cookie_server_side(self):
        self.login()
        code, _ = self.req("GET", "/api/overview")
        self.assertEqual(code, 200)
        old = self.cookie
        code, _ = self.req("POST", "/api/logout", {})
        self.assertEqual(code, 200)
        self.cookie = old  # 浏览器保留旧 Cookie 也必须在服务端失效
        code, _ = self.req("GET", "/api/overview")
        self.assertEqual(code, 401)

    def test_head_returns_headers_without_body(self):
        code, headers, data = self.req("HEAD", "/", raw=True)
        self.assertEqual(code, 200)
        self.assertEqual(data, b"")
        self.assertIn("text/html", headers.get("content-type", ""))
        self.assertIn("content-security-policy", headers)
        self.assertIn("x-frame-options", headers)
        # HSTS 只在 HTTPS（代理转发 Proto=https）时下发，单元测试走 HTTP 不应有
        # keep-alive 下 HEAD 之后的 GET 不能被误当成 HEAD
        code, data = self.req("GET", "/api/session")
        self.assertEqual(code, 200)
        self.assertTrue(data.get("configured"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
