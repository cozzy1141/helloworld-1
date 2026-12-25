#!/usr/bin/env python3
"""evidence.line 真行验收守卫：部署后证据断言。缺证据 rc1，坏输入 rc2。

不重复 u3-evidence-line（实现/回归守卫 54f4e3c8）；本包守部署后真行：
正常写无误报、写失败告警行可观测+state=False 不抛、告警通道故障不传播。
"""
import json, sys
from datetime import datetime

MARKER = "__EVIDENCE_LINE_WRITE_FAILED__"

def _ts(v):
    try: return datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except Exception: return None

def _int(d, k):
    v = (d or {}).get(k)
    return v if isinstance(v, int) and not isinstance(v, bool) else None

def evaluate(ev):
    fails = []
    if not isinstance(ev, dict): return False, ["evidence not object"]
    dep, win = _ts(ev.get("deployed_at")), ev.get("window") or {}
    ws, we = _ts(win.get("start")), _ts(win.get("end"))
    if dep is None: fails.append("deployed_at missing/unparseable")
    if ws is None or we is None: fails.append("window start/end missing/unparseable")
    elif dep is not None:
        if ws < dep: fails.append("window starts before deploy")
        if we <= ws: fails.append("window end <= start")
    nw = ev.get("normal_write") or {}
    att, ok_n = _int(nw, "attempts"), _int(nw, "ok")
    if not att or att < 1: fails.append("normal_write attempts missing/<1")
    elif ok_n != att: fails.append(f"normal_write ok={ok_n} != attempts={att}")
    if _int(nw, "alert_lines") != 0: fails.append("normal_write false alarm (alert_lines != 0)")
    if att and _int(nw, "state_ok_true") != att: fails.append("normal_write state_ok_true != attempts")
    for name in ("write_failure_drill", "alert_channel_failure_drill"):
        d = ev.get(name) or {}
        a = _int(d, "attempts")
        if not a or a < 1: fails.append(f"{name} attempts missing/<1 (no drill evidence)"); continue
        if _int(d, "state_ok_false") != a: fails.append(f"{name} state_ok_false != attempts")
        if _int(d, "exceptions_propagated") != 0: fails.append(f"{name} exception propagated")
        if d.get("bootstrap_continued") is not True: fails.append(f"{name} bootstrap did not continue")
        if name == "write_failure_drill" and _int(d, "alert_lines") != a:
            fails.append("write_failure_drill alert_lines != attempts (alert not observable per failure)")
    sample = ev.get("alert_lines_sample")
    if not isinstance(sample, list) or not sample:
        fails.append("alert_lines_sample missing/empty")
    else:
        for line in sample:
            if not (isinstance(line, str) and line.startswith(MARKER)
                    and " path=" in line and " error=" in line):
                fails.append(f"alert line not machine-parseable: {line!r}"); break
    return (not fails), fails

def main(argv):
    if len(argv) != 2: print("usage: evidence_accept_guard.py evidence.json"); return 2
    try: ev = json.load(open(argv[1]))
    except Exception as e: print(f"bad input: {e}"); return 2
    ok, fails = evaluate(ev)
    if ok: print("PASS evidence-line true-row acceptance"); return 0
    for f in fails: print(f"FAIL {f}")
    return 1

if __name__ == "__main__": sys.exit(main(sys.argv))
