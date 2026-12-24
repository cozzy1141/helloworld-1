#!/usr/bin/env python3
import json, subprocess, sys, tempfile, unittest
from pathlib import Path
HERE = Path(__file__).parent
GATE = HERE / "evidence_layer_gate.py"

def run(entries, *extra):
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "claims.json"
        p.write_text(json.dumps({"entries": entries}))
        r = subprocess.run([sys.executable, str(GATE), "--claims", str(p),
                            "--today", "2026-12-25", "--json", *extra],
                           capture_output=True, text=True)
        return r.returncode, json.loads(r.stdout) if r.stdout.strip() else {}

def deploy(**kw):
    e = {"id": "d1", "kind": "deploy", "owner": "main", "verdict": "PASS",
         "head": "abc123", "image_digest": "sha256:aa",
         "sources": [
             {"kind": "registry", "ref": "cnb:build/1", "head": "abc123",
              "image_digest": "sha256:aa", "date": "2026-12-25"},
             {"kind": "probe", "ref": "probe:healthy", "head": "abc123",
              "image_digest": "sha256:aa", "date": "2026-12-25"}]}
    e.update(kw); return e

def enable(**kw):
    e = {"id": "e1", "kind": "enable", "owner": "main", "verdict": "PASS",
         "flag": "relay_zstd", "head": "abc123",
         "claim": {"claim_id": "c1", "owner": "main", "flag": "relay_zstd",
                   "target": "prod", "rollback": "flag=off",
                   "status": "claimed", "date": "2026-12-25"},
         "sources": [{"kind": "flag_readback", "ref": "db:flag=on",
                      "flag": "relay_zstd", "value": "on",
                      "date": "2026-12-25"}]}
    e.update(kw); return e

def frames(**kw):
    e = {"id": "f1", "kind": "frames", "owner": "main", "verdict": "PASS",
         "frames": 42,
         "sources": [{"kind": "true_row", "ref": "db:frames_window/1",
                      "frames": 42, "window": "60m", "date": "2026-12-25"}]}
    e.update(kw); return e

class T(unittest.TestCase):
    def test_deploy_dual_source_green(self):
        rc, o = run([deploy()], "--enforce")
        self.assertEqual((rc, o["status"]), (0, "GREEN"))

    def test_deploy_single_or_selfreport_red(self):
        rc, o = run([deploy(sources=deploy()["sources"][:1])], "--enforce")
        self.assertEqual(rc, 1); self.assertTrue(any("corroboration" in v for v in o["violations"]))
        rc, o = run([deploy(sources=[
            {"kind": "report", "ref": "md:x", "head": "abc123", "date": "2026-12-25"},
            {"kind": "transcript", "ref": "t:1", "head": "abc123", "date": "2026-12-25"}])], "--enforce")
        self.assertEqual(rc, 1)

    def test_deploy_source_disagreement_red(self):
        s = deploy()["sources"]; s[1] = {**s[1], "head": "zzz999"}
        rc, o = run([deploy(sources=s)], "--enforce")
        self.assertEqual(rc, 1); self.assertTrue(any("disagree" in v for v in o["violations"]))

    def test_enable_without_claim_red(self):
        e = enable(); del e["claim"]
        rc, o = run([e], "--enforce")
        self.assertEqual(rc, 1); self.assertTrue(any("claim" in v for v in o["violations"]))

    def test_enable_claim_mismatch_or_no_readback_red(self):
        e = enable(); e["claim"] = {**e["claim"], "flag": "other"}
        rc, _ = run([e], "--enforce"); self.assertEqual(rc, 1)
        rc, _ = run([enable(sources=[])], "--enforce"); self.assertEqual(rc, 1)
        rc, o = run([enable()], "--enforce"); self.assertEqual((rc, o["status"]), (0, "GREEN"))

    def test_frames_zero_or_missing_red(self):
        for kw in ({"frames": 0}, {"frames": None}, {"sources": []}):
            rc, _ = run([frames(**kw)], "--enforce"); self.assertEqual(rc, 1, kw)

    def test_frames_true_row_green_estimate_red(self):
        rc, o = run([frames()], "--enforce"); self.assertEqual((rc, o["status"]), (0, "GREEN"))
        e = frames(sources=[{"kind": "estimate", "ref": "md:x", "frames": 42, "date": "2026-12-25"}])
        rc, _ = run([e], "--enforce"); self.assertEqual(rc, 1)
        e = frames(sources=[{"kind": "true_row", "ref": "db:1", "frames": 0,
                             "window": "60m", "date": "2026-12-25"}])
        rc, _ = run([e], "--enforce"); self.assertEqual(rc, 1)

    def test_unknown_verdict_and_stale_source_red_shadow_rc0(self):
        rc, o = run([deploy(verdict="UNKNOWN")], "--enforce"); self.assertEqual(rc, 1)
        s = deploy()["sources"]; s[0] = {**s[0], "date": "2026-12-01"}
        rc, o = run([deploy(sources=s)])  # shadow
        self.assertEqual(rc, 0); self.assertEqual(o["status"], "RED")

    def test_missing_or_empty_unknown_rc2(self):
        r = subprocess.run([sys.executable, str(GATE), "--claims", "/nonexistent.json", "--json"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(json.loads(r.stdout)["status"], "UNKNOWN")
        rc, o = run([], "--enforce"); self.assertEqual((rc, o["status"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
