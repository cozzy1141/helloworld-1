#!/usr/bin/env python3
"""sockpath 真行验收守卫：部署后证据 JSON 断言，缺证据 rc1、坏输入 rc2。
验长 TMPDIR bind 成功/映射 log 一次/stale unlink/短路径不变，不重复 sockpath-go 实现守卫。"""
import json, sys
from datetime import datetime

def _ts(s):
    try: return datetime.fromisoformat(s)
    except Exception: return None

def evaluate(e):
    bad = []
    if not isinstance(e, dict) or not e:
        return ["evidence empty"]
    dep, win = _ts(e.get("deployed_at", "")), _ts(e.get("window_start", ""))
    if not dep or not win: bad.append("window/deployed_at missing")
    elif win < dep: bad.append("window starts before deploy")
    lt = e.get("long_tmpdir") or {}
    if not (isinstance(lt.get("desired_len"), int) and lt["desired_len"] > 107):
        bad.append("long_tmpdir.desired_len must be >107 (sample not long)")
    if not (isinstance(lt.get("guarded_len"), int) and lt["guarded_len"] <= 107):
        bad.append("long_tmpdir.guarded_len must be <=107")
    if lt.get("bind_ok") is not True: bad.append("long_tmpdir.bind_ok")
    if lt.get("connect_ok") is not True: bad.append("long_tmpdir.connect_ok")
    if lt.get("mapping_log_count") != 1: bad.append("long_tmpdir.mapping_log_count must be 1")
    if lt.get("repeat_mapping_log_count") != 1:
        bad.append("long_tmpdir.repeat_mapping_log_count must stay 1 (log once)")
    su = e.get("stale_unlink") or {}
    if su.get("stale_existed") is not True: bad.append("stale_unlink.stale_existed (drill not run)")
    if su.get("unlinked_before_bind") is not True: bad.append("stale_unlink.unlinked_before_bind")
    if su.get("bind_ok") is not True: bad.append("stale_unlink.bind_ok")
    if su.get("live_socket_preserved") is not True: bad.append("stale_unlink.live_socket_preserved")
    sp = e.get("short_path") or {}
    if not sp.get("desired") or sp.get("guarded") != sp.get("desired"):
        bad.append("short_path must be unchanged")
    if sp.get("bind_ok") is not True: bad.append("short_path.bind_ok")
    if sp.get("mapping_log_count") != 0: bad.append("short_path.mapping_log_count must be 0")
    bd = e.get("boundary") or {}
    if bd.get("len_107_unchanged") is not True: bad.append("boundary.len_107_unchanged")
    if bd.get("len_108_mapped") is not True: bad.append("boundary.len_108_mapped")
    return bad

def main(argv):
    if len(argv) != 2:
        print("usage: sockpath_accept_guard.py <evidence.json>"); return 2
    try:
        with open(argv[1]) as f: e = json.load(f)
    except Exception as ex:
        print(f"bad input: {ex}"); return 2
    bad = evaluate(e)
    if bad:
        print("FAIL sockpath accept:"); [print(" -", b) for b in bad]; return 1
    print("PASS sockpath accept"); return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv))
