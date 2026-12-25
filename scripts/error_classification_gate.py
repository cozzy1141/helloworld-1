#!/usr/bin/env python3
"""Error classification single-point gate (PLAN 4.1 batch2: error classification + correlation id).
Ad-hoc strings.Contains/HasPrefix(err.Error(), "lit") outside allowed_files must be
registered {pattern,code,class,retryable,owner}; shadow rc0, --enforce violations rc1,
missing root/registry/bad json rc2 UNKNOWN (never fake green). Zero deps."""
import argparse, json, os, re, sys
CLASSES={"transient","permanent","auth","rate_limit","quota","unknown","config"}
PAT=re.compile(r'strings\.(?:Contains|HasPrefix|HasSuffix)\s*\([^)]*\.Error\(\)\s*,\s*"([^"]+)"')
def scan(root, allowed):
    found={}
    for dp, dns, fns in os.walk(root):
        dns[:]=[d for d in dns if not d.startswith(".") and d!="vendor"]
        for fn in fns:
            if not fn.endswith(".go") or fn.endswith("_test.go"): continue
            rel=os.path.relpath(os.path.join(dp,fn),root)
            if rel in allowed: continue
            try: txt=open(os.path.join(dp,fn),errors="ignore").read()
            except OSError: continue
            for m in PAT.finditer(txt):
                found.setdefault(m.group(1),[]).append(rel)
    return found
def main():
    ap=argparse.ArgumentParser(); ap.add_argument("--root",required=True)
    ap.add_argument("--registry",required=True); ap.add_argument("--enforce",action="store_true")
    ap.add_argument("--json",action="store_true"); a=ap.parse_args()
    if not os.path.isdir(a.root) or not os.path.isfile(a.registry):
        print("UNKNOWN missing root or registry"); return 2
    try: reg=json.load(open(a.registry))
    except Exception as e:
        print(f"UNKNOWN bad registry {e}"); return 2
    entries=reg.get("entries"); allowed=set(reg.get("allowed_files") or [])
    if not isinstance(entries,list):
        print("UNKNOWN registry entries not list"); return 2
    found=scan(a.root,allowed); violations=[]; seen=set()
    for e in entries:
        if not isinstance(e,dict): violations.append({"kind":"missing_fields","entry":str(e)}); continue
        pat=e.get("pattern")
        if pat in seen: violations.append({"kind":"duplicate_pattern","pattern":pat})
        seen.add(pat)
        missing=[k for k in ("pattern","code","class","retryable","owner") if k not in e or e[k] in (None,"")]
        if missing: violations.append({"kind":"missing_fields","pattern":pat,"missing":missing})
        if e.get("class") and e["class"] not in CLASSES:
            violations.append({"kind":"invalid_class","pattern":pat,"class":e["class"]})
        if "retryable" in e and not isinstance(e["retryable"],bool):
            violations.append({"kind":"missing_fields","pattern":pat,"missing":["retryable:bool"]})
        if pat and pat not in found:
            violations.append({"kind":"ghost_entry","pattern":pat})
    for pat,files in sorted(found.items()):
        if pat not in seen:
            violations.append({"kind":"unregistered_pattern","pattern":pat,"files":sorted(set(files))})
    result={"patterns":len(found),"registered":len(seen),"violations":violations,
            "status":"GREEN" if not violations else "RED"}
    if a.json: print(json.dumps(result,ensure_ascii=False))
    else:
        print(f"{result['status']} patterns={len(found)} registered={len(seen)} violations={len(violations)}")
        for v in violations: print(json.dumps(v,ensure_ascii=False))
    return 1 if (violations and a.enforce) else 0
if __name__=="__main__": sys.exit(main())
