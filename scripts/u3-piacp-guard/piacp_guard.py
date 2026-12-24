#!/usr/bin/env python3
"""pi-acp publish 前置守卫（U3 §3.2）。

背景（2026-12-23 事故）：embedded manifest 期望 pi-acp-pkg sha 3a806950…，
源仓 bundle 仍 1477fc85…，ensure 必失败 87 次，靠 artifacts.json override
对齐旧版续命。本守卫把 publish 退出条件机器化，任一不满足即红（rc1）：
  1. reconcile: bundle sha256 与 manifest 期望全长对账（前缀不算）。
  2. override:  artifacts.json 含 pi-acp 条目即红（override 未清）。
  3. features:  bundle 须含 turnLength + BRIDGE_LANE 字面（旧 bundle 佐证缺失）。
  4. checklist: publish 后 ensure 复验清单（ensure_rc=0、override 已删、
     spawn ensure 失败归零、sha 对账、features 齐），缺证据即红。
unicom 仅点名：其 pi-acp 落点随同一 bundle，本守卫不单独判。
"""
import argparse, hashlib, json, re, sys, urllib.request

SHA_RE = re.compile(r"^[0-9a-f]{64}$")
REQUIRED_FEATURES = ("turnLength", "BRIDGE_LANE")
OVERRIDE_KEYS = ("pi-acp", "pi-acp-pkg", "pi-acp-pkg.cjs")

def _result(failures):
    return {"ok": not failures, "failures": failures}

def reconcile(bundle_sha, manifest_sha):
    f = []
    for name, v in (("bundle_sha", bundle_sha), ("manifest_sha", manifest_sha)):
        if not v or not SHA_RE.match(str(v).lower()):
            f.append(f"{name} missing-or-not-full-sha256: {v!r}")
    if not f and bundle_sha.lower() != manifest_sha.lower():
        f.append(f"sha mismatch bundle={bundle_sha[:12]}… manifest={manifest_sha[:12]}…")
    return _result(f)

def check_override(path):
    try:
        with open(path) as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return _result([])
    except Exception as e:
        return _result([f"override unparseable {path}: {e}"])
    hits = []
    def walk(obj, trail):
        if isinstance(obj, dict):
            for k, v in obj.items():
                if any(k == ok or k.startswith(ok) for ok in OVERRIDE_KEYS):
                    hits.append(".".join(trail + [k]))
                walk(v, trail + [k])
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                walk(v, trail + [str(i)])
    walk(data, [])
    return _result([f"pi-acp override present: {h}" for h in hits])

def check_bundle_bytes(data):
    missing = [feat for feat in REQUIRED_FEATURES if feat.encode() not in data]
    return _result([f"bundle missing feature literal: {m}" for m in missing])

def ensure_checklist(ev):
    if not isinstance(ev, dict) or not ev:
        return _result(["ensure evidence missing"])
    f = []
    if ev.get("ensure_rc") != 0:
        f.append(f"ensure_rc != 0: {ev.get('ensure_rc')!r}")
    if ev.get("override_removed") is not True:
        f.append("override_removed not true")
    if ev.get("spawn_ensure_failures_after") != 0:
        f.append(f"spawn ensure failures not zero: {ev.get('spawn_ensure_failures_after')!r}")
    f += reconcile(ev.get("bundle_sha"), ev.get("manifest_sha"))["failures"]
    feats = ev.get("features") or []
    for feat in REQUIRED_FEATURES:
        if feat not in feats:
            f.append(f"feature not evidenced: {feat}")
    return _result(f)

def fetch_bundle(url):
    with urllib.request.urlopen(url, timeout=30) as r:
        return r.read()

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("reconcile"); p.add_argument("--bundle-sha"); p.add_argument("--manifest-sha", required=True)
    p.add_argument("--bundle-url", help="实查源仓 bundle 算 sha+features")
    p = sub.add_parser("override"); p.add_argument("--path", default="~/.config/bridge/artifacts.json")
    p = sub.add_parser("checklist"); p.add_argument("--evidence", required=True, help="JSON 文件")
    a = ap.parse_args(argv)
    if a.cmd == "reconcile":
        failures = []
        bundle_sha = a.bundle_sha
        if a.bundle_url:
            data = fetch_bundle(a.bundle_url)
            bundle_sha = hashlib.sha256(data).hexdigest()
            print(f"bundle {a.bundle_url} {len(data)}B sha256={bundle_sha}")
            failures += check_bundle_bytes(data)["failures"]
        failures += reconcile(bundle_sha, a.manifest_sha)["failures"]
        r = _result(failures)
    elif a.cmd == "override":
        import os
        r = check_override(os.path.expanduser(a.path))
    else:
        with open(a.evidence) as fh:
            r = ensure_checklist(json.load(fh))
    for fail in r["failures"]:
        print(f"FAIL {fail}")
    print("PASS" if r["ok"] else "FAIL")
    return 0 if r["ok"] else 1

if __name__ == "__main__":
    sys.exit(main())
