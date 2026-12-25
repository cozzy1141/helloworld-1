#!/usr/bin/env python3
"""U3 mount真行验收守卫: 真机挂载证据JSON -> 缺项清单(空=绿). 缺证据红rc1, 坏输入rc2.
不重复 u3-mount-guard(Validate/Decide实现守卫); 本包验部署后真机演练证据."""
import json, sys

def evaluate(ev):
    miss = []
    if not isinstance(ev, dict) or not ev:
        return ["evidence_empty"]
    dep, win = ev.get("deployed_at"), ev.get("window_start")
    if not isinstance(dep,(int,float)) or not isinstance(win,(int,float)) or win < dep:
        miss.append("window_before_deploy")
    vr = ev.get("validate_rejects") or {}
    for k in ("dotdot","symlink_escape","relative","system_target","recursive"):
        if vr.get(k) is not True: miss.append(f"validate_reject:{k}")
    no = ev.get("idempotent_noop") or {}
    if no.get("second_decide") != "Noop" or no.get("mount_syscalls") != 1:
        miss.append("idempotent_noop")
    cf = ev.get("conflict") or {}
    if cf.get("decide") != "Conflict" or cf.get("raised") is not True or cf.get("stacked_mounts") != 0:
        miss.append("conflict_raise_no_stack")
    rw = ev.get("rw") or {}
    if rw.get("write_ok") is not True or rw.get("readback_match") is not True:
        miss.append("rw_readback")
    if rw.get("ro_write_blocked") is not True:
        miss.append("ro_write_blocked")
    um = ev.get("unmount") or {}
    if um.get("residual_mounts") != 0 or um.get("residual_files") != 0:
        miss.append("unmount_residual")
    return miss

def main(argv):
    if len(argv) != 2:
        print("usage: mount_accept_guard.py evidence.json", file=sys.stderr); return 2
    try:
        with open(argv[1]) as f: ev = json.load(f)
    except Exception as e:
        print(f"bad_input: {e}", file=sys.stderr); return 2
    miss = evaluate(ev)
    if miss:
        print("FAIL missing: " + ",".join(miss)); return 1
    print("PASS mount accept"); return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv))
