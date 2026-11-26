#!/usr/bin/env python3
"""GPU（T4）接口测试：纯逻辑 + App 直跑/入队（远端一律用假的 run_code）。"""

from __future__ import annotations

import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import cred  # noqa: E402
import gpu  # noqa: E402
import scheduler as sch  # noqa: E402


class GpuPureTest(unittest.TestCase):
    def test_validate_accelerator(self):
        self.assertEqual(gpu.validate_accelerator("T4"), "T4")
        self.assertEqual(gpu.validate_accelerator("t4"), "T4")
        self.assertEqual(gpu.validate_accelerator("L4"), "L4")
        self.assertEqual(gpu.validate_accelerator("A100"), "A100")
        for bad in ("", "V100", "CPU", None, 4):
            with self.assertRaises(ValueError, msg=repr(bad)):
                gpu.validate_accelerator(bad)

    def test_classify_error(self):
        self.assertEqual(gpu.classify_error(RuntimeError("QUOTA_EXCEEDED quota")), "quota_exceeded")
        self.assertEqual(
            gpu.classify_error(RuntimeError("not entitled to this accelerator")),
            "not_entitled",
        )
        self.assertEqual(
            gpu.classify_error(RuntimeError("HTTP 412 Precondition Failed")), "too_many"
        )
        self.assertEqual(gpu.classify_error(RuntimeError("401 Unauthorized")), "no_token")
        self.assertEqual(gpu.classify_error(RuntimeError("boom")), "unknown")

    def test_order_candidates_rank_order(self):
        now = 1000.0
        accounts = [
            sch.Account(slug="a", consecutive_failures=1, last_used=10.0),
            sch.Account(slug="b", consecutive_failures=0, last_used=100.0),
            sch.Account(slug="c", consecutive_failures=0, last_used=200.0),
        ]
        candidates, rows = gpu.order_candidates(accounts, now, min_interval_s=0)
        self.assertEqual([a.slug for a in candidates], ["b", "c", "a"])
        self.assertEqual(len(rows), 3)

    def test_order_candidates_pinned(self):
        now = 1000.0
        accounts = [
            sch.Account(slug="a", consecutive_failures=0, last_used=10.0),
            sch.Account(slug="b", consecutive_failures=0, last_used=20.0),
        ]
        candidates, _rows = gpu.order_candidates(accounts, now, account="b", min_interval_s=0)
        self.assertEqual([a.slug for a in candidates], ["b"])
        # 不存在的账号：空候选
        candidates, _rows = gpu.order_candidates(accounts, now, account="zzz", min_interval_s=0)
        self.assertEqual(candidates, [])
        # 被占用的账号：空候选
        candidates, _rows = gpu.order_candidates(
            accounts, now, account="b", holding={"b"}, min_interval_s=0
        )
        self.assertEqual(candidates, [])
        # 停用的账号：空候选
        accounts[1].enabled = False
        candidates, _rows = gpu.order_candidates(accounts, now, account="b", min_interval_s=0)
        self.assertEqual(candidates, [])


class GpuAppTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.run_calls: list[dict] = []
        self.fail_tokens: set[str] = set()

        def fake_run_code(token, code, accelerator, timeout):
            self.run_calls.append(
                {"token": token, "code": code, "accelerator": accelerator, "timeout": timeout}
            )
            if token in self.fail_tokens:
                raise RuntimeError("QUOTA_EXCEEDED: quota exhausted for this account")
            return {"stdout": "__PI_EXIT__ 0\nhello\n", "stderr": "", "exit_code": 0}

        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            token_for=lambda slug: f"token-{slug}",
            run_code=fake_run_code,
            probe=lambda token: {"verdict": "AUTH_OK", "reason": "fake", "entries": 0},
            min_interval_s=0.0,
            job_timeout=30,
            log_dir=base / "logs",
            job_log_dir=base / "logs" / "jobs",
        )
        for slug in ("a", "b"):
            self.vault.put(f"colab/account/{slug}", {"token": f"tok-{slug}", "refresh_token": "r"})
            self.store.upsert(sch.Account(slug=slug, email=f"{slug}@x"))

    def tearDown(self):
        self._tmp.cleanup()

    def test_run_gpu_now_success_first_account(self):
        result = self.app.run_gpu_now(code="print(1)\n")
        self.assertTrue(result["ok"])
        self.assertEqual(result["account"], "a")
        self.assertEqual(result["accelerator"], "T4")
        self.assertEqual(result["rc"], 0)
        self.assertIn("hello", result["stdout"])
        self.assertEqual(len(result["attempts"]), 1)
        # 跑完写了一条已终态的 job 记录，管理页可见
        self.assertIsNotNone(self.store.find_job(result["job_id"]))

    def test_run_gpu_now_failover_to_next_account(self):
        self.fail_tokens.add("token-a")
        result = self.app.run_gpu_now(code="print(1)\n")
        self.assertTrue(result["ok"])
        self.assertEqual(result["account"], "b")
        self.assertEqual(result["attempts"][0]["account"], "a")
        self.assertEqual(result["attempts"][0]["status"], "failed")
        self.assertEqual(result["attempts"][0]["kind"], "quota_exceeded")
        # 首号记了一次失败（退避），次号成功清零
        self.assertEqual(self.store.get("a").consecutive_failures, 1)
        self.assertEqual(self.store.get("b").consecutive_failures, 0)
        self.assertEqual(self.run_calls[-1]["accelerator"], "T4")

    def test_run_gpu_now_all_fail(self):
        self.fail_tokens.update({"token-a", "token-b"})
        with self.assertRaises(aa.ApiError) as cm:
            self.app.run_gpu_now(code="print(1)\n")
        self.assertEqual(cm.exception.error_code, "gpu_run_failed")

    def test_run_gpu_now_pinned_and_accelerator(self):
        result = self.app.run_gpu_now(code="print(1)\n", account="b", accelerator="L4")
        self.assertEqual(result["account"], "b")
        self.assertEqual(result["accelerator"], "L4")
        self.assertEqual(self.run_calls[-1]["accelerator"], "L4")
        with self.assertRaises(aa.ApiError) as cm:
            self.app.run_gpu_now(code="print(1)\n", account="zzz")
        self.assertEqual(cm.exception.error_code, "unknown_account")
        with self.assertRaises(aa.ApiError) as cm:
            self.app.run_gpu_now(code="print(1)\n", accelerator="V100")
        self.assertEqual(cm.exception.error_code, "invalid_accelerator")

    def test_run_gpu_now_code_failure_does_not_failover(self):
        def failing_code(token, code, accelerator, timeout):
            return {"stdout": "__PI_EXIT__ 3\n", "stderr": "boom\n", "exit_code": 3}

        self.app._run_code = failing_code
        result = self.app.run_gpu_now(code="raise SystemExit(3)\n")
        self.assertFalse(result["ok"])
        self.assertEqual(result["rc"], 3)
        self.assertEqual(len(result["attempts"]), 1)  # 代码失败不换号

    def test_submit_job_pinned_account_and_accelerator(self):
        job = self.app.submit_job(
            "bench_matmul.py", [], device="gpu", account="b", accelerator="L4"
        )
        self.assertEqual(job["account_pin"], "b")
        self.assertEqual(job["accelerator"], "L4")
        with self.assertRaises(aa.ApiError) as cm:
            self.app.submit_job("bench_matmul.py", [], device="gpu", account="zzz")
        self.assertEqual(cm.exception.error_code, "unknown_account")
        with self.assertRaises(aa.ApiError) as cm:
            self.app.submit_job("bench_matmul.py", [], device="gpu", accelerator="V100")
        self.assertEqual(cm.exception.error_code, "invalid_accelerator")

    def test_queued_job_runs_on_pinned_account_with_pinned_accelerator(self):
        self.app.start_worker()
        try:
            job = self.app.submit_job(
                "bench_matmul.py", [], device="gpu", account="b", accelerator="L4"
            )
            deadline = time.time() + 10.0
            final = None
            while time.time() < deadline:
                final = self.store.find_job(job["id"])
                if final and final.get("status") in ("ok", "failed", "no_account"):
                    break
                time.sleep(0.1)
            self.assertIsNotNone(final)
            self.assertEqual(final["status"], "ok", final)
            self.assertEqual(final["account"], "b")
            self.assertEqual(self.run_calls[-1]["accelerator"], "L4")
        finally:
            self.app.stop_worker()


if __name__ == "__main__":
    unittest.main()
