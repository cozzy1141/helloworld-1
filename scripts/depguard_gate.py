#!/usr/bin/env python3
"""§4.1 批2 depguard 门: 分层依赖方向登记 vs 实际 import 上报 (shadow 默认).
registry rules[{from,allow[],deny[],owner,reason}] 前缀匹配(包路径边界),
exceptions[{from,to,owner,reason,expires}] 临时豁免须未过期且真命中.
违规 denied_dep/unallowed_dep(allow 非空且不在内)/unknown_from(无规则覆盖,
UNKNOWN 不算 PASS)/expired_exception/ghost_exception/duplicate_rule/
missing_fields; shadow rc0, --enforce 违规 rc1, 输入坏 rc2 UNKNOWN 禁假绿.
与 u4g importcycle(环检测) 不重叠: 本门管方向/分层, 不管环. 本体接线后
observed 由 go list/import 扫描真行喂."""
import argparse, datetime, json, sys
def match(prefix,path):
    return path==prefix or path.startswith(prefix.rstrip("/")+"/")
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
    rules=reg.get("rules") if isinstance(reg,dict) else None
    excs=reg.get("exceptions",[]) if isinstance(reg,dict) else None
    imports=obs.get("imports") if isinstance(obs,dict) else None
    if not isinstance(rules,list) or not isinstance(excs,list) or not isinstance(imports,list):
        return emit(2,{"verdict":"UNKNOWN","reason":"rules/exceptions/imports not list","violations":[]})
    v=[]; seen={}
    for r in rules:
        if not isinstance(r,dict) or not r.get("from") or not isinstance(r.get("allow"),list) \
           or not isinstance(r.get("deny"),list) or not r.get("owner") or not r.get("reason"):
            v.append({"kind":"missing_fields","rule":r}); continue
        if r["from"] in seen: v.append({"kind":"duplicate_rule","from":r["from"]})
        seen[r["from"]]=r
    valid_exc=[]
    for e in excs:
        if not isinstance(e,dict) or not e.get("from") or not e.get("to") \
           or not e.get("owner") or not e.get("reason") or not e.get("expires"):
            v.append({"kind":"missing_fields","exception":e}); continue
        try: exp=datetime.date.fromisoformat(e["expires"])
        except Exception: v.append({"kind":"missing_fields","exception":e}); continue
        if exp<today:
            v.append({"kind":"expired_exception","from":e["from"],"to":e["to"],"expires":e["expires"]}); continue
        valid_exc.append(e)
    def excepted(f,t):
        return any(e["from"]==f and e["to"]==t for e in valid_exc)
    hit_exc=set()
    for i in imports:
        if not isinstance(i,dict) or not i.get("from") or not i.get("to"):
            v.append({"kind":"missing_fields","import":i}); continue
        f,t=i["from"],i["to"]
        for idx,e in enumerate(valid_exc):
            if e["from"]==f and e["to"]==t: hit_exc.add(idx)
        # longest-prefix rule wins
        cand=[r for r in seen.values() if match(r["from"],f)]
        if not cand:
            v.append({"kind":"unknown_from","from":f,"to":t}); continue
        rule=max(cand,key=lambda r:len(r["from"]))
        if excepted(f,t): continue
        if any(match(d,t) for d in rule["deny"]):
            v.append({"kind":"denied_dep","from":f,"to":t,"rule":rule["from"]})
        elif rule["allow"] and not any(match(al,t) for al in rule["allow"]) and not match(rule["from"],t):
            v.append({"kind":"unallowed_dep","from":f,"to":t,"rule":rule["from"]})
    for idx,e in enumerate(valid_exc):
        if idx not in hit_exc:
            v.append({"kind":"ghost_exception","from":e["from"],"to":e["to"]})
    verdict="PASS" if not v else "FAIL"
    return emit(1 if (v and a.enforce) else 0,{"verdict":verdict,"mode":"enforce" if a.enforce else "shadow",
        "rules":len(seen),"imports":len(imports),"violations":v})
if __name__=="__main__": sys.exit(main())
