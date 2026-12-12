#!/usr/bin/env python3
"""一次性 nonce 领取：存储 / HTTP 端点 / bootstrap claim 客户端测试（离线）。

全部用假 token；断言审计与存储里都不出现 nonce 明文或 relay token。
"""

from __future__ import annotations

import hashlib
import http.client
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import claim  # noqa: E402
import cred  # noqa: E402
import executor_lease as el  # noqa: E402
import kaggle_lease as kl  # noqa: E402
import scheduler as sch  # noqa: E402

RELAY_TOKEN = "relay-shared-secret-for-claim-test"
KAGGLE_TUNNEL = json.loads((ROOT / "harness" / "executor-kaggle.json").read_text())["tunnel"]


# ── 存储 ──────────────────────────────────────────────────────────────────


class ClaimNonceVersionTest(unittest.TestCase):
    """F2：claim 文件里的 nonce 必须能区分前代/本次版本（离线、无 Kaggle 调用）。"""

    def test_claim_payload_nonce_distinguishes_old_and_new_versions(self):
        channel = kl.KernelNonceChannel("dataset")
        with tempfile.TemporaryDirectory() as root:
            old = channel.build_dataset(
                root,
                owner="balsercamps",
                slot=0,
                claim_url="http://127.0.0.1:8790/v1/executor/claim",
                claim_backend="kaggle",
                lease_id="old-generation",
                nonce="nonce-from-old-version",
                slug_suffix="old",
            )
            new = channel.build_dataset(
                root,
                owner="balsercamps",
                slot=0,
                claim_url="http://127.0.0.1:8790/v1/executor/claim",
                claim_backend="kaggle",
                lease_id="new-generation",
                nonce="nonce-from-new-version",
                slug_suffix="new",
            )
            old_payload = (old.path / "bridge-claim.json").read_bytes()
            new_payload = (new.path / "bridge-claim.json").read_bytes()

        self.assertEqual(kl.parse_claim_nonce(old_payload), "nonce-from-old-version")
        self.assertEqual(kl.parse_claim_nonce(new_payload), "nonce-from-new-version")
        self.assertNotEqual(
            kl.parse_claim_nonce(old_payload), kl.parse_claim_nonce(new_payload)
        )
        self.assertEqual(kl.parse_claim_nonce(b"not-json"), "")


class NonceStoreTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = Path(self._tmp.name) / "claim-nonces.json"
        self.store = claim.NonceStore(self.path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_issue_consume_single_use(self):
        nonce = self.store.issue("kaggle", ttl=600)
        self.assertGreaterEqual(len(nonce), 20)
        self.assertTrue(self.store.consume(nonce, "kaggle"))
        self.assertFalse(self.store.consume(nonce, "kaggle"), "单次：第二次必须被拒")

    def test_is_used_queries_without_consuming(self):
        nonce = self.store.issue("kaggle", ttl=600)
        self.assertFalse(self.store.is_used(nonce, "kaggle"), "未消费前为 False")
        self.assertTrue(self.store.consume(nonce, "kaggle"))
        self.assertTrue(self.store.is_used(nonce, "kaggle"), "消费后为 True")
        self.assertFalse(self.store.is_used("never-issued-nonce", "kaggle"))
        self.assertFalse(self.store.is_used(nonce, "colab"), "backend 不符为 False")

    def test_store_keeps_only_hash_not_plaintext(self):
        nonce = self.store.issue("kaggle")
        text = self.path.read_text()
        self.assertNotIn(nonce, text, "存储绝不能出现 nonce 明文")
        self.assertIn(hashlib.sha256(nonce.encode()).hexdigest(), text)
        doc = json.loads(text)
        for rec in doc["nonces"].values():
            self.assertEqual(set(rec), {"backend", "expires_at", "used"})

    def test_store_file_mode_0600(self):
        self.store.issue("kaggle")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_expired_rejected(self):
        now = time.time()
        nonce = self.store.issue("kaggle", ttl=10, now=now - 1000)
        self.assertFalse(self.store.consume(nonce, "kaggle", now=now))

    def test_backend_mismatch_rejected_then_success(self):
        nonce = self.store.issue("kaggle")
        self.assertFalse(self.store.consume(nonce, "colab"), "backend 不符必须被拒")
        self.assertTrue(self.store.consume(nonce, "kaggle"), "不符不应作废 nonce")

    def test_unknown_nonce_rejected(self):
        self.assertFalse(self.store.consume("never-issued-nonce", "kaggle"))

    def test_bad_backend_name(self):
        with self.assertRaises(ValueError):
            self.store.issue("bad name!")

    def _issued_ttl(self, nonce, now):
        doc = json.loads(self.path.read_text())
        rec = doc["nonces"][hashlib.sha256(nonce.encode()).hexdigest()]
        return rec["expires_at"] - now

    def test_kaggle_ttl_is_not_capped_and_exceeds_queue_timeout(self):
        now = 1_700_000_000.0
        nonce = self.store.issue("kaggle", ttl=5400, now=now)
        effective_ttl = self._issued_ttl(nonce, now)
        self.assertEqual(effective_ttl, 5400)
        self.assertGreater(effective_ttl, 3600)  # 历史 queue 窗口下限，见 TTL 折回探针

    def test_claim_ttl_probe_5400_passthrough_32400_issued_32401_rejected(self):
        """TTL 探针（2026-12-08 attempt4）：5400 原样生效；32400 原样签发；
        32401 必须被拒（ValueError），不允许封顶。"""
        now = 1_700_000_000.0
        self.assertEqual(claim.MAX_TTL_S, 32400, "MAX_TTL 上限 32400（队列 28800+注册 1800+余量 1800）")
        nonce = self.store.issue("kaggle", ttl=5400, now=now)
        self.assertEqual(self._issued_ttl(nonce, now), 5400)
        nonce = self.store.issue("kaggle", ttl=32400, now=now)
        self.assertEqual(self._issued_ttl(nonce, now), 32400)
        with self.assertRaises(ValueError):
            self.store.issue("kaggle", ttl=32401, now=now)
        with self.assertRaises(ValueError):
            self.store.issue("kaggle", ttl=99999, now=now)
        # 被拒不落盘：pending 数不变
        self.assertEqual(self.store.pending(now=now), 2)

    def test_ttl_above_maximum_is_rejected_not_capped(self):
        now = 1_700_000_000.0
        with self.assertRaises(ValueError):
            self.store.issue("kaggle", ttl=99999, now=now)

    def test_default_ttl_is_unchanged(self):
        now = 1_700_000_000.0
        nonce = self.store.issue("kaggle", now=now)
        self.assertEqual(self._issued_ttl(nonce, now), claim.DEFAULT_TTL_S)


# ── HTTP 端点 ──────────────────────────────────────────────────────────────


class _ClaimHTTPServerTest(unittest.TestCase):
    """起一个真实 admin HTTP 服务的最小夹具（子类只放各自的 test_*）。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.bridge = base / "bridge"
        self.bridge.write_bytes(b"#!/bin/sh\necho bridge\n")
        self.sha = el.sha256_file(self.bridge)
        self.bridge_url = "https://example.invalid/dl/bridge/" + self.sha
        self.claim_store = claim.NonceStore(base / "claim-nonces.json")
        self.audit_path = base / "audit.jsonl"
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.audit_path
        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0,
            job_timeout=30,
            log_dir=base / "logs",
            bridge_bin=str(self.bridge),
            bridge_url=self.bridge_url,
            relay_token=RELAY_TOKEN,
            lease_ttl_s=1800,
            claim_store=self.claim_store,
        )
        self.httpd = aa.make_server("127.0.0.1", 0, self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def post_claim(self, body, raw_body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        payload = raw_body if raw_body is not None else json.dumps(body).encode()
        hdrs = {"Content-Type": "application/json"}
        hdrs.update(headers or {})
        conn.request("POST", "/v1/executor/claim", body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        headers = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        try:
            parsed = json.loads(data or b"{}")
        except ValueError:
            parsed = {"raw": data.decode("utf-8", "replace")}
        return resp.status, headers, parsed

    def claim_audit(self):
        """只取 executor_claim 审计行（保持写盘顺序）。"""
        if not self.audit_path.exists():
            return []
        rows = []
        for line in self.audit_path.read_text().splitlines():
            if line.strip():
                rec = json.loads(line)
                if rec.get("event") == "executor_claim":
                    rows.append(rec)
        return rows

    def denied_audit(self):
        return [r for r in self.claim_audit() if r.get("result") == "denied"]


class ClaimHTTPTest(_ClaimHTTPServerTest):
    def test_claim_success_payload(self):
        nonce = self.claim_store.issue("kaggle")
        before = time.time()
        code, headers, body = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 200, body)
        self.assertEqual(body["relay_token"], RELAY_TOKEN)
        self.assertEqual(body["backend"], "kaggle")
        self.assertEqual(body["tunnel"], KAGGLE_TUNNEL)
        self.assertEqual(body["bridge_url"], self.bridge_url)
        self.assertEqual(body["bridge_sha256"], self.sha)
        self.assertGreater(body["lease_expires_at"], before)
        self.assertIn("no-store", headers.get("cache-control", ""))

    def test_claim_is_public_without_csrf(self):
        nonce = self.claim_store.issue("kaggle")
        code, _, body = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 200, body)

    def test_replay_rejected(self):
        nonce = self.claim_store.issue("kaggle")
        code, _, _ = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 200)
        code, _, body = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 403)
        self.assertEqual(body["error_code"], "claim_denied")

    def test_expired_rejected(self):
        nonce = self.claim_store.issue("kaggle", ttl=10, now=time.time() - 1000)
        code, _, body = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 403)
        self.assertEqual(body["error_code"], "claim_denied")

    def test_backend_mismatch_rejected(self):
        nonce = self.claim_store.issue("kaggle")
        code, _, body = self.post_claim({"nonce": nonce, "backend": "colab"})
        self.assertEqual(code, 403)
        self.assertEqual(body["error_code"], "claim_denied")

    def test_unknown_backend_falls_back_to_default_tunnel(self):
        nonce = self.claim_store.issue("no-such-backend")
        code, _, body = self.post_claim({"nonce": nonce, "backend": "no-such-backend"})
        self.assertEqual(code, 200, body)
        self.assertEqual(body["tunnel"], el.DEFAULT_RELAY_URL)

    def test_malformed_body_rejected(self):
        code, _, body = self.post_claim(None, raw_body=b"{not json")
        self.assertEqual(code, 403)
        self.assertEqual(body["error_code"], "claim_denied")
        code, _, body = self.post_claim({"backend": "kaggle"})  # 缺 nonce
        self.assertEqual(code, 403)

    def test_rate_limited_after_failures(self):
        for _ in range(aa.CLAIM_MAX_FAILS):
            code, _, _ = self.post_claim({"nonce": "bogus-" + str(time.time()), "backend": "kaggle"})
            self.assertEqual(code, 403)
        code, headers, body = self.post_claim({"nonce": "bogus-final", "backend": "kaggle"})
        self.assertEqual(code, 429)
        self.assertEqual(body["error_code"], "rate_limited")
        self.assertIn("retry-after", headers)

    def test_audit_log_has_no_secrets(self):
        ok_nonce = self.claim_store.issue("kaggle")
        code, _, _ = self.post_claim({"nonce": ok_nonce, "backend": "kaggle"})
        self.assertEqual(code, 200)
        bad_nonce = "audit-probe-secret-nonce-value"
        self.post_claim({"nonce": bad_nonce, "backend": "kaggle"})
        text = self.audit_path.read_text()
        self.assertIn("executor_claim", text)
        self.assertNotIn(RELAY_TOKEN, text, "审计绝不能出现 relay token")
        self.assertNotIn(ok_nonce, text, "审计绝不能出现 nonce 明文")
        self.assertNotIn(bad_nonce, text, "审计绝不能出现 nonce 明文")


# ── 拒绝归因 / 同因审计抑制（问题清单 #8）───────────────────────────


class ClaimDenyThrottleTest(unittest.TestCase):
    """抑制状态机：首条立即、窗口内只累加、窗口结束带出计数、原因/来源互不影响。"""

    def test_first_is_immediate_then_suppressed_then_summary(self):
        th = aa.ClaimDenyAuditThrottle(window_s=60.0)
        first = th.note("nonce_rejected", "1.2.3.4", 1000.0)
        self.assertEqual(first, {"emit": True, "suppressed": 0})
        for i in range(1, 4):
            self.assertFalse(th.note("nonce_rejected", "1.2.3.4", 1000.0 + i)["emit"])
        # 窗口结束后的首条兼作上个窗口的汇总（3 条被抑制）。
        rollover = th.note("nonce_rejected", "1.2.3.4", 1060.0)
        self.assertEqual(rollover, {"emit": True, "suppressed": 3})
        self.assertFalse(th.note("nonce_rejected", "1.2.3.4", 1060.5)["emit"])

    def test_different_reason_is_independent(self):
        th = aa.ClaimDenyAuditThrottle(window_s=60.0)
        th.note("empty_body", "127.0.0.1", 1000.0)
        self.assertFalse(th.note("empty_body", "127.0.0.1", 1001.0)["emit"])
        self.assertEqual(
            th.note("bad_backend", "127.0.0.1", 1002.0),
            {"emit": True, "suppressed": 0},
        )

    def test_different_source_is_independent(self):
        th = aa.ClaimDenyAuditThrottle(window_s=60.0)
        th.note("nonce_rejected", "127.0.0.1", 1000.0)
        self.assertTrue(th.note("nonce_rejected", "10.0.0.9", 1001.0)["emit"])

    def test_state_is_bounded(self):
        th = aa.ClaimDenyAuditThrottle(window_s=60.0)
        th.MAX_KEYS = 8
        for i in range(40):
            th.note(f"reason{i}", f"src{i}", 1000.0)
        self.assertLessEqual(len(th.snapshot()), 8)


class ClaimDenyAttributionTest(_ClaimHTTPServerTest):
    """<invalid> denied 必须可归因（原因类别 + 调用方标识）；真 denied 首条不吞。"""

    def test_denied_audit_records_reason_category(self):
        # 响应仍统一 403/claim_denied：原因类别只进服务端审计，不给探测者区分信号。
        cases = [
            ("body_not_json", None, b"{not json", {}),
            ("empty_body", {}, None, {}),
            ("missing_backend", {"nonce": "abc"}, None, {}),
            ("bad_backend", {"nonce": "abc", "backend": "Bad Backend!"}, None, {}),
            ("missing_nonce", {"backend": "kaggle"}, None, {}),
            ("nonce_rejected", {"nonce": "bogus", "backend": "kaggle"}, None, {}),
        ]
        bodies = set()
        for reason, body, raw, headers in cases:
            code, _, parsed = self.post_claim(body, raw_body=raw, headers=headers)
            self.assertEqual(code, 403, reason)
            self.assertEqual(parsed["error_code"], "claim_denied", reason)
            bodies.add(json.dumps({k: v for k, v in parsed.items() if k != "request_id"}))
            rec = self.denied_audit()[-1]
            self.assertEqual(rec["reason"], reason)
        # 各原因响应形状完全一致（只差 request_id），无可行性预言机。
        self.assertEqual(len(bodies), 1)
        invalid = [r for r in self.denied_audit() if r["backend"] == "<invalid>"]
        self.assertEqual(
            {r["reason"] for r in invalid},
            {"body_not_json", "empty_body", "missing_backend", "bad_backend"},
        )

    def test_denied_audit_records_caller_identity(self):
        self.post_claim({}, headers={"User-Agent": "claim-probe/1.0"})
        rec = self.denied_audit()[-1]
        self.assertEqual(rec["ip"], "127.0.0.1")
        self.assertEqual(rec["user_agent"], "claim-probe/1.0")
        self.assertEqual(rec["content_type"], "application/json")
        self.assertEqual(rec["content_length"], 2)
        # 不信任代理时不采信可伪造的转发头。
        self.assertNotIn("forwarded_for", rec)
        self.assertNotIn("cf_ip", rec)

    def test_forwarded_chain_recorded_only_when_trusted(self):
        httpd = aa.make_server("127.0.0.1", 0, self.app, trust_proxy=True)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            conn.request(
                "POST",
                "/v1/executor/claim",
                body=json.dumps({}).encode(),
                headers={
                    "Content-Type": "application/json",
                    "X-Forwarded-For": "203.0.113.7, 10.0.0.1",
                    "CF-Connecting-IP": "203.0.113.7",
                },
            )
            resp = conn.getresponse()
            resp.read()
            conn.close()
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)
        rec = self.denied_audit()[-1]
        self.assertEqual(rec["ip"], "203.0.113.7")
        self.assertEqual(rec["cf_ip"], "203.0.113.7")
        self.assertEqual(rec["forwarded_for"], "203.0.113.7, 10.0.0.1")

    def test_same_reason_denied_suppressed_after_first(self):
        for _ in range(4):
            self.post_claim(None, raw_body=b"{not json")
        recs = self.denied_audit()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["reason"], "body_not_json")
        self.assertEqual(recs[0]["backend"], "<invalid>")

    def test_real_denial_not_swallowed_by_other_suppressed_reason(self):
        for _ in range(3):
            self.post_claim(None, raw_body=b"{not json")
        # 真 denied（nonce 不存在）与上一个原因不同：首条必须立即落盘。
        self.post_claim({"nonce": "bogus", "backend": "kaggle"})
        recs = self.denied_audit()
        self.assertEqual([r["reason"] for r in recs], ["body_not_json", "nonce_rejected"])

    def test_window_rollover_carries_suppressed_count(self):
        for _ in range(3):
            self.post_claim(None, raw_body=b"{not json")
        self.assertEqual(len(self.denied_audit()), 1)
        # 不拨系统时钟，只把该键的窗口起点调回过去，模拟窗口结束。
        key = ("body_not_json", "127.0.0.1")
        self.app.claim_deny_throttle._state[key]["window_at"] = (
            time.time() - aa.CLAIM_DENY_LOG_WINDOW_S - 1
        )
        self.post_claim(None, raw_body=b"{not json")
        recs = self.denied_audit()
        self.assertEqual(len(recs), 2)
        self.assertEqual(recs[-1]["suppressed"], 2)
        self.assertIn("此前 2 次未记录", recs[-1]["detail"])

    def test_success_claim_audit_unchanged(self):
        nonce = self.claim_store.issue("kaggle")
        code, _, _ = self.post_claim({"nonce": nonce, "backend": "kaggle"})
        self.assertEqual(code, 200)
        recs = self.claim_audit()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["result"], "ok")
        self.assertEqual(recs[0]["backend"], "kaggle")
        self.assertNotIn("reason", recs[0])
        self.assertNotIn("suppressed", recs[0])


# ── bootstrap claim 客户端 ────────────────────────────────────────────────


def _load_bootstrap():
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class _StubClaim(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        self.server.seen = json.loads(self.rfile.read(length) or b"{}")
        status = getattr(self.server, "status", 200)
        body = getattr(self.server, "respond", b"{}")
        if not isinstance(body, (bytes, bytearray)):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # noqa: D401
        return


class _FakeSecrets:
    def __init__(self, values):
        self.values = values

    def get_secret(self, name):
        if name not in self.values:
            raise KeyError(name)
        return self.values[name]


class BootstrapClaimTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.mod = _load_bootstrap()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _StubClaim)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.port}/v1/executor/claim"

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self._tmp.cleanup()

    def _respond(self, status=200, doc=None):
        self.httpd.status = status
        self.httpd.respond = json.dumps(doc if doc is not None else {}).encode()

    def test_read_claim_dataset_accepts_exact_four_field_document(self):
        path = Path(self._tmp.name) / "bridge-claim.json"
        path.write_text(
            json.dumps(
                {
                    "claim_url": self.url,
                    "claim_backend": "kaggle",
                    "lease_id": "owner/kernel",
                    "nonce": "dataset-nonce",
                }
            )
        )
        old_glob = self.mod.CLAIM_DATASET_GLOB
        self.mod.CLAIM_DATASET_GLOB = str(path)
        try:
            self.assertEqual(
                self.mod.read_claim_dataset(),
                {
                    "claim_url": self.url,
                    "claim_backend": "kaggle",
                    "lease_id": "owner/kernel",
                    "nonce": "dataset-nonce",
                },
            )
        finally:
            self.mod.CLAIM_DATASET_GLOB = old_glob

    def test_read_claim_dataset_finds_version_subdirectory(self):
        nested = Path(self._tmp.name) / "bridge-nonce-0" / "version-2"
        nested.mkdir(parents=True)
        path = nested / "bridge-claim.json"
        path.write_text(json.dumps({
            "claim_url": self.url,
            "claim_backend": "kaggle",
            "lease_id": "owner/kernel",
            "nonce": "dataset-nonce",
        }))
        old_glob = self.mod.CLAIM_DATASET_GLOB
        self.mod.CLAIM_DATASET_GLOB = str(Path(self._tmp.name) / "**" / "bridge-claim.json")
        try:
            doc = self.mod.read_claim_dataset()
        finally:
            self.mod.CLAIM_DATASET_GLOB = old_glob
        self.assertEqual(doc["lease_id"], "owner/kernel")
        self.assertEqual(doc["nonce"], "dataset-nonce")

    def test_read_claim_dataset_rejects_extra_field(self):
        path = Path(self._tmp.name) / "bridge-claim.json"
        path.write_text(json.dumps({
            "claim_url": self.url,
            "claim_backend": "kaggle",
            "lease_id": "owner/kernel",
            "nonce": "dataset-nonce",
            "extra": "reject-me",
        }))
        self.assertEqual(self.mod.read_claim_dataset(str(path)), {})

    def test_read_claim_dataset_requires_lease_id(self):
        path = Path(self._tmp.name) / "bridge-claim.json"
        path.write_text(json.dumps({
            "claim_url": self.url,
            "claim_backend": "kaggle",
            "nonce": "dataset-nonce",
        }))
        self.assertEqual(self.mod.read_claim_dataset(str(path)), {})

    def test_acquire_relay_retries_dataset_until_config_appears(self):
        import contextlib
        import io

        clock = [0.0]
        sleeps = []

        def fake_sleep(seconds):
            sleeps.append(seconds)
            clock[0] += seconds

        class CountingSecrets(_FakeSecrets):
            def __init__(self, values):
                super().__init__(values)
                self.keys = []

            def get_secret(self, name):
                self.keys.append(name)
                return super().get_secret(name)

        secrets = CountingSecrets({})
        calls = [0]
        valid = {
            "claim_url": self.url,
            "claim_backend": "kaggle",
            "lease_id": "owner/kernel",
            "nonce": "dataset-nonce-after-wait",
        }

        def reader():
            calls[0] += 1
            return valid if calls[0] >= 3 else {}

        self._respond(200, {"relay_token": "tok-after-dataset-retry", "backend": "kaggle"})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            token, source, _meta = self.mod.acquire_relay(
                environ={},
                secrets_client=secrets,
                dataset_reader=reader,
                dataset_retry_timeout_s=600,
                dataset_retry_poll_s=15,
                sleep=fake_sleep,
                monotonic=lambda: clock[0],
            )
        self.assertEqual(token, "tok-after-dataset-retry")
        self.assertEqual(source, "claim")
        self.assertEqual(calls[0], 3, "前两次缺失、第三次出现才成功")
        self.assertEqual(sleeps, [15, 15])
        self.assertEqual(clock[0], 30)
        # env/secrets 只读一轮，不随 dataset 重试反复读。
        self.assertEqual(
            secrets.keys,
            ["BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_CLAIM_BACKEND"],
        )
        progress = out.getvalue()
        self.assertIn("claim dataset 未就绪，等待重试", progress)
        self.assertIn("elapsed_s=0", progress)
        self.assertIn("elapsed_s=15", progress)
        self.assertNotIn("dataset-nonce-after-wait", progress)
        self.assertEqual(self.httpd.seen, {"nonce": "dataset-nonce-after-wait", "backend": "kaggle"})

    def test_acquire_relay_dataset_retry_deadline_raises_configuration_error(self):
        import contextlib
        import io

        clock = [0.0]

        def fake_sleep(seconds):
            clock[0] += seconds

        calls = [0]

        def reader():
            calls[0] += 1
            return {}

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            with self.assertRaises(self.mod.ClaimConfigurationError) as ctx:
                self.mod.acquire_relay(
                    environ={},
                    secrets_client=_FakeSecrets({}),
                    dataset_reader=reader,
                    dataset_retry_timeout_s=30,
                    dataset_retry_poll_s=15,
                    sleep=fake_sleep,
                    monotonic=lambda: clock[0],
                )
        self.assertEqual(calls[0], 3, "0s/15s/30s 三次读取后截止")
        self.assertEqual(clock[0], 30)
        self.assertIn("dataset:/kaggle/input/<dataset-slug>/bridge-claim.json", str(ctx.exception))
        progress = out.getvalue()
        self.assertIn("claim dataset 未就绪，等待重试", progress)

    def test_claim_dataset_retry_defaults_are_1800s_15s(self):
        saved = {
            k: os.environ.pop(k)
            for k in (
                "BRIDGE_CLAIM_DATASET_RETRY_TIMEOUT_S",
                "BRIDGE_CLAIM_DATASET_WAIT_TIMEOUT_S",
                "BRIDGE_CLAIM_DATASET_RETRY_POLL_S",
                "BRIDGE_CLAIM_DATASET_WAIT_POLL_S",
            )
            if k in os.environ
        }
        try:
            mod = _load_bootstrap()
        finally:
            os.environ.update(saved)
        self.assertEqual(mod.CLAIM_DATASET_RETRY_TIMEOUT_S, 1800)
        self.assertEqual(mod.CLAIM_DATASET_RETRY_POLL_S, 15)
        self.assertEqual(mod.CLAIM_DATASET_WAIT_TIMEOUT_S, 1800)
        self.assertEqual(mod.CLAIM_DATASET_WAIT_POLL_S, 15)
        cfg = mod.wait_for_claim_dataset(lambda: {"ok": True}, timeout_s=0)
        self.assertEqual(cfg, {"ok": True})

    def test_acquire_relay_reads_dataset_claim_when_env_is_empty(self):
        path = Path(self._tmp.name) / "bridge-claim.json"
        path.write_text(
            json.dumps(
                {
                    "claim_url": self.url,
                    "claim_backend": "kaggle",
                    "lease_id": "owner/kernel",
                    "nonce": "dataset-nonce",
                }
            )
        )
        old_glob = self.mod.CLAIM_DATASET_GLOB
        self.mod.CLAIM_DATASET_GLOB = str(path)
        self._respond(200, {"relay_token": "tok-from-dataset-claim", "backend": "kaggle"})
        try:
            token, source, meta = self.mod.acquire_relay(
                claim_url="", claim_nonce="", claim_backend="kaggle"
            )
        finally:
            self.mod.CLAIM_DATASET_GLOB = old_glob
        self.assertEqual(token, "tok-from-dataset-claim")
        self.assertEqual(source, "claim")
        self.assertEqual(meta["relay_token"], "tok-from-dataset-claim")
        self.assertEqual(self.httpd.seen, {"nonce": "dataset-nonce", "backend": "kaggle"})

    def test_claim_config_parses_response(self):
        self._respond(
            200,
            {
                "relay_token": "tok-from-claim",
                "tunnel": "wss://kaggle-relay.example/v1/tunnel/register",
                "backend": "kaggle",
                "lease_expires_at": 1893456000,
                "bridge_url": "https://example.invalid/dl/bridge/" + "a" * 64,
                "bridge_sha256": "A" * 64,
            },
        )
        meta = self.mod.claim_config(self.url, "nonce-abc", "kaggle")
        self.assertEqual(self.httpd.seen, {"nonce": "nonce-abc", "backend": "kaggle"})
        self.assertEqual(meta["relay_token"], "tok-from-claim")
        self.assertEqual(meta["bridge_sha256"], "a" * 64, "sha 应归一化为小写")
        self.assertEqual(meta["lease_expires_at"], 1893456000)

    def test_claim_config_http_error_fail_closed(self):
        self._respond(403, {"error_code": "claim_denied"})
        with self.assertRaises(self.mod.ClaimError) as ctx:
            self.mod.claim_config(self.url, "super-secret-nonce", "kaggle")
        msg = str(ctx.exception)
        self.assertIn("403", msg)
        self.assertNotIn("super-secret-nonce", msg, "错误消息不能含 nonce")

    def test_claim_config_missing_token(self):
        self._respond(200, {"backend": "kaggle"})
        with self.assertRaises(self.mod.ClaimError):
            self.mod.claim_config(self.url, "n", "kaggle")

    def test_claim_config_bad_json(self):
        self._respond(200)
        self.httpd.respond = b"<html>nope</html>"
        with self.assertRaises(self.mod.ClaimError):
            self.mod.claim_config(self.url, "n", "kaggle")

    def test_acquire_relay_claim_failure_does_not_fall_back(self):
        self._respond(403, {"error_code": "claim_denied"})
        # 即使 dataset opt-in 打开，领取失败也必须 fail-closed，不回退磁盘。
        with self.assertRaises(self.mod.ClaimError):
            self.mod.acquire_relay(
                claim_url=self.url,
                claim_nonce="n",
                claim_backend="kaggle",
            )

    def test_acquire_relay_uses_environment_claim_before_other_sources(self):
        env = {
            "BRIDGE_CLAIM_URL": self.url,
            "BRIDGE_CLAIM_NONCE": "env-nonce",
            "BRIDGE_CLAIM_BACKEND": "kaggle",
        }
        self._respond(200, {"relay_token": "tok-from-env-claim", "backend": "kaggle"})
        token, source, meta = self.mod.acquire_relay(
            environ=env,
            secrets_client=_FakeSecrets({
                "BRIDGE_CLAIM_URL": "secret-url",
                "BRIDGE_CLAIM_NONCE": "secret-nonce",
            }),
            dataset_reader=lambda: {
                "claim_url": "dataset-url",
                "claim_backend": "kaggle",
                "lease_id": "owner/kernel",
                "nonce": "dataset-nonce",
            },
        )
        self.assertEqual(token, "tok-from-env-claim")
        self.assertEqual(source, "claim")
        self.assertEqual(meta["relay_token"], "tok-from-env-claim")
        self.assertEqual(self.httpd.seen, {"nonce": "env-nonce", "backend": "kaggle"})

    def test_acquire_relay_uses_user_secrets_when_environment_is_incomplete(self):
        secrets = _FakeSecrets({
            "BRIDGE_CLAIM_URL": self.url,
            "BRIDGE_CLAIM_NONCE": "secret-nonce",
            "BRIDGE_CLAIM_BACKEND": "kaggle",
        })
        self._respond(200, {"relay_token": "tok-from-secrets", "backend": "kaggle"})
        token, source, _ = self.mod.acquire_relay(
            environ={"BRIDGE_CLAIM_URL": self.url}, secrets_client=secrets
        )
        self.assertEqual(token, "tok-from-secrets")
        self.assertEqual(source, "claim")
        self.assertEqual(self.httpd.seen, {"nonce": "secret-nonce", "backend": "kaggle"})

    def test_missing_claim_config_lists_sources_without_values(self):
        secret = "secret-nonce-must-not-appear"
        with self.assertRaises(self.mod.ClaimConfigurationError) as ctx:
            self.mod.acquire_relay(
                environ={"BRIDGE_CLAIM_NONCE": secret},
                secrets_client=_FakeSecrets({}),
                dataset_reader=lambda: {},
                dataset_retry_timeout_s=0,
            )
        msg = str(ctx.exception)
        self.assertIn("environment:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE", msg)
        self.assertIn("secrets:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE", msg)
        self.assertIn("dataset:/kaggle/input/<dataset-slug>/bridge-claim.json", msg)
        self.assertNotIn(secret, msg)

    def test_relay_token_env_cannot_bypass_claim(self):
        with self.assertRaises(self.mod.ClaimConfigurationError):
            self.mod.acquire_relay(
                environ={"BRIDGE_RELAY_TOKEN": "token-must-not-bypass-claim"},
                secrets_client=_FakeSecrets({}),
                dataset_reader=lambda: {},
                dataset_retry_timeout_s=0,
            )

    def test_read_relay_token_symbol_is_removed(self):
        self.assertFalse(hasattr(self.mod, "read_relay_token"))
    def test_apply_claim_overrides_globals(self):
        self.mod._apply_claim(
            {
                "tunnel": "wss://t.example/register",
                "bridge_url": "https://b.example/bridge",
                "bridge_sha256": "b" * 64,
                "lease_expires_at": 1234,
            }
        )
        self.assertEqual(self.mod.RELAY_URL, "wss://t.example/register")
        self.assertEqual(self.mod.BRIDGE_URL, "https://b.example/bridge")
        self.assertEqual(self.mod.BRIDGE_SHA256, "b" * 64)
        self.assertEqual(self.mod.CLAIM_LEASE_EXPIRES_AT, 1234)


# ── CLI 入口 ──────────────────────────────────────────────────────────────


class ClaimCLITest(unittest.TestCase):
    def test_issue_cli_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "harness.claim",
                    "--state-dir",
                    tmp,
                    "issue",
                    "--backend",
                    "kaggle",
                    "--ttl",
                    "60",
                ],
                cwd=str(ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            nonce = proc.stdout.strip()
            self.assertTrue(nonce, "stdout 应只打印 nonce")
            store = claim.NonceStore(Path(tmp) / claim.STORE_FILENAME)
            self.assertTrue(store.consume(nonce, "kaggle"))


if __name__ == "__main__":
    unittest.main()
