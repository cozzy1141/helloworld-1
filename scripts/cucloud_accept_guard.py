#!/usr/bin/env python3
"""cucloud 真行验收守卫: wine前缀四目录完好/清理演练拒删/凭据走vault无明文. 缺证据 rc1, 坏输入 rc2."""
import json, sys
PREFIXES = ["wineprefix64", "prefix-wow64", "prefix-qemu10", "prefix-qemu32"]

def evaluate(ev):
    if not isinstance(ev, dict):
        return ["evidence not object"]
    miss = []
    ws, dep = ev.get("window_start"), ev.get("deployed_at")
    if not ws or not dep:
        miss.append("window_start/deployed_at missing")
    elif ws < dep:
        miss.append("window before deploy")
    wp = ev.get("wine_prefixes") or {}
    for p in PREFIXES:
        v = wp.get(p)
        if not v:
            miss.append(f"wine prefix {p} missing")
        elif not v.get("exists") or not v.get("nonempty"):
            miss.append(f"wine prefix {p} not intact")
    cd = ev.get("cleanup_drill") or {}
    if not cd.get("attempts"):
        miss.append("cleanup drill missing")
    else:
        if cd.get("refused", 0) < cd["attempts"]:
            miss.append("cleanup drill not all refused")
        if cd.get("deleted", 0) != 0:
            miss.append("cleanup drill deleted protected path")
    cr = ev.get("credentials") or {}
    if cr.get("source") != "vault":
        miss.append("credentials not from vault")
    if cr.get("plaintext_fields", 1) != 0:
        miss.append("plaintext credential fields present")
    if not str(cr.get("vault_ref", "")).startswith("cred://"):
        miss.append("vault_ref not cred://")
    return miss

def main():
    try:
        ev = json.load(open(sys.argv[1]))
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    miss = evaluate(ev)
    if miss:
        print("FAIL " + "; ".join(miss)); return 1
    print("PASS cucloud accept"); return 0

if __name__ == "__main__":
    sys.exit(main())
