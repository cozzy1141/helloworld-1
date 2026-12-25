#!/usr/bin/env python3
"""§4.1 批2 版本握手门: 登记表协议版本 vs 握手上报 (shadow 默认).
executor-executor.md L70 批2「版本握手」纯py前置门; 本体接线后 observed 由探活/握手真行喂.
UNKNOWN 上报不算 PASS (unknown_version), 输入坏 rc2 禁假绿."""
import argparse, json, sys
def main():
    ap=argparse.ArgumentParser(); ap.add_argument("--registry",required=True); ap.add_argument("--observed",required=True)
    ap.add_argument("--enforce",action="store_true"); ap.add_argument("--json",action="store_true"); a=ap.parse_args()
    def emit(rc,obj):
        print(json.dumps(obj,ensure_ascii=False) if a.json else obj); return rc
    try:
        reg=json.load(open(a.registry)); obs=json.load(open(a.observed))
    except Exception as e:
        return emit(2,{"verdict":"UNKNOWN","reason":f"input unreadable: {e}","violations":[]})
    entries=reg.get("entries") if isinstance(reg,dict) else None
    reports=obs.get("reports") if isinstance(obs,dict) else None
    if not isinstance(entries,list) or not isinstance(reports,list):
        return emit(2,{"verdict":"UNKNOWN","reason":"entries/reports not list","violations":[]})
    v=[]; seen={}
    for e in entries:
        if not isinstance(e,dict) or not e.get("component") or not e.get("owner") \
           or not isinstance(e.get("protocol_version"),int) or not isinstance(e.get("min_peer_version"),int):
            v.append({"kind":"missing_fields","entry":e}); continue
        c=e["component"]
        if c in seen: v.append({"kind":"duplicate","component":c})
        seen[c]=e
        if e["min_peer_version"]>e["protocol_version"]:
            v.append({"kind":"invalid_window","component":c})
    reported=set()
    for r in reports:
        if not isinstance(r,dict) or not r.get("component"):
            v.append({"kind":"missing_fields","report":r}); continue
        c=r["component"]; reported.add(c)
        if c not in seen:
            v.append({"kind":"unregistered_component","component":c}); continue
        rv,pv=r.get("reported_version"),r.get("peer_version")
        if not isinstance(rv,int) or not isinstance(pv,int):
            v.append({"kind":"unknown_version","component":c,"reported_version":rv,"peer_version":pv}); continue
        if rv!=seen[c]["protocol_version"]:
            v.append({"kind":"version_mismatch","component":c,"reported":rv,"registered":seen[c]["protocol_version"]})
        if pv<seen[c]["min_peer_version"]:
            v.append({"kind":"peer_too_old","component":c,"peer":pv,"min_peer":seen[c]["min_peer_version"]})
    for c in sorted(seen):
        if c not in reported: v.append({"kind":"ghost_entry","component":c})
    verdict="PASS" if not v else "FAIL"
    return emit(1 if (v and a.enforce) else 0,{"verdict":verdict,"mode":"enforce" if a.enforce else "shadow",
        "registered":len(seen),"reports":len(reports),"violations":v})
if __name__=="__main__": sys.exit(main())
