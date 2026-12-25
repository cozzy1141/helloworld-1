#!/usr/bin/env python3
"""Fail-first tests for shadow combination gate. Session terminology."""
import copy, json, subprocess, sys, unittest
from pathlib import Path
from combination_gate import judge, plan_bisect

HERE = Path(__file__).parent
A="a"*40; B="b"*40; C="c"*40; D="d"*40; T="e"*40; T2="f"*40

def cand(cid, head, **kw):
    d={"change_id":cid,"session_id":f"s-{cid}","head_sha":head,
       "tests_pass":True,"smoke_pass":True,"conflicts":False,"depends_on":[]}
    d.update(kw); return d

def prefix(n, status="PASS", tree=T, sha=C, **wt):
    whole={"build_pass":True,"vet_pass":True,"tests_pass":True,"smoke_pass":True}
    if status=="FAIL": whole["tests_pass"]=False
    whole.update(wt)
    return {"prefix_len":n,"candidate_sha":sha,"tree_hash":tree,"status":status,
            "whole_tree":whole,"evidence":f"runner:prefix{n}","checked_at":"2026-12-25T19:30:00+08:00"}

def base():
    return {"mode":"shadow","repo":"bridge","base_main_sha":A,"candidate_sha":C,
            "tree_hash":T,"ff_possible":True,
            "candidates":[cand("c1",B),cand("c2",D)],
            "prefix_results":[prefix(1,sha=B,tree=T2),prefix(2)]}

class Gate(unittest.TestCase):
    def test_green_full_prefix_only_suggests_ff_never_executes(self):
        r=judge(base())
        self.assertEqual(r["verdict"],"PASS"); self.assertEqual(r["action"],"SHADOW_FF_SUGGESTED")
        self.assertFalse(r["applied"]); self.assertFalse(r["ff_executed"]); self.assertTrue(r["shadow"])
        self.assertEqual(r["ff_suggestion"]["from_sha"],A)
        self.assertEqual(r["ff_suggestion"]["to_sha"],C)
        self.assertEqual(r["ff_suggestion"]["tree_hash"],T)
        self.assertEqual(r["ff_suggestion"]["change_ids"],["c1","c2"])

    def test_non_shadow_mode_refused_unknown(self):
        d=base(); d["mode"]="live"
        r=judge(d); self.assertEqual((r["verdict"],r["action"]),("UNKNOWN","SHADOW_HOLD"))
        self.assertFalse(r["ff_executed"])

    def test_empty_candidates_unknown_no_denominator(self):
        d=base(); d["candidates"]=[]; d["prefix_results"]=[]
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_empty_or_bad_sha_unknown_not_pass(self):
        for k,v in [("base_main_sha",""),("candidate_sha","xyz"),("tree_hash",None),("ff_possible","yes")]:
            d=base(); d[k]=v; self.assertEqual(judge(d)["verdict"],"UNKNOWN",k)

    def test_bool_int_confusion_unknown(self):
        d=base(); d["candidates"][0]["tests_pass"]=1
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")
        d=base(); d["prefix_results"][1]["prefix_len"]=True
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_missing_full_prefix_unknown(self):
        d=base(); d["prefix_results"]=[prefix(1,sha=B,tree=T2)]
        r=judge(d); self.assertEqual(r["verdict"],"UNKNOWN"); self.assertIn("missing_full_prefix",r["reasons"])

    def test_full_prefix_binding_mismatch_unknown(self):
        d=base(); d["prefix_results"][1]["tree_hash"]=T2
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")
        d=base(); d["prefix_results"][1]["evidence"]=""
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_status_whole_tree_inconsistent_unknown(self):
        d=base(); d["prefix_results"][1]=prefix(2,"PASS",tests_pass=False)
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_not_ff_is_fail_rebuild_no_eject(self):
        d=base(); d["ff_possible"]=False
        r=judge(d); self.assertEqual((r["verdict"],r["action"]),("FAIL","SHADOW_REBUILD"))
        self.assertEqual(r["eject"],[])

    def test_red_full_with_bisect_data_ejects_first_bad_and_suggests_green_prefix(self):
        d=base(); d["candidates"].append(cand("c3","1"*40))
        d["candidate_sha"]="2"*40; d["tree_hash"]="3"*40
        d["prefix_results"]=[prefix(1,sha=B,tree=T2),
                             prefix(2,"FAIL",sha=C,tree=T),
                             prefix(3,"FAIL",sha="2"*40,tree="3"*40)]
        r=judge(d)
        self.assertEqual((r["verdict"],r["action"]),("FAIL","SHADOW_EJECT"))
        self.assertEqual([e["change_id"] for e in r["eject"]],["c2"])
        self.assertEqual(r["ff_suggestion"]["change_ids"],["c1"])
        self.assertEqual(r["ff_suggestion"]["to_sha"],B)
        self.assertEqual(r["rebuild_change_ids"],["c3"])  # tree changes after eject: retest, not FF
        self.assertFalse(r["ff_executed"])

    def test_red_full_without_bisect_data_requests_bisect_no_blind_eject(self):
        d=base(); d["candidates"].append(cand("c3","1"*40)); d["candidates"].append(cand("c4","4"*40))
        d["candidate_sha"]="2"*40; d["tree_hash"]="3"*40
        d["prefix_results"]=[prefix(4,"FAIL",sha="2"*40,tree="3"*40)]
        r=judge(d)
        self.assertEqual((r["verdict"],r["action"]),("FAIL","SHADOW_BISECT_REQUIRED"))
        self.assertEqual(r["eject"],[]); self.assertEqual(r["next_probe_prefix_len"],2)

    def test_single_red_ejects_sole(self):
        d=base(); d["candidates"]=[cand("c1",B)]; d["candidate_sha"]=B; d["tree_hash"]=T2
        d["prefix_results"]=[prefix(1,"FAIL",sha=B,tree=T2)]
        r=judge(d); self.assertEqual([e["change_id"] for e in r["eject"]],["c1"])
        self.assertIsNone(r["ff_suggestion"])

    def test_unknown_prefix_holds_no_eject(self):
        d=base(); d["prefix_results"][1]=prefix(2,"UNKNOWN")
        r=judge(d); self.assertEqual((r["verdict"],r["action"]),("UNKNOWN","SHADOW_HOLD"))
        self.assertEqual(r["eject"],[])

    def test_nonmonotonic_fail_then_pass_unknown_flaky(self):
        d=base(); d["prefix_results"]=[prefix(1,"FAIL",sha=B,tree=T2),prefix(2)]
        r=judge(d); self.assertEqual(r["verdict"],"UNKNOWN"); self.assertEqual(r["eject"],[])

    def test_duplicate_candidate_unknown(self):
        d=base(); d["candidates"][1]["change_id"]="c1"
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_dependency_must_be_earlier(self):
        d=base(); d["candidates"][0]["depends_on"]=["c2"]
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_eject_cascades_to_dependents_only(self):
        d=base(); d["candidates"]=[cand("c1",B),cand("c2",D),
                                  cand("c3","1"*40,depends_on=["c2"]),cand("c4","4"*40)]
        d["candidate_sha"]="2"*40; d["tree_hash"]="3"*40
        d["prefix_results"]=[prefix(1,sha=B,tree=T2),prefix(2,"FAIL",sha=C,tree=T),
                             prefix(4,"FAIL",sha="2"*40,tree="3"*40)]
        r=judge(d)
        self.assertEqual([e["change_id"] for e in r["eject"]],["c2","c3"])
        self.assertEqual(r["eject"][1]["reason"],"depends_on_ejected:c2")
        self.assertEqual(r["rebuild_change_ids"],["c4"])

    def test_per_candidate_conflict_ejects_even_if_tree_green(self):
        d=base(); d["candidates"][1]["conflicts"]=True
        r=judge(d); self.assertEqual(r["action"],"SHADOW_EJECT")
        self.assertEqual([e["change_id"] for e in r["eject"]],["c2"])

    def test_require_all_prefixes_flag(self):
        d=base(); d["require_all_prefixes"]=True; d["prefix_results"]=[prefix(2)]
        self.assertEqual(judge(d)["verdict"],"UNKNOWN")

    def test_legacy_successor_shape_unknown_no_prefix_tree(self):
        legacy={"beta_head":B,"main_head":A,"ff_possible":True,
                "packages":[{"name":"p1","sha256":"x","tests_pass":True,"smoke_pass":True,"conflicts":False}]}
        r=judge(legacy); self.assertEqual(r["verdict"],"UNKNOWN")
        self.assertIn("legacy_no_prefix_tree",r["reasons"])

    def test_plan_bisect(self):
        self.assertEqual(plan_bisect(4,{4:"FAIL"}),2)
        self.assertEqual(plan_bisect(4,{2:"PASS",4:"FAIL"}),3)
        self.assertEqual(plan_bisect(4,{2:"FAIL",4:"FAIL"}),1)
        self.assertIsNone(plan_bisect(4,{1:"PASS",2:"FAIL",4:"FAIL"}))
        self.assertIsNone(plan_bisect(1,{1:"FAIL"}))

    def test_cli_exit_codes_and_json(self):
        for payload,want in [(base(),0)]:
            p=subprocess.run([sys.executable,str(HERE/"combination_gate.py")],
                             input=json.dumps(payload),text=True,capture_output=True)
            self.assertEqual(p.returncode,want,p.stderr)
            self.assertEqual(json.loads(p.stdout)["action"],"SHADOW_FF_SUGGESTED")
        d=base(); d["prefix_results"][1]=prefix(2,"UNKNOWN")
        p=subprocess.run([sys.executable,str(HERE/"combination_gate.py")],
                         input=json.dumps(d),text=True,capture_output=True)
        self.assertEqual(p.returncode,3)
        p=subprocess.run([sys.executable,str(HERE/"combination_gate.py")],
                         input="{bad",text=True,capture_output=True)
        self.assertEqual(p.returncode,3); self.assertEqual(json.loads(p.stdout)["verdict"],"UNKNOWN")

if __name__=="__main__":
    unittest.main()
