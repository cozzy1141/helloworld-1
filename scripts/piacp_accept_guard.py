#!/usr/bin/env python3
"""pi-acp publish 后真行验收守卫: 缺证据红 rc1, 坏输入 rc2, 全绿 rc0.
与 piacp-guard(发布前三门)/piacp-ensure(失败分类) 不重复: 本守卫只判
publish+删override+部署后 >=1h 窗口的真行证据。"""
import json, re, sys
from datetime import datetime

REQUIRED_FEATURES = {"turnLength", "BRIDGE_LANE"}
HEX64 = re.compile(r"^[0-9a-f]{64}$")

def _ts(v):
    try: return datetime.fromisoformat(v)
    except Exception: return None

def evaluate(e):
    if not isinstance(e, dict): return ["evidence not an object"]
    f = []
    dep, ws, we = _ts(e.get("deployed_at")), _ts(e.get("window_start")), _ts(e.get("window_end"))
    if not (dep and ws and we): f.append("timestamps missing/unparseable")
    else:
        if ws < dep: f.append("window starts before deploy")
        if (we - ws).total_seconds() < 3600: f.append("window < 1h")
    b, m = e.get("bundle_sha256"), e.get("manifest_sha256")
    if not (isinstance(b, str) and HEX64.match(b)): f.append("bundle_sha256 not full 64hex")
    if not (isinstance(m, str) and HEX64.match(m)): f.append("manifest_sha256 not full 64hex")
    elif b != m: f.append("bundle sha != manifest sha")
    if e.get("override_present") is not False: f.append("override not removed")
    if e.get("ensure_rc") != 0 or isinstance(e.get("ensure_rc"), bool): f.append("ensure_rc != 0")
    if not isinstance(e.get("ensure_attempts"), int) or e["ensure_attempts"] < 1: f.append("no ensure attempts")
    if e.get("spawn_ensure_failures") != 0: f.append("spawn ensure failures not zero")
    if not isinstance(e.get("spawn_attempts"), int) or e["spawn_attempts"] < 1: f.append("no spawn attempts in window")
    feats = e.get("features")
    if not isinstance(feats, list) or not REQUIRED_FEATURES.issubset(set(feats)):
        f.append("features missing: " + ",".join(sorted(REQUIRED_FEATURES - set(feats or []))))
    return f

def main():
    try: e = json.load(sys.stdin)
    except Exception as ex:
        print(f"BAD_INPUT {ex}"); return 2
    fails = evaluate(e)
    for x in fails: print("FAIL", x)
    print("PASS" if not fails else f"FAIL {len(fails)} item(s)")
    return 0 if not fails else 1

if __name__ == "__main__": sys.exit(main())
