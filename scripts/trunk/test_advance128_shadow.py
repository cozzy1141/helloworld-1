#!/usr/bin/env python3
"""advance128-01 fail-first: evidence provenance, namespace, CAS, hold."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import shadow_runner, trunk_caller  # noqa: E402
ON = {"TRUNK_CALLER_ENABLED": "1", "TRUNK_CALLER_MODE": "shadow"}
A, B, C, E = "a"*40, "b"*40, "c"*40, "e"*40

def green_event(eid="train-20261226-1400-abc123"):
    return {"event_id": eid, "repo": "bridge", "gate_input": {
        "mode": "shadow", "repo": "bridge", "base_main_sha": A,
        "candidate_sha": C, "tree_hash": E, "ff_possible": True,
        "candidates": [{"change_id": "c1", "session_id": "s1", "head_sha": B,
                        "tests_pass": True, "smoke_pass": True,
                        "conflicts": False, "depends_on": []}],
        "prefix_results": [{"prefix_len": 1, "candidate_sha": C, "tree_hash": E,
            "status": "PASS", "evidence": "runner:p1", "checked_at": "t",
            "whole_tree": {"build_pass": True, "vet_pass": True,
                           "tests_pass": True, "smoke_pass": True}}]}}

class T(unittest.TestCase):
    def test01_extract_carries_queue_evidence_with_provenance(self):
        pq = {"main_head": A, "queue": [{"包名": "c1", "状态": "queued",
            "session_id": "s1", "head_sha": B, "tests_pass": True,
            "smoke_pass": True, "conflicts": False, "depends_on": [],
            "owner": "keeper-x", "commit": C}]}
        tr = shadow_runner.extract_train(pq, {"tasks": []}, states=("queued",))
        c = tr["candidates"][0]
        for k in shadow_runner.CAND_FIELDS:
            self.assertIsNotNone(c.get(k), k)
            self.assertEqual(c["evidence_source"][k], "push_queue", k)
        self.assertEqual(c["head_sha"], B)  # commit must not masquerade as head
        audit = shadow_runner.audit_evidence(tr)
        self.assertEqual(audit["complete"], 1); self.assertEqual(audit["total"], 1)

    def test01b_owner_and_commit_are_not_evidence(self):
        pq = {"main_head": A, "queue": [{"包名": "c1", "状态": "queued",
              "owner": "someone", "commit": C}]}
        c = shadow_runner.extract_train(pq, {}, states=("queued",))["candidates"][0]
        self.assertIsNone(c["session_id"]); self.assertIsNone(c["head_sha"])
        self.assertEqual(c["evidence_source"]["session_id"], "missing")

    def test02_overlay_cannot_override_identity(self):
        pq = {"main_head": A, "queue": [{"包名": "c1", "状态": "queued"}]}
        tr = shadow_runner.extract_train(pq, {}, states=("queued",))
        r = shadow_runner.run_shadow(tr, {"candidates": {"c1": {
            "change_id": "evil", "session_id": "s1", "head_sha": B,
            "tests_pass": True, "smoke_pass": True, "conflicts": False,
            "depends_on": []}}, "candidate_sha": C, "tree_hash": E,
            "ff_possible": True, "prefix_results": []},
            gate_path=str(HERE/"combination_gate.py"))
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        self.assertTrue(any("overlay_identity_override" in x for x in r["reasons"]))

    def test03_writeback_namespace_and_no_dispatch(self):
        r = trunk_caller.handle_train_candidate(green_event(), env=ON)
        self.assertEqual(r["verdict"], "PASS")
        self.assertTrue(r["push_entry"]["包名"].startswith("trunk-shadow:train:"))
        self.assertNotEqual(r["task_row"]["状态"], "ready")  # keeper must not dispatch shadow
        self.assertEqual(r["push_entry"]["状态"], "shadow_pass")
        with tempfile.TemporaryDirectory() as d:
            tt, pq = Path(d)/"tt.json", Path(d)/"pq.json"
            tt.write_text(json.dumps({"tasks": [{"id": "x", "状态": "ready"}]}))
            # real package whose name equals the raw event_id must survive
            pq.write_text(json.dumps({"queue": [{"包名": r["event_id"], "状态": "queued"}]}))
            trunk_caller.write_results(r, tt, pq)
            q = json.loads(pq.read_text())["queue"]
            self.assertEqual(len(q), 2)
            self.assertIn({"包名": r["event_id"], "状态": "queued"}, q)

    def test04_event_id_namespace_validated_and_default_unique(self):
        for bad in ("train-hook", "../x", "a b", "queued", ""):
            r = trunk_caller.handle_train_candidate(green_event(bad), env=ON)
            self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"), bad)
            self.assertTrue(any("event_id" in x for x in r["reasons"]), (bad, r["reasons"]))
        ev = green_event(); del ev["event_id"]
        r1 = trunk_caller.handle_train_candidate(ev, env=ON)
        self.assertRegex(r1["event_id"], r"^train-\d{8}-\d{6}-[0-9a-f]{12}$")

    def test05_cas_refuses_stale_and_partial_rollback(self):
        r = trunk_caller.handle_train_candidate(green_event(), env=ON)
        with tempfile.TemporaryDirectory() as d:
            tt, pq = Path(d)/"tt.json", Path(d)/"pq.json"
            tt.write_text('{"tasks":[]}'); pq.write_text('{"queue":[]}')
            import hashlib
            stale = hashlib.sha256(b"other").hexdigest()
            with self.assertRaises(trunk_caller.CASConflict):
                trunk_caller.write_results(r, tt, pq, expected_sha256={str(pq): stale})
            self.assertEqual(tt.read_text(), '{"tasks":[]}')
            self.assertEqual(pq.read_text(), '{"queue":[]}')

    def test06_mode_must_be_shadow(self):
        for mode in ("real", "REAL", "on", ""):
            r = trunk_caller.handle_train_candidate(
                green_event(), env={"TRUNK_CALLER_ENABLED": "1", "TRUNK_CALLER_MODE": mode})
            self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"), mode)

    def test07_hold_checker(self):
        import hold_check
        r = trunk_caller.handle_train_candidate({"event_id": "train-20261226-1401-abc123",
            "push_queue": {"queue": [{"包名": "c1", "状态": "queued"}], "main_head": A},
            "task_table": {"tasks": []}}, env=ON)
        v = hold_check.check_result(r)
        self.assertTrue(v["ok"], v)
        bad = dict(r); bad["ff_suggestion"] = {"to_sha": C}
        self.assertFalse(hold_check.check_result(bad)["ok"])
        bad2 = json.loads(json.dumps(r)); bad2["push_entry"]["状态"] = "queued"
        self.assertFalse(hold_check.check_result(bad2)["ok"])

    def test08_hook_loads_env_file_and_isolated_event(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d/"tt.json").write_text('{"tasks":[]}')
            (d/"pq.json").write_text(json.dumps({"main_head": A, "queue": [
                {"包名": "c1", "状态": "queued"}]}))
            (d/"trunk-caller.env").write_text(
                "TRUNK_CALLER_ENABLED=1\nTRUNK_CALLER_MODE=shadow\nTRUNK_CALLER_REAL=1\n")
            env = {k: v for k, v in os.environ.items() if not k.startswith("TRUNK_CALLER")}
            p = subprocess.run([sys.executable, str(HERE/"trunk_hook.py"), "train",
                "--push-queue", str(d/"pq.json"), "--task-table", str(d/"tt.json"),
                "--env-file", str(d/"trunk-caller.env"), "--states", "queued"],
                capture_output=True, text=True, env=env)
            self.assertEqual(p.returncode, 3, p.stdout + p.stderr)  # HOLD, not disabled-pass
            out = json.loads(p.stdout)
            self.assertNotIn("caller_disabled", out["reasons"])
            self.assertFalse(out["real_requested"])  # REAL stripped even from env file
            q = json.loads((d/"pq.json").read_text())["queue"]
            self.assertEqual(q[0]["状态"], "queued")  # original untouched
            self.assertTrue(q[-1]["包名"].startswith("trunk-shadow:train:"))

    def test09_stale_base_holds(self):
        pq = {"main_head": A, "beta_head": "1"*40,
              "queue": [{"包名": "c1", "状态": "queued"}]}
        tr = shadow_runner.extract_train(pq, {"tasks": [], "beta_head": "2ca4c67"},
                                        states=("queued",))
        r = shadow_runner.run_shadow(tr, None,
                                     gate_path=str(HERE/"combination_gate.py"))
        self.assertEqual(r["action"], "SHADOW_HOLD")
        self.assertTrue(any("base_stale" in x for x in r["reasons"]))

if __name__ == "__main__":
    unittest.main()
