import json, os, subprocess, sys, tempfile, unittest
HERE=os.path.dirname(os.path.abspath(__file__)); GATE=os.path.join(HERE,"version_handshake_gate.py")
def run(reg,obs,enforce=False):
    with tempfile.TemporaryDirectory() as d:
        rp=os.path.join(d,"reg.json"); op=os.path.join(d,"obs.json")
        json.dump(reg,open(rp,"w")); json.dump(obs,open(op,"w"))
        cmd=[sys.executable,GATE,"--registry",rp,"--observed",op,"--json"]+(["--enforce"] if enforce else [])
        r=subprocess.run(cmd,capture_output=True,text=True)
        return r.returncode, json.loads(r.stdout or "{}")
REG={"entries":[{"component":"bridge","owner":"core","protocol_version":3,"min_peer_version":2},
                {"component":"executor","owner":"core","protocol_version":3,"min_peer_version":2}]}
OBS={"reports":[{"component":"bridge","reported_version":3,"peer_version":3},
                {"component":"executor","reported_version":3,"peer_version":2}]}
class T(unittest.TestCase):
    def kinds(self,o): return {v["kind"] for v in o["violations"]}
    def test_clean_pass(self):
        rc,o=run(REG,OBS,True); self.assertEqual((rc,o["verdict"]),(0,"PASS"))
    def test_version_mismatch_enforce_red_shadow_rc0(self):
        obs={"reports":[{"component":"bridge","reported_version":2,"peer_version":3},{"component":"executor","reported_version":3,"peer_version":3}]}
        rc,o=run(REG,obs); self.assertEqual(rc,0); self.assertIn("version_mismatch",self.kinds(o))
        rc,o=run(REG,obs,True); self.assertEqual(rc,1)
    def test_peer_too_old(self):
        obs={"reports":[{"component":"bridge","reported_version":3,"peer_version":1},{"component":"executor","reported_version":3,"peer_version":3}]}
        rc,o=run(REG,obs,True); self.assertEqual(rc,1); self.assertIn("peer_too_old",self.kinds(o))
    def test_unregistered_and_ghost(self):
        obs={"reports":[{"component":"rogue","reported_version":3,"peer_version":3}]}
        rc,o=run(REG,obs,True); self.assertTrue({"unregistered_component","ghost_entry"}<=self.kinds(o))
    def test_unknown_version_not_pass(self):
        obs={"reports":[{"component":"bridge","reported_version":"UNKNOWN","peer_version":3},{"component":"executor","reported_version":3,"peer_version":3}]}
        rc,o=run(REG,obs,True); self.assertEqual(rc,1); self.assertIn("unknown_version",self.kinds(o))
    def test_duplicate_and_missing_fields(self):
        reg={"entries":[REG["entries"][0],REG["entries"][0],{"component":"x"}]}
        rc,o=run(reg,OBS,True); self.assertTrue({"duplicate","missing_fields"}<=self.kinds(o))
    def test_min_peer_gt_protocol_invalid(self):
        reg={"entries":[{"component":"bridge","owner":"c","protocol_version":2,"min_peer_version":3}]}
        rc,o=run(reg,OBS,True); self.assertIn("invalid_window",self.kinds(o))
    def test_bad_input_rc2_unknown(self):
        rc,o=run({"entries":"nope"},OBS,True); self.assertEqual((rc,o["verdict"]),(2,"UNKNOWN"))
if __name__=="__main__": unittest.main()
