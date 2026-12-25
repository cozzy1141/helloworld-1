#!/usr/bin/env python3
"""PLAN 4.1 capguard acceptance three items gate. Pure stdlib."""
import argparse,datetime,json,sys
MACHINE={"probe","db","gate","registry","true_row","flag_readback"}
def main():
 a=argparse.ArgumentParser();a.add_argument("--evidence",required=True);a.add_argument("--enforce",action="store_true");a.add_argument("--json",action="store_true");a.add_argument("--today");a.add_argument("--max-age-days",type=int,default=7);x=a.parse_args()
 today=datetime.date.fromisoformat(x.today) if x.today else datetime.date.today()
 try: ev=json.load(open(x.evidence))
 except Exception as e:
  print(json.dumps({"verdict":"UNKNOWN","violations":[f"evidence_unreadable:{e}"]}));return 2
 items=ev.get("items") or {};head=ev.get("head");v=[];unknown=[]
 def check(name):
  it=items.get(name)
  if not isinstance(it,dict): unknown.append(f"{name}_missing");return None
  if it.get("source") not in MACHINE: v.append(f"{name}_non_machine_source")
  if not it.get("ref"): v.append(f"{name}_missing_ref")
  try:
   d=datetime.date.fromisoformat(it["date"])
   if d>today or (today-d).days>x.max_age_days: v.append(f"{name}_stale")
  except Exception: v.append(f"{name}_bad_date")
  return it
 it=check("dev_conc_readback")
 if it and it.get("value")!=0: v.append("dev_conc_not_zero")
 it=check("enroll_max_concurrent")
 if it:
  if it.get("value")!=0: v.append("enroll_max_concurrent_not_zero")
  if it.get("persisted") is not True: v.append("enroll_not_persisted")
 it=check("capguard_train_gate")
 if it:
  if it.get("verdict")!="PASS": v.append("capguard_gate_not_pass")
  if not head or it.get("head")!=head: v.append("capguard_head_mismatch")
 verdict="PASS" if not v and not unknown else ("UNKNOWN" if unknown and not v else "FAIL")
 out={"verdict":verdict,"head":head,"violations":v,"unknown":unknown,"items_checked":3}
 print(json.dumps(out) if x.json else f"{verdict} violations={v} unknown={unknown}")
 return 1 if x.enforce and verdict!="PASS" else 0
if __name__=="__main__":sys.exit(main())
