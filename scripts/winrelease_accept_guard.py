#!/usr/bin/env python3
"""win-release 真tag全链真行验收守卫: 证据JSON断言, 缺证据红(rc1)坏输入rc2.
不重复 u3-win-release 同步前守卫; 本守卫验真发布后证据. unicom只点名未启用."""
import json, re, sys
from datetime import datetime

HEX64 = re.compile(r"^[0-9a-f]{64}$")
REQUIRED_SUFFIXES = (".exe", ".ps1", ".exe.sha256", "release-manifest.json")

def _ts(s):
    try: return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception: return None

def evaluate(ev):
    if not isinstance(ev, dict): return ["evidence not object"]
    miss = []
    def need(cond, msg):
        if not cond: miss.append(msg)
    tag = ev.get("tag")
    need(isinstance(tag, str) and re.match(r"^v\d+\.\d+\.\d+$", tag or ""), "tag format vX.Y.Z")
    dep, win = _ts(ev.get("deployed_at")), _ts(ev.get("window_start"))
    need(dep is not None, "deployed_at present"); need(win is not None, "window_start present")
    if dep and win: need(win >= dep, "window not before deploy")
    ci = ev.get("ci") or {}
    need(ci.get("conclusion") == "success", "ci conclusion success")
    need(ci.get("guard_rc") == 0, "release_guard rc0")
    need(ci.get("synced_public") is True, "synced to public repo")
    man = ev.get("manifest") or {}
    need(man.get("generated") is True, "manifest generated")
    need(man.get("version") == tag, "manifest version == tag")
    mfiles = {f.get("name"): f for f in man.get("files") or [] if isinstance(f, dict)}
    need(bool(mfiles), "manifest files non-empty")
    arts = {a.get("name"): a for a in ev.get("artifacts") or [] if isinstance(a, dict)}
    for suf in REQUIRED_SUFFIXES:
        need(any((n or "").endswith(suf) for n in arts), f"artifact *{suf} present")
    for name, f in mfiles.items():
        a = arts.get(name)
        need(a is not None, f"manifest file {name} in artifacts")
        if a:
            need(a.get("size") == f.get("size") and a.get("size", 0) > 0, f"{name} size reconcile")
            need(a.get("sha256") == f.get("sha256") and bool(HEX64.match(str(f.get("sha256")))),
                 f"{name} sha256 reconcile hex64")
    ps1 = ev.get("ps1") or {}
    base = str(ps1.get("release_base") or "")
    need("stickland1101/bridge-release" in base, "ps1 ReleaseBase public repo")
    need(not re.search(r"stickland1101/bridge(?![-\w])", base), "ps1 ReleaseBase not private repo")
    need(ps1.get("pinned_old_version") is False, "ps1 not pinned old version")
    sec = ev.get("secret") or {}
    req, pres = set(sec.get("required") or []), set(sec.get("present") or [])
    need(bool(req) and req <= pres, "secret closure required<=present")
    need(sec.get("values_leaked") is False, "secret values not leaked")
    need("values" not in sec and "value" not in sec, "evidence carries no secret values")
    sm = ev.get("smoke") or {}
    for k in ("anonymous_download_ok", "sha_match", "install_ok", "exe_runs"):
        need(sm.get(k) is True, f"smoke {k}")
    need(sm.get("version_reported") == tag, "smoke version == tag")
    return miss

def main(argv):
    if len(argv) != 2: print("usage: winrelease_accept_guard.py evidence.json"); return 2
    try:
        with open(argv[1]) as f: ev = json.load(f)
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    miss = evaluate(ev)
    if miss:
        print("FAIL missing/violated:"); [print(" -", m) for m in miss]; return 1
    print("PASS win-release true-tag chain"); return 0

if __name__ == "__main__": sys.exit(main(sys.argv))
