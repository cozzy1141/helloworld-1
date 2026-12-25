#!/usr/bin/env python3
"""no-caps 真行验收守卫：部署后证据 JSON 断言，缺证据 rc1、坏输入 rc2。

判据（u3-no-caps-20261225 实现包的部署后真行面）：
- 三段 max_load_per_cpu（local/remote/leased）=0 可保存且回读 0（回填 ||1 复活即红）
- 有限值仍可保存回读（防假绿：全强制 0 不算去设限）
- 0=不限真生效：超旧帽负载探针被准入且 gate_block_events=0
- 负值全拒且回读不变
- dash 33 input 清单：9 cap/24 noncap/未分类 0，cap 默认 0/min<=0/无 max/JS 兜底 0
"""
import json, sys
from datetime import datetime

def _ts(s):
    try: return datetime.fromisoformat(s)
    except Exception: return None

def evaluate(ev):
    if not isinstance(ev, dict): return ["evidence not object"]
    f = []
    dep, win = _ts(ev.get("deployed_at", "")), ev.get("window") or {}
    start, end = _ts(win.get("start", "")), _ts(win.get("end", ""))
    if not dep or not start or not end: f.append("missing deployed_at/window")
    elif start < dep or end <= start: f.append("window before deploy or empty")
    m = ev.get("max_load_per_cpu") or {}
    for seg in ("local", "remote", "leased"):
        s = m.get(seg) or {}
        if s.get("save_value") != 0 or s.get("save_ok") is not True:
            f.append(f"{seg} max_load_per_cpu=0 not saved")
        if s.get("readback") != 0:
            f.append(f"{seg} readback != 0 (fallback refill?)")
    fin = ev.get("finite_still_works") or {}
    if not (isinstance(fin.get("save_value"), (int, float)) and fin["save_value"] > 0
            and fin.get("save_ok") is True and fin.get("readback") == fin.get("save_value")):
        f.append("finite value save/readback not proven")
    u = ev.get("unlimited_effective") or {}
    if not (isinstance(u.get("probe_load_per_cpu"), (int, float)) and u["probe_load_per_cpu"] > 1):
        f.append("unlimited probe load not above old cap")
    if u.get("admitted") is not True: f.append("probe not admitted at 0=unlimited")
    if u.get("gate_block_events") != 0: f.append("load gate still blocks at 0")
    n = ev.get("negative_rejected") or {}
    if n.get("attempts", 0) < 1 or n.get("rejected") != n.get("attempts"):
        f.append("negative values not all rejected")
    if n.get("readback_unchanged") is not True: f.append("negative save mutated readback")
    d = ev.get("dash_inputs") or {}
    if d.get("total") != 33 or d.get("cap") != 9 or d.get("noncap") != 24:
        f.append("dash input census drift (want 33=9cap+24noncap)")
    if d.get("unclassified") != 0: f.append("unclassified dash inputs present")
    for k in ("cap_value_nonzero", "cap_min_positive", "cap_has_max", "js_fallback_nonzero"):
        if d.get(k) != 0: f.append(f"dash {k} != 0")
    return f

def main(argv):
    if len(argv) != 2: print("usage: nocaps_accept_guard.py evidence.json"); return 2
    try:
        with open(argv[1]) as fh: ev = json.load(fh)
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    fails = evaluate(ev)
    if fails:
        print("FAIL"); [print(" -", x) for x in fails]; return 1
    print("PASS"); return 0

if __name__ == "__main__": sys.exit(main(sys.argv))
