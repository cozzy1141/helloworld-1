#!/usr/bin/env python3
import json, sqlite3, sys, tempfile, time, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import enable, verify

NOW = int(time.time() * 1000)

class TestEnable(unittest.TestCase):
    def test_literal_secret_rejected(self):
        cfg = {"channels": [{"id": "subq", "base_url": "https://x", "model": "m", "api_key_ref": "sk-plain"}]}
        self.assertTrue(enable.validate_config(cfg))

    def test_wanai_1214_allowed_gptload_banned(self):
        ok = {"channels": [{"id": "temp", "base_url": "https://x", "api_key_ref": "$K",
                            "model": "wanai/deepseek-ai/DeepSeek-V4.1-Flash-1214"}]}
        self.assertEqual(enable.validate_config(ok), [])
        bad = {"channels": [{"id": "g", "base_url": "https://x", "api_key_ref": "$K",
                             "model": "gptload/deepseek-v4.1-flash-1214"}]}
        self.assertTrue(enable.validate_config(bad))

    def test_shadow_cutover_not_rolled(self):
        block = enable.desired_block("/c.json", "/s.json", "shadow", NOW)
        cur = dict(block, cutover_at_ms=NOW + 3600_000)
        msg, changed = enable.plan({"channel_health": cur}, block)
        self.assertFalse(changed, msg)

    def test_apply_idempotent_with_backup(self):
        with tempfile.TemporaryDirectory() as d:
            bp = Path(d) / "backends.json"; bp.write_text('{"backends": []}')
            cp = Path(d) / "channel-health.json"
            cp.write_text(json.dumps({"channels": [{"id": "hy", "base_url": "https://x",
                                                     "model": "m", "api_key_ref": "$K"}]}))
            args = ["--backends", str(bp), "--config", str(cp), "--mode", "enforce"]
            self.assertEqual(enable.main(args), 0)               # dry-run
            self.assertNotIn("channel_health", bp.read_text())
            self.assertEqual(enable.main(args + ["--apply"]), 0)
            self.assertIn('"mode": "enforce"', bp.read_text())
            self.assertEqual(len(list(Path(d).glob("*.bak-*"))), 1)
            self.assertEqual(enable.main(args + ["--apply"]), 0)  # 幂等
            self.assertEqual(len(list(Path(d).glob("*.bak-*"))), 1)

class TestVerify(unittest.TestCase):
    def _db(self, d, finished):
        p = Path(d) / "bridge.db"; con = sqlite3.connect(p)
        con.execute("CREATE TABLE channel_probe_ticks (tick_id TEXT, finished_at_ms INTEGER)")
        con.execute("CREATE TABLE channel_probe_results (tick_id TEXT)")
        con.execute("INSERT INTO channel_probe_ticks VALUES ('t1', ?)", (finished,))
        con.execute("INSERT INTO channel_probe_results VALUES ('t1')")
        con.commit(); con.close(); return str(p)

    def test_pass(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "decisions.jsonl"
            log.write_text(json.dumps({"action": "deny", "channel": "subq",
                "classification": "auth_disabled", "reason": "open:auth_disabled",
                "generated_at_ms": NOW}) + "\n" + json.dumps(
                {"action": "summary", "checked": 2, "denied": 1, "generated_at_ms": NOW}) + "\n")
            self.assertEqual(verify.main(["--decision-log", str(log), "--db", self._db(d, NOW)]), 0)

    def test_missing_is_unknown_not_pass(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(verify.main(["--decision-log", f"{d}/nope.jsonl",
                                          "--db", f"{d}/nope.db"]), 3)

    def test_stale_tick_fails(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "l.jsonl"
            log.write_text(json.dumps({"action": "summary", "checked": 1,
                                       "generated_at_ms": NOW}) + "\n")
            self.assertEqual(verify.main(["--decision-log", str(log),
                                          "--db", self._db(d, NOW - 3600_000)]), 1)

if __name__ == "__main__":
    unittest.main(verbosity=2)
