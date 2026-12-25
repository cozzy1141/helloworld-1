#!/usr/bin/env python3
"""Windows exe 自卸载真机验收守卫：缺证据一律红。unicom 停用只点名。"""
import json, sys
ORDER=["stop_reconnect","remove_autostart","remove_credentials","purge_optin","delayed_self_delete","completion_marker"]
def evaluate(ev):
    errs=[]
    if not isinstance(ev,dict): return ["evidence not object"]
    d=ev.get("deregistered") or {}
    if d.get("trigger")!="deregistered": errs.append("trigger!=deregistered")
    if (d.get("count") or 0)<3: errs.append("deregistered count<3")
    if (d.get("span_minutes") or 0)<10: errs.append("deregistered span<10min")
    if d.get("reset_by_ok"): errs.append("reset_by_ok")
    log=ev.get("cleanup_log") or []
    if log!=ORDER: errs.append(f"cleanup order mismatch: {log}")
    m=ev.get("completion_marker") or {}
    if not m.get("present") or not m.get("ts"): errs.append("completion marker missing")
    r=ev.get("residual_scan") or {}
    for k in ("files","autostart","credentials","processes"):
        if r.get(k)!=0: errs.append(f"residual {k}={r.get(k)}")
    ri=ev.get("reinstall") or {}
    if not ri.get("recovered") or not ri.get("registered"): errs.append("reinstall not recovered/registered")
    return errs
def main():
    try: ev=json.load(open(sys.argv[1]))
    except Exception as e: print(f"RED bad input: {e}"); return 2
    errs=evaluate(ev)
    if errs:
        print("RED winexe accept:"); [print(" -",e) for e in errs]; return 1
    print("GREEN winexe accept"); return 0
if __name__=="__main__": sys.exit(main())
