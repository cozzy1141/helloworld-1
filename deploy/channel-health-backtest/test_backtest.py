#!/usr/bin/env python3
"""channel-health 切流后回测判据 fail-first 测试（纯标准库）。

格式对齐 22b verify.py / 2148 文档：action=summary|deny|shadow_would_deny，
generated_at_ms，summary checked/denied/mode/cutover_at_ms/reason；
现有格式无 selected/filtered（出现时才校验，不造新格式）。
"""
import json, sqlite3, subprocess, sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import backtest as bt

NOW = 1_800_000_000_000
MAX_AGE = 600_000


def summary(ts, mode="shadow", checked=2, denied=1, **kw):
    r = {"action": "summary", "generated_at_ms": ts, "checked": checked,
         "denied": denied, "mode": mode}
    r.update(kw); return r


def deny(ts, action="shadow_would_deny", channel="subq", **kw):
    r = {"action": action, "channel": channel,
         "classification": "auth_disabled", "reason": "open:auth_disabled",
         "generated_at_ms": ts}
    r.update(kw); return r


def write_log(d, name, rows):
    p = Path(d) / name
    p.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return p


def write_db(d, name, ticks):
    """ticks: [(tick_id, finished_at_ms, n_results)]"""
    p = Path(d) / name
    con = sqlite3.connect(p)
    con.execute("CREATE TABLE channel_probe_ticks (tick_id INTEGER, finished_at_ms INTEGER)")
    con.execute("CREATE TABLE channel_probe_results (tick_id INTEGER, channel TEXT)")
    for tid, fin, n in ticks:
        con.execute("INSERT INTO channel_probe_ticks VALUES (?,?)", (tid, fin))
        for i in range(n):
            con.execute("INSERT INTO channel_probe_results VALUES (?,?)", (tid, f"ch{i}"))
    con.commit(); con.close()
    return p


class Shadow(unittest.TestCase):
    def ev(self, before, after, now=NOW):
        return bt.evaluate_shadow(before, after, now, MAX_AGE)

    def test_growth_fresh_fields_pass(self):
        b = [deny(NOW - 240_000), summary(NOW - 240_000)]
        a = b + [deny(NOW - 1_000), summary(NOW - 1_000)]
        st, msg = self.ev(b, a); self.assertEqual(st, "PASS", msg)

    def test_old_reread_no_growth_fail(self):
        b = [deny(NOW - 1_000), summary(NOW - 1_000)]
        st, _ = self.ev(b, list(b)); self.assertEqual(st, "FAIL")

    def test_count_rollback_fail(self):
        b = [deny(NOW - 240_000), summary(NOW - 240_000), summary(NOW - 1_000)]
        st, _ = self.ev(b, b[:2]); self.assertEqual(st, "FAIL")

    def test_prefix_replaced_fail(self):
        b = [summary(NOW - 240_000)]
        a = [summary(NOW - 200_000), summary(NOW - 1_000)]
        st, _ = self.ev(b, a); self.assertEqual(st, "FAIL")

    def test_new_deny_missing_field_fail(self):
        b = [summary(NOW - 240_000)]
        bad = deny(NOW - 1_000); del bad["classification"]
        st, _ = self.ev(b, b + [bad, summary(NOW - 1_000)])
        self.assertEqual(st, "FAIL")

    def test_new_deny_missing_ts_fail(self):
        b = [summary(NOW - 240_000)]
        bad = deny(NOW - 1_000); del bad["generated_at_ms"]
        st, _ = self.ev(b, b + [bad, summary(NOW - 1_000)])
        self.assertEqual(st, "FAIL")

    def test_stale_summary_fail(self):
        b = [summary(NOW - MAX_AGE - 240_000)]
        a = b + [summary(NOW - MAX_AGE - 1_000)]
        st, _ = self.ev(b, a); self.assertEqual(st, "FAIL")

    def test_future_summary_fail(self):
        b = [summary(NOW - 240_000)]
        a = b + [summary(NOW + 3_600_000)]
        st, _ = self.ev(b, a); self.assertEqual(st, "FAIL")

    def test_summary_reason_config_error_fail(self):
        b = [summary(NOW - 240_000)]
        a = b + [summary(NOW - 1_000, reason="config_error")]
        st, _ = self.ev(b, a); self.assertEqual(st, "FAIL")

    def test_shadow_cutover_passed_fail(self):
        b = [summary(NOW - 240_000)]
        a = b + [summary(NOW - 1_000, cutover_at_ms=NOW - 500)]
        st, _ = self.ev(b, a); self.assertEqual(st, "FAIL")

    def test_missing_rows_unknown(self):
        self.assertEqual(self.ev([], [])[0], "UNKNOWN")
        self.assertEqual(self.ev([], [summary(NOW - 1_000)])[0], "UNKNOWN")


class Enforce(unittest.TestCase):
    def ev(self, rows, now=NOW):
        return bt.evaluate_enforce(rows, now, MAX_AGE)

    def test_deny_true_filter_pass(self):
        rows = [deny(NOW - 1_000, action="deny"),
                summary(NOW - 1_000, mode="enforce")]
        st, msg = self.ev(rows); self.assertEqual(st, "PASS", msg)

    def test_selected_contains_denied_fail(self):
        rows = [deny(NOW - 1_000, action="deny"),
                summary(NOW - 1_000, mode="enforce", selected=["subq", "hy"])]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_selected_excludes_denied_pass(self):
        rows = [deny(NOW - 1_000, action="deny"),
                summary(NOW - 1_000, mode="enforce", selected=["hy"],
                        filtered=["subq"])]
        self.assertEqual(self.ev(rows)[0], "PASS")

    def test_filtered_missing_denied_fail(self):
        rows = [deny(NOW - 1_000, action="deny"),
                summary(NOW - 1_000, mode="enforce", filtered=["other"])]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_shadow_would_deny_only_fail(self):
        rows = [deny(NOW - 1_000),
                summary(NOW - 1_000, mode="enforce")]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_no_deny_example_unknown_not_zero(self):
        rows = [summary(NOW - 1_000, mode="enforce", denied=0)]
        self.assertEqual(self.ev(rows)[0], "UNKNOWN")

    def test_summary_denied_without_deny_row_fail(self):
        rows = [summary(NOW - 1_000, mode="enforce", denied=1)]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_stale_deny_fail(self):
        rows = [deny(NOW - MAX_AGE - 1_000, action="deny"),
                summary(NOW - 1_000, mode="enforce")]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_mode_shadow_fail(self):
        rows = [deny(NOW - 1_000, action="deny"), summary(NOW - 1_000)]
        self.assertEqual(self.ev(rows)[0], "FAIL")

    def test_empty_unknown(self):
        self.assertEqual(self.ev([])[0], "UNKNOWN")


class Probe(unittest.TestCase):
    def test_db_growth_pass(self):
        with tempfile.TemporaryDirectory() as d:
            b = write_db(d, "b.db", [(1, NOW - 240_000, 2)])
            a = write_db(d, "a.db", [(1, NOW - 240_000, 2), (2, NOW - 1_000, 2)])
            st, msg = bt.evaluate_probe_db(b, a, NOW, MAX_AGE)
            self.assertEqual(st, "PASS", msg)

    def test_db_old_reread_fail(self):
        with tempfile.TemporaryDirectory() as d:
            b = write_db(d, "b.db", [(1, NOW - 1_000, 2)])
            st, _ = bt.evaluate_probe_db(b, b, NOW, MAX_AGE)
            self.assertEqual(st, "FAIL")

    def test_db_count_rollback_fail(self):
        with tempfile.TemporaryDirectory() as d:
            b = write_db(d, "b.db", [(1, NOW - 240_000, 2), (2, NOW - 1_000, 2)])
            a = write_db(d, "a.db", [(1, NOW - 240_000, 2)])
            self.assertEqual(bt.evaluate_probe_db(b, a, NOW, MAX_AGE)[0], "FAIL")

    def test_db_missing_unknown(self):
        with tempfile.TemporaryDirectory() as d:
            a = write_db(d, "a.db", [(1, NOW - 1_000, 1)])
            self.assertEqual(
                bt.evaluate_probe_db(Path(d) / "no.db", a, NOW, MAX_AGE)[0],
                "UNKNOWN")

    def test_db_stale_future_fail(self):
        with tempfile.TemporaryDirectory() as d:
            b = write_db(d, "b.db", [(1, NOW - MAX_AGE - 240_000, 1)])
            a = write_db(d, "a.db", [(1, NOW - MAX_AGE - 240_000, 1),
                                     (2, NOW - MAX_AGE - 1_000, 1)])
            self.assertEqual(bt.evaluate_probe_db(b, a, NOW, MAX_AGE)[0], "FAIL")
            a2 = write_db(d, "a2.db", [(1, NOW - 240_000, 1),
                                       (2, NOW + 3_600_000, 1)])
            b2 = write_db(d, "b2.db", [(1, NOW - 240_000, 1)])
            self.assertEqual(bt.evaluate_probe_db(b2, a2, NOW, MAX_AGE)[0], "FAIL")

    def test_jsonl_growth_pass_and_reread_fail(self):
        b = [{"tick_id": 1, "finished_at_ms": NOW - 240_000}]
        a = b + [{"tick_id": 2, "finished_at_ms": NOW - 1_000}]
        self.assertEqual(bt.evaluate_probe_rows(b, a, NOW, MAX_AGE)[0], "PASS")
        self.assertEqual(bt.evaluate_probe_rows(a, list(a), NOW, MAX_AGE)[0], "FAIL")
        self.assertEqual(bt.evaluate_probe_rows([], a, NOW, MAX_AGE)[0], "UNKNOWN")


class Escape(unittest.TestCase):
    def test_no_new_rows_pass(self):
        rows = [deny(NOW - 3_600_000, action="deny"),
                summary(NOW - 3_600_000, mode="enforce")]
        st, msg = bt.evaluate_escape_log(rows, list(rows))
        self.assertEqual(st, "PASS", msg)

    def test_still_growing_fail(self):
        b = [summary(NOW - 240_000, mode="enforce")]
        a = b + [summary(NOW - 1_000, mode="enforce")]
        self.assertEqual(bt.evaluate_escape_log(b, a)[0], "FAIL")

    def test_count_rollback_fail(self):
        b = [summary(NOW - 240_000), summary(NOW - 1_000)]
        self.assertEqual(bt.evaluate_escape_log(b, b[:1])[0], "FAIL")

    def test_missing_rows_unknown(self):
        self.assertEqual(bt.evaluate_escape_log([], [])[0], "UNKNOWN")

    def test_probe_no_growth_pass_growth_fail(self):
        with tempfile.TemporaryDirectory() as d:
            b = write_db(d, "b.db", [(1, NOW - 3_600_000, 1)])
            a = write_db(d, "a.db", [(1, NOW - 3_600_000, 1), (2, NOW - 1_000, 1)])
            self.assertEqual(bt.evaluate_escape_db(b, b)[0], "PASS")
            self.assertEqual(bt.evaluate_escape_db(b, a)[0], "FAIL")
            self.assertEqual(
                bt.evaluate_escape_db(Path(d) / "no.db", b)[0], "UNKNOWN")


class CLI(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(Path(__file__).parent / "backtest.py"), *args],
            capture_output=True, text=True)

    def test_shadow_pair_pass_rc0(self):
        with tempfile.TemporaryDirectory() as d:
            b = [deny(NOW - 240_000), summary(NOW - 240_000)]
            bl = write_log(d, "bl.jsonl", b)
            al = write_log(d, "al.jsonl", b + [deny(NOW - 1_000),
                                               summary(NOW - 1_000)])
            bd = write_db(d, "b.db", [(1, NOW - 240_000, 2)])
            ad = write_db(d, "a.db", [(1, NOW - 240_000, 2), (2, NOW - 1_000, 2)])
            r = self.run_cli("--mode", "shadow", "--before-log", str(bl),
                             "--after-log", str(al), "--before-db", str(bd),
                             "--after-db", str(ad), "--now-ms", str(NOW))
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("OVERALL: PASS", r.stdout)

    def test_missing_file_unknown_rc3(self):
        with tempfile.TemporaryDirectory() as d:
            r = self.run_cli("--mode", "shadow",
                             "--before-log", str(Path(d) / "no1"),
                             "--after-log", str(Path(d) / "no2"),
                             "--now-ms", str(NOW))
            self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
            self.assertIn("UNKNOWN", r.stdout)

    def test_escape_growing_rc1(self):
        with tempfile.TemporaryDirectory() as d:
            b = [summary(NOW - 240_000, mode="enforce")]
            bl = write_log(d, "bl.jsonl", b)
            al = write_log(d, "al.jsonl", b + [summary(NOW - 1_000, mode="enforce")])
            bd = write_db(d, "b.db", [(1, NOW - 240_000, 1)])
            r = self.run_cli("--mode", "escape", "--before-log", str(bl),
                             "--after-log", str(al), "--before-db", str(bd),
                             "--after-db", str(bd), "--now-ms", str(NOW))
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)

    def test_enforce_pair_pass(self):
        with tempfile.TemporaryDirectory() as d:
            rows = [deny(NOW - 1_000, action="deny"),
                    summary(NOW - 1_000, mode="enforce")]
            bl = write_log(d, "bl.jsonl", rows[:1])
            al = write_log(d, "al.jsonl", rows)
            bd = write_db(d, "b.db", [(1, NOW - 240_000, 1)])
            ad = write_db(d, "a.db", [(1, NOW - 240_000, 1), (2, NOW - 1_000, 1)])
            r = self.run_cli("--mode", "enforce", "--before-log", str(bl),
                             "--after-log", str(al), "--before-db", str(bd),
                             "--after-db", str(ad), "--now-ms", str(NOW))
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_bad_json_fail_rc1(self):
        with tempfile.TemporaryDirectory() as d:
            bl = write_log(d, "bl.jsonl", [summary(NOW - 240_000)])
            al = Path(d) / "al.jsonl"
            al.write_text(json.dumps(summary(NOW - 240_000)) + "\n{bad\n")
            r = self.run_cli("--mode", "shadow", "--before-log", str(bl),
                             "--after-log", str(al), "--now-ms", str(NOW))
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
