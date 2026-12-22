#!/usr/bin/env python3
"""routing_shadow.py：实测优先、未知不猜、只写 shadow 的口径测试。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import routing_shadow as rs  # noqa: E402

NOW = 1_800_000_000


class _Relay(BaseHTTPRequestHandler):
    payload: dict = {"os": "windows", "ok": True}
    code = 200

    def do_GET(self):  # noqa: N802 - http.server 约定
        body = json.dumps(self.payload).encode()
        self.send_response(self.code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def cand(name: str, **kw) -> rs.Candidate:
    base = dict(
        name=name,
        source="resident",
        cpu_cores=8,
        mem_total_mb=16384,
        mem_avail_mb=8192,
        load1=0.5,
        max_sessions=8,
        sessions=2,
        uptime_s=7200,
        spawn_success=0.9,
        os="windows",
        adapter_fits=True,
    )
    base.update(kw)
    return rs.Candidate(**base)


class LocalMeasureTest(unittest.TestCase):
    def test_measure_local_is_real_not_zero(self):
        m = rs.measure_local()
        self.assertGreater(m["cpu_cores"], 0)
        self.assertGreater(m["mem_total_mb"], 0)
        self.assertGreater(m["mem_avail_mb"], 0)
        self.assertGreaterEqual(m["load1"], 0)
        self.assertGreater(m["uptime_s"], 0)
        self.assertTrue(m["os"])

    def test_meminfo_available_not_above_total(self):
        total, avail = rs.meminfo_mb()
        self.assertGreater(total, 0)
        self.assertLessEqual(avail, total)


class ScoreTest(unittest.TestCase):
    def test_order_is_weight_not_fixed_order(self):
        # order=0 但资源差；order=9 但资源好。固定序会选前者，动态分必须选后者。
        first = cand("ordered-first", order_index=0, mem_avail_mb=256, load1=7.0)
        second = cand("measured-second", order_index=9, mem_avail_mb=16384, load1=0.1)
        ranked = rs.rank_candidates([first, second], NOW)
        self.assertEqual([d.candidate.name for d in ranked], ["measured-second", "ordered-first"])
        self.assertTrue(ranked[0].selected)

    def test_est_mb_is_never_a_cap(self):
        small = cand("small-est", est_mb=1)
        huge = cand("huge-est", est_mb=10_000_000)
        a = rs.score_candidate(small, NOW)
        b = rs.score_candidate(huge, NOW)
        self.assertAlmostEqual(a.score, b.score)
        self.assertAlmostEqual(a.resource, b.resource)
        self.assertIn("est_mb=10000000MB(informational-only)", b.why)

    def test_measured_budget_wins_over_host_when_smaller(self):
        host = cand("host-only", mem_budget_mb=0)
        budget = cand("budget", mem_budget_mb=1024)
        a = rs.score_candidate(host, NOW)
        b = rs.score_candidate(budget, NOW)
        self.assertLess(b.resource, a.resource)
        self.assertIn("mem_budget=1024MB", b.why)

    def test_unknown_is_marked_not_zero(self):
        bare = rs.Candidate(name="bare", source="unknown")
        d = rs.score_candidate(bare, NOW)
        for field_name in ("mem_avail", "cpu", "load1", "slots", "uptime", "spawn_success", "os"):
            self.assertIn(field_name, d.unknown)
        self.assertLess(d.unknown_penalty, 0)
        self.assertGreaterEqual(d.unknown_penalty, -0.10 * rs.UNKNOWN_MAX_PENALTY)

    def test_failures_cooldown_draining_lower_stability(self):
        clean = cand("clean", wanted=True)
        bad = cand(
            "bad",
            wanted=True,
            failures=4,
            cooldown_until=NOW + 60,
            draining=True,
            source="colab",
            lease_remaining_s=120,
        )
        a = rs.score_candidate(clean, NOW)
        b = rs.score_candidate(bad, NOW)
        self.assertLess(b.stability, a.stability)
        self.assertIn("recent_failures", b.downweight)
        self.assertIn("cooldown", b.downweight)

    def test_lease_remaining_unknown_is_not_penalized_as_zero(self):
        unknown = cand("lease-unknown", source="colab", lease_remaining_s=-1)
        expired = cand("lease-expired", source="colab", lease_remaining_s=60)
        a = rs.score_candidate(unknown, NOW)
        b = rs.score_candidate(expired, NOW)
        self.assertIn("lease_remaining", a.unknown)
        self.assertNotIn("lease_near_expiry", a.downweight)
        self.assertIn("lease_near_expiry", b.downweight)

    def test_ties_keep_input_index_not_order(self):
        a = cand("a", index=0, order_index=9)
        b = cand("b", index=1, order_index=0)
        # 相同分（order 权重不同则不同，这里显式抹平 order）。
        a.order_index = b.order_index = -1
        ranked = rs.rank_candidates([a, b], NOW)
        self.assertEqual([d.candidate.name for d in ranked], ["a", "b"])


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Relay)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.port}/v1/health"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_real_http_health_merges_only_reported_fields(self):
        _Relay.payload = {
            "os": "windows",
            "ok": True,
            "cpu_cores": 6,
            "mem_avail_mb": 4096,
            "load1": 1.25,
            "max_sessions": 4,
            "sessions": 1,
            "spawn_success": 0.75,
            "uptime_s": 600,
        }
        h = rs.probe_health(self.url, timeout=2)
        self.assertEqual(h.status, "online")
        self.assertGreaterEqual(h.latency_ms, 0)
        c = rs.candidate_from_entry({"name": "relay", "kind": "resident", "url": self.url}, 0)
        self.assertEqual(c.health, "online")
        self.assertEqual(c.cpu_cores, 6)
        self.assertEqual(c.mem_avail_mb, 4096)
        self.assertEqual(c.max_sessions, 4)
        self.assertEqual(c.os, "windows")
        # 未上报的字段保持未知，不猜。
        self.assertEqual(c.mem_total_mb, 0)
        self.assertEqual(c.lease_remaining_s, -1)

    def test_bool_is_not_a_number(self):
        _Relay.payload = {"os": "windows", "cpu_cores": True, "mem_avail_mb": "4096"}
        c = rs.candidate_from_entry({"name": "relay", "url": self.url}, 0)
        self.assertEqual(c.cpu_cores, 0)
        self.assertEqual(c.mem_avail_mb, 0)

    def test_out_of_range_spawn_success_is_rejected(self):
        _Relay.payload = {"os": "windows", "spawn_success": 1.5}
        c = rs.candidate_from_entry({"name": "relay", "url": self.url}, 0)
        self.assertEqual(c.spawn_success, -1.0)

    def test_local_proc_measurement_wins_over_relay_self_report(self):
        _Relay.payload = {"os": "windows", "cpu_cores": 999, "mem_avail_mb": 1}
        c = rs.candidate_from_entry(
            {"name": "local", "kind": "local", "url": self.url}, 0
        )
        real = rs.measure_local()
        self.assertEqual(c.cpu_cores, real["cpu_cores"])
        self.assertEqual(c.mem_avail_mb, real["mem_avail_mb"])
        self.assertEqual(c.os, real["os"])
        # health 补充的稳定性字段仍保留。
        self.assertEqual(c.health, "online")

    def test_unreachable_is_unknown_not_exception(self):
        h = rs.probe_health("http://127.0.0.1:1/v1/health", timeout=0.5)
        self.assertEqual(h.status, "unreachable")
        c = rs.candidate_from_entry({"name": "dead", "url": "http://127.0.0.1:1/"}, 0)
        d = rs.score_candidate(c, NOW)
        self.assertIn("health_unreachable", d.downweight)

    def test_url_userinfo_is_redacted(self):
        safe = rs._safe_url("http://user:secret@example.test:8101/v1/health?token=x")
        self.assertNotIn("secret", safe)
        self.assertNotIn("token", safe)
        self.assertIn("example.test:8101", safe)


class OutputTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.log = self.base / "routing-shadow.jsonl"
        self.out = self.base / "routing-cutover-shadow.json"

    def tearDown(self):
        self._tmp.cleanup()

    def entries(self):
        return [
            {"name": "local", "kind": "local", "adapter_fits": True, "wanted": True},
            {"name": "remote", "kind": "resident", "priority": 200, "order": 0},
        ]

    def test_run_writes_real_rows_and_shadow_cutover(self):
        decisions, doc = rs.run(
            self.entries(),
            decision_log=self.log,
            shadow_out=self.out,
            trace="t-123",
            now=NOW,
        )
        self.assertEqual(len(decisions), 2)
        rows = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertEqual(row["mode"], "shadow")
            self.assertEqual(row["trace"], "t-123")
            self.assertEqual(row["event"], "route.decision")
            self.assertIn("score", row)
            self.assertIn("unknown", row)
            self.assertIn("inputs", row)
        local = next(r for r in rows if r["candidate"] == "local")
        self.assertGreater(local["inputs"]["cpu_cores"], 0)
        self.assertGreater(local["inputs"]["mem_avail_mb"], 0)
        self.assertEqual(local["inputs"]["est_mb"], 0)
        self.assertEqual(doc["mode"], "shadow")
        self.assertFalse(doc["applied"])
        self.assertEqual(doc["trace"], "t-123")
        self.assertEqual(doc["selected"], doc["ranked"][0]["candidate"])
        self.assertEqual(doc["cutover_exit"], str(self.out))
        self.assertEqual(oct(self.out.stat().st_mode & 0o777), oct(0o600))
        self.assertEqual(oct(self.log.stat().st_mode & 0o777), oct(0o600))

    def test_append_is_idempotent_by_caller_not_rewritten(self):
        rs.run(self.entries(), decision_log=self.log, shadow_out=self.out, now=NOW)
        rs.run(self.entries(), decision_log=self.log, shadow_out=self.out, now=NOW + 1)
        rows = self.log.read_text().splitlines()
        self.assertEqual(len(rows), 4)

    def test_cli_real_path(self):
        cf = self.base / "candidates.json"
        cf.write_text(json.dumps(self.entries()))
        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "harness" / "routing_shadow.py"),
                "--candidates",
                str(cf),
                "--decision-log",
                str(self.log),
                "--shadow-out",
                str(self.out),
                "--now",
                str(NOW),
                "--trace",
                "cli-trace",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ROUTING-SHADOW-DONE", proc.stdout)
        self.assertIn("applied=false", proc.stdout)
        self.assertTrue(self.log.exists())
        self.assertTrue(self.out.exists())

    def test_cli_bad_candidates_rc2(self):
        cf = self.base / "bad.json"
        cf.write_text(json.dumps({"nope": True}))
        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "harness" / "routing_shadow.py"),
                "--candidates",
                str(cf),
                "--decision-log",
                str(self.log),
                "--shadow-out",
                str(self.out),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("ROUTING-SHADOW-ERROR", proc.stderr)
        self.assertFalse(self.log.exists())


if __name__ == "__main__":
    unittest.main()
