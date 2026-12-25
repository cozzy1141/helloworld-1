#!/usr/bin/env python3
"""executor-image 真行验收守卫: CNB构建后 go/chromium 版本回读/体积delta/真session冒烟.
不重复 u3-executor-image 静态预算与 u3-executor-volume delta 守卫; 本守卫只判构建后真行证据 JSON.
缺证据 rc1, 坏输入 rc2. unicom 只点名不启用."""
import json, re, sys

def _go_ver(s):
    m = re.fullmatch(r"go(\d+)\.(\d+)(?:\.(\d+))?", str(s or ""))
    return tuple(int(x or 0) for x in m.groups()) if m else None

def evaluate(ev):
    if not isinstance(ev, dict):
        return ["evidence not object"]
    miss = []
    ws, dep = ev.get("window_start"), ev.get("deployed_at")
    if not ws or not dep:
        miss.append("window_start/deployed_at missing")
    elif ws < dep:
        miss.append("window before deploy")
    b = ev.get("cnb_build") or {}
    if b.get("success") is not True:
        miss.append("cnb build not success")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", str(b.get("image_digest", ""))):
        miss.append("image digest not sha256 pinned")
    if not str(b.get("image_tag", "")).startswith("sha-"):
        miss.append("image tag not sha-pinned")
    v = ev.get("versions") or {}
    go, gmin = _go_ver(v.get("go")), _go_ver(v.get("go_min") or "go1.27")
    if go is None or gmin is None or go < gmin:
        miss.append("go version readback below min or unproven")
    cm = re.match(r"(\d+)\.", str(v.get("chromium", "")))
    if not cm or int(cm.group(1)) < int(v.get("chromium_min_major") or 120):
        miss.append("chromium version readback below min or unproven")
    vol = ev.get("volume") or {}
    base, cur = vol.get("baseline_mb"), vol.get("current_mb")
    if not isinstance(base, (int, float)) or not isinstance(cur, (int, float)):
        miss.append("volume baseline/current missing (fail-closed)")
    elif cur - base > float(vol.get("delta_budget_mb") or 150):
        miss.append("image volume delta over budget")
    if not isinstance(vol.get("layers"), int) or vol["layers"] > int(vol.get("max_layers") or 40):
        miss.append("image layers over budget or unproven")
    s = ev.get("smoke") or {}
    if s.get("go_build_ok") is not True:
        miss.append("real session go build not ok")
    if s.get("go_vet_ok") is not True:
        miss.append("real session go vet not ok")
    if s.get("chromium_headless_ok") is not True:
        miss.append("real session chromium headless not ok")
    if s.get("chromium_dump_dom_ok") is not True:
        miss.append("real session chromium dump-dom not ok")
    return miss

def main():
    try:
        ev = json.load(open(sys.argv[1]))
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    miss = evaluate(ev)
    if miss:
        print("FAIL"); [print(" -", m) for m in miss]; return 1
    print("PASS"); return 0

if __name__ == "__main__":
    sys.exit(main())
