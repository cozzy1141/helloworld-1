#!/usr/bin/env python3
"""workspace_sync 真行验收守卫：部署后 1h 窗口证据断言。缺证据 rc1，坏输入 rc2。"""
import json, sys
from datetime import datetime

def _ts(v):
    try: return datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except Exception: return None

def evaluate(ev):
    fails = []
    if not isinstance(ev, dict): return False, ["evidence not object"]
    dep, win = _ts(ev.get("deployed_at")), ev.get("window") or {}
    ws, we = _ts(win.get("start")), _ts(win.get("end"))
    if dep is None: fails.append("deployed_at missing/unparseable")
    if ws is None or we is None: fails.append("window start/end missing/unparseable")
    elif dep is not None:
        if ws < dep: fails.append("window starts before deploy")
        if (we - ws).total_seconds() < 3600: fails.append("window < 1h")
    n = ev.get("workspace_sync_failed_1h")
    if not isinstance(n, int) or isinstance(n, bool): fails.append("workspace_sync_failed_1h missing")
    elif n > 2: fails.append(f"workspace_sync_failed_1h={n} > 2")
    nd = ev.get("no_data") or {}
    if nd.get("observable") is not True: fails.append("no_data not observable")
    if not nd.get("repos"): fails.append("no_data repos empty")
    if nd.get("stale_error_cleared") is not True: fails.append("stale error not cleared")
    bo = ev.get("backoff") or {}
    if not isinstance(bo.get("next_check_s"), (int, float)) or bo["next_check_s"] < 1800:
        fails.append("backoff next_check_s < 1800 or missing")
    if not isinstance(bo.get("suppressed_logs"), int) or bo["suppressed_logs"] < 0:
        fails.append("suppressed_logs missing")
    if bo.get("repo_isolated") is not True: fails.append("backoff not repo-isolated")
    rc = ev.get("recovery") or {}
    if rc.get("recovered") is not True: fails.append("recovery not observed")
    if rc.get("error_cleared") is not True: fails.append("recovery error not cleared")
    if rc.get("backoff_reset") is not True: fails.append("recovery backoff not reset")
    if ev.get("other_repos_ok") is not True: fails.append("other repos affected/unproven")
    return (not fails), fails

def main(argv):
    if len(argv) != 2: print("usage: wsync_accept_guard.py evidence.json"); return 2
    try: ev = json.load(open(argv[1]))
    except Exception as e: print(f"bad input: {e}"); return 2
    ok, fails = evaluate(ev)
    if ok: print("PASS workspace_sync true-row acceptance"); return 0
    for f in fails: print(f"FAIL {f}")
    return 1

if __name__ == "__main__": sys.exit(main(sys.argv))
