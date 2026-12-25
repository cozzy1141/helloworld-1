#!/usr/bin/env python3
"""§4.1 批3 deadcode 门: 已知死代码基线/allowlist vs 扫描上报 (shadow 默认).
基线 entries{symbol,file,owner,reason,expires} 为已登记存量, 只许减不许增:
新死代码 new_deadcode / 已删未清基线 ghost_baseline / 复活 revived /
allowlist 过期 expired_allowlist 均违规. refs 非 int = UNKNOWN 不算 PASS,
输入坏 rc2 禁假绿. 本体接线后 observed 由 deadcode 扫描真行喂."""
import argparse, datetime, json, sys
def main():
    ap=argparse.ArgumentParser(); ap.add_argument("--registry",required=True); ap.add_argument("--observed",required=True)
    ap.add_argument("--enforce",action="store_true"); ap.add_argument("--json",action="store_true")
    ap.add_argument("--today",default=datetime.date.today().isoformat()); a=ap.parse_args()
    def emit(rc,obj):
        print(json.dumps(obj,ensure_ascii=False) if a.json else obj); return rc
    try:
        reg=json.load(open(a.registry)); obs=json.load(open(a.observed))
        today=datetime.date.fromisoformat(a.today)
    except Exception as e:
        return emit(2,{"verdict":"UNKNOWN","reason":f"input unreadable: {e}","violations":[]})
    entries=reg.get("entries") if isinstance(reg,dict) else None
    reports=obs.get("reports") if isinstance(obs,dict) else None
    if not isinstance(entries,list) or not isinstance(reports,list):
        return emit(2,{"verdict":"UNKNOWN","reason":"entries/reports not list","violations":[]})
    v=[]; seen={}
    for e in entries:
        if not isinstance(e,dict) or not e.get("symbol") or not e.get("file") \
           or not e.get("owner") or not e.get("reason") or not e.get("expires"):
            v.append({"kind":"missing_fields","entry":e}); continue
        k=(e["symbol"],e["file"])
        if k in seen: v.append({"kind":"duplicate","symbol":k[0],"file":k[1]})
        seen[k]=e
        try: exp=datetime.date.fromisoformat(e["expires"])
        except Exception: v.append({"kind":"missing_fields","entry":e}); continue
        if exp<today: v.append({"kind":"expired_allowlist","symbol":k[0],"file":k[1],"expires":e["expires"]})
    reported={}
    for r in reports:
        if not isinstance(r,dict) or not r.get("symbol") or not r.get("file"):
            v.append({"kind":"missing_fields","report":r}); continue
        k=(r["symbol"],r["file"]); reported[k]=r
        if not isinstance(r.get("refs"),int) or isinstance(r.get("refs"),bool):
            v.append({"kind":"unknown_refs","symbol":k[0],"file":k[1],"refs":r.get("refs")}); continue
        if r["refs"]==0 and k not in seen:
            v.append({"kind":"new_deadcode","symbol":k[0],"file":k[1]})
        if r["refs"]>0 and k in seen:
            v.append({"kind":"revived","symbol":k[0],"file":k[1],"refs":r["refs"]})
    for k in sorted(seen):
        if k not in reported: v.append({"kind":"ghost_baseline","symbol":k[0],"file":k[1]})
    verdict="PASS" if not v else "FAIL"
    return emit(1 if (v and a.enforce) else 0,{"verdict":verdict,"mode":"enforce" if a.enforce else "shadow",
        "baseline":len(seen),"reports":len(reports),"violations":v})
if __name__=="__main__": sys.exit(main())
