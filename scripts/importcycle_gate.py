#!/usr/bin/env python3
"""§4.1 架构边界门: Go module 内 import 环 + 禁止边 (layering) 检测.
shadow 默认只报 rc0; --enforce 有环/禁止边 rc1; root 缺失/无包 rc2 UNKNOWN 禁假绿.
排除隐藏目录/vendor/node_modules 与 _test.go (测试 import 不算生产边)."""
import argparse, json, os, re, sys
IMP = re.compile(r'^\s*(?:[\w.]+\s+)?"([^"]+)"', re.M)
def scan(root, module):
    pkgs = {}
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if not d.startswith(".") and d not in ("vendor", "node_modules")]
        rel = os.path.relpath(dp, root).replace(os.sep, "/")
        for fn in fns:
            if fn.endswith(".go") and not fn.endswith("_test.go"):
                pkgs.setdefault(rel, set())
                try: src = open(os.path.join(dp, fn), encoding="utf-8", errors="ignore").read()
                except OSError: continue
                for imp in IMP.findall(src):
                    if imp == module: tgt = "."
                    elif imp.startswith(module + "/"): tgt = imp[len(module)+1:]
                    else: continue
                    if tgt != rel: pkgs[rel].add(tgt)
    return pkgs
def cycles(pkgs):
    out, state, stack = [], {}, []
    def dfs(u):
        state[u] = 1; stack.append(u)
        for v in sorted(pkgs.get(u, ())):
            if v not in pkgs: continue
            if state.get(v) == 1:
                c = stack[stack.index(v):] + [v]
                if c not in out: out.append(c)
            elif state.get(v, 0) == 0: dfs(v)
        stack.pop(); state[u] = 2
    for u in sorted(pkgs):
        if state.get(u, 0) == 0: dfs(u)
    return out
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True); ap.add_argument("--module", required=True)
    ap.add_argument("--enforce", action="store_true"); ap.add_argument("--json", action="store_true")
    ap.add_argument("--forbid", action="append", default=[], help="src_prefix>dst_prefix 可重复")
    a = ap.parse_args()
    if not os.path.isdir(a.root):
        print(json.dumps({"status": "UNKNOWN", "reason": "root_missing"}) if a.json else "UNKNOWN root_missing"); return 2
    pkgs = scan(a.root, a.module)
    if not pkgs:
        print(json.dumps({"status": "UNKNOWN", "reason": "no_packages"}) if a.json else "UNKNOWN no_packages"); return 2
    cyc = cycles(pkgs); forb = []
    for rule in a.forbid:
        if ">" not in rule: continue
        s, d = rule.split(">", 1)
        for src, tgts in pkgs.items():
            if src == s or src.startswith(s + "/"):
                for t in tgts:
                    if t == d or t.startswith(d + "/"): forb.append([src, t, rule])
    res = {"status": "RED" if (cyc or forb) else "GREEN", "packages": len(pkgs),
           "edges": sum(len(v) for v in pkgs.values()), "cycles": cyc, "forbidden": sorted(forb),
           "mode": "enforce" if a.enforce else "shadow"}
    print(json.dumps(res, ensure_ascii=False) if a.json else
          f"{res['status']} packages={res['packages']} edges={res['edges']} cycles={len(cyc)} forbidden={len(forb)} mode={res['mode']}")
    return 1 if (a.enforce and (cyc or forb)) else 0
if __name__ == "__main__": sys.exit(main())
