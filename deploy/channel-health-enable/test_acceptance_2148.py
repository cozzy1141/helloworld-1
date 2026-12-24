#!/usr/bin/env python3
"""2148 fail-first: 假 PASS 面 + canary/rollback 缺件。旧包应红，修后绿。"""
import json, sqlite3, sys, tempfile, time, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import enable, verify

NOW = int(time.time() * 1000)

def mkdb(d, finished=NOW, results_table=True):
    db = Path(d) / "bridge.db"; con = sqlite3.connect(db)
    con.execute("CREATE TABLE channel_probe_ticks (tick_id TEXT, finished_at_ms INTEGER)")
    con.execute("INSERT INTO channel_probe_ticks VALUES ('t1', ?)", (finished,))
    if results_table:
        con.execute("CREATE TABLE channel_probe_results (tick_id TEXT, channel_id TEXT)")
        con.execute("INSERT INTO channel_probe_results VALUES ('t1','hy')")
    con.commit(); con.close(); return db

def mklog(d, summary):
    p = Path(d) / "decisions.jsonl"; p.write_text(json.dumps(summary) + "\n"); return p

class TestVerifyNoFalsePass(unittest.TestCase):
    def test_summary_config_error_not_pass(self):
        # router.go logShadowSummary: Reason=g.err, config_error 时 summary 照写
        with tempfile.TemporaryDirectory() as d:
            log = mklog(d, {"action": "summary", "generated_at_ms": NOW, "checked": 2,
                            "mode": "shadow", "reason": "config_error"})
            state, _ = verify.check_log(str(log), 600_000, NOW)
            self.assertEqual(state, "FAIL")

    def test_summary_ts_missing_or_future_not_pass(self):
        with tempfile.TemporaryDirectory() as d:
            for ts in (0, NOW + 3600_000):
                log = mklog(d, {"action": "summary", "generated_at_ms": ts, "checked": 1, "mode": "shadow"})
                state, _ = verify.check_log(str(log), 600_000, NOW)
                self.assertEqual(state, "FAIL", f"ts={ts}")

    def test_db_future_tick_and_missing_results_table(self):
        with tempfile.TemporaryDirectory() as d:
            state, _ = verify.check_db(str(mkdb(d, finished=NOW + 3600_000)), 600_000, NOW)
            self.assertEqual(state, "FAIL")
        with tempfile.TemporaryDirectory() as d:
            state, _ = verify.check_db(str(mkdb(d, results_table=False)), 600_000, NOW)
            self.assertEqual(state, "UNKNOWN")  # 不许 sqlite 崩栈冒充 FAIL/PASS

    def test_expect_shadow_but_cutover_passed_fails(self):
        with tempfile.TemporaryDirectory() as d:
            log = mklog(d, {"action": "summary", "generated_at_ms": NOW, "checked": 1,
                            "mode": "shadow", "cutover_at_ms": NOW - 1000})
            state, _ = verify.check_log(str(log), 600_000, NOW, expect_mode="shadow")
            self.assertEqual(state, "FAIL")

class TestEnableGuards(unittest.TestCase):
    def _setup(self, d, backends):
        bp = Path(d) / "backends.json"; bp.write_text(json.dumps(backends))
        cp = Path(d) / "channel-health.json"
        cp.write_text(json.dumps({"channels": [{"id": "hy", "base_url": "https://x",
                                                 "model": "m", "api_key_ref": "$K"}]}))
        return bp, cp

    def test_apply_refuses_missing_config(self):
        with tempfile.TemporaryDirectory() as d:
            bp, _ = self._setup(d, {"backends": [{"name": "hy"}]})
            rc = enable.main(["--backends", str(bp), "--config", str(Path(d) / "nope.json"),
                              "--mode", "shadow", "--apply"])
            self.assertNotEqual(rc, 0)
            self.assertNotIn("channel_health", bp.read_text())

    def test_apply_refuses_zero_mapped(self):
        with tempfile.TemporaryDirectory() as d:
            bp, cp = self._setup(d, {"backends": [{"name": "colab-1"}, {"name": "kaggle-1"}]})
            rc = enable.main(["--backends", str(bp), "--config", str(cp),
                              "--mode", "shadow", "--apply"])
            self.assertNotEqual(rc, 0)
            self.assertNotIn("channel_health", bp.read_text())

    def test_block_has_decision_log_path(self):
        block = enable.desired_block("/c/channel-health.json", "/c/state.json", "shadow", NOW)
        self.assertEqual(block.get("decision_log_path"), "/c/channel-health-decisions.jsonl")

    def test_mapping_report(self):
        mapped, unmapped = enable.mapping_report(
            {"backends": [{"name": "hy"}, {"name": "x", "channel_id": "subq"}, {"name": "y"}]},
            ["hy", "subq"])
        self.assertEqual(sorted(mapped), ["hy", "x"])
        self.assertEqual(unmapped, ["y"])

class TestCanaryRollback(unittest.TestCase):
    def test_canary_double_snapshot_requires_advance(self):
        import canary
        with tempfile.TemporaryDirectory() as d:
            log = mklog(d, {"action": "summary", "generated_at_ms": NOW, "checked": 1, "mode": "shadow",
                            "cutover_at_ms": NOW + 3600_000})
            db = mkdb(d)
            # 同一快照读两次（interval=0）: ts 不递增 => 不许 PASS
            rc = canary.main(["--decision-log", str(log), "--db", str(db),
                              "--interval-s", "0", "--expect-mode", "shadow"])
            self.assertNotEqual(rc, 0)

    def test_rollback_dry_run_and_apply(self):
        import rollback
        with tempfile.TemporaryDirectory() as d:
            bp = Path(d) / "backends.json"; bp.write_text('{"backends":[],"channel_health":{"enabled":true}}')
            bak = Path(d) / "backends.json.bak-100"; bak.write_text('{"backends":[]}')
            self.assertEqual(rollback.main(["--backends", str(bp)]), 0)  # dry-run
            self.assertIn("channel_health", bp.read_text())
            self.assertEqual(rollback.main(["--backends", str(bp), "--apply"]), 0)
            self.assertNotIn("channel_health", bp.read_text())
            self.assertTrue(list(Path(d).glob("*.pre-rollback-*")))  # 回滚前再备份

if __name__ == "__main__":
    unittest.main()
