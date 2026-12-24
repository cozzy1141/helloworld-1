#!/usr/bin/env python3
"""U2 §0 shadow退出六项机器门 (PLAN §0 shadow退出日定版).
PASS须二值verdict+真行句柄; FAIL须句柄+owner+next_deadline(successor);
过截止仍UNKNOWN/无句柄 -> FAIL(升P0); 未到期无证据 -> UNKNOWN(禁填0/禁报PASS).
overall: 全PASS=PASS rc0; 任一FAIL=FAIL rc1; 否则UNKNOWN rc2.
用法: shadow_exit_gate.py evidence.json   # {"now":iso,"items":{id:{verdict,handle,owner,next_deadline}}}
"""
import json, sys
from datetime import datetime

REGISTRY=[
 {"id":"trunk","deadline":"2026-12-24T18:00:00+08:00","criteria":"admin land真接线+一班走trunk合入实证"},
 {"id":"branch-delete","deadline":"2026-12-24T18:00:00+08:00","criteria":"merged-only真删开+ls-remote复核删支数>0(常驻enforce另判)"},
 {"id":"channel-health","deadline":"2026-12-24T18:00:00+08:00","criteria":"router真消费+decision log真行"},
 {"id":"instabox","deadline":"2026-12-25T18:00:00+08:00","criteria":"1路真session二值:PASS切流/FAIL关闭"},
 {"id":"routing","deadline":"2026-12-25T18:00:00+08:00","criteria":"单池applied+decision log真行,固定序停用"},
 {"id":"dash-db","deadline":"2026-12-25T18:00:00+08:00","criteria":"分池applied,逐池diff=0或点名残差"},
]

def evaluate(ev):
    now=datetime.fromisoformat(ev["now"]); items_in=ev.get("items") or {}
    out=[]
    for reg in REGISTRY:
        e=items_in.get(reg["id"]) or {}
        verdict=(e.get("verdict") or "UNKNOWN").upper()
        handle=(e.get("handle") or "").strip()
        overdue=now>datetime.fromisoformat(reg["deadline"])
        if verdict=="PASS" and handle:
            state,reason="PASS","binary PASS + handle"
        elif verdict=="FAIL" and handle and e.get("owner") and e.get("next_deadline"):
            state,reason="FAIL","binary FAIL + successor owner/deadline"
        elif overdue:
            state,reason="FAIL",f"overdue_no_binary_verdict deadline={reg['deadline']} verdict={verdict} handle={'y' if handle else 'n'} ->升P0"
        elif verdict=="FAIL":
            state,reason="UNKNOWN","FAIL缺handle/owner/next_deadline,未闭环"
        else:
            state,reason="UNKNOWN",f"未到期无二值证据 verdict={verdict}"
        out.append({**reg,"state":state,"reason":reason,"handle":handle or None,
                    "owner":e.get("owner"),"next_deadline":e.get("next_deadline")})
    states=[i["state"] for i in out]
    overall="PASS" if all(s=="PASS" for s in states) else "FAIL" if "FAIL" in states else "UNKNOWN"
    return {"overall":overall,"rc":{"PASS":0,"FAIL":1,"UNKNOWN":2}[overall],"now":ev["now"],"items":out}

if __name__=="__main__":
    with open(sys.argv[1],encoding="utf-8") as f: ev=json.load(f)
    r=evaluate(ev)
    for i in r["items"]: print(f"{i['state']:7} {i['id']:15} deadline={i['deadline']} {i['reason']}")
    print(f"OVERALL {r['overall']}")
    sys.exit(r["rc"])
