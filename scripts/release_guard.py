#!/usr/bin/env python3
"""Release artifact manifest / version-consistency guard (bridge Windows release).

Checks a staged release directory before CI syncs it to the public
bridge-release repo. Fail-closed: any inconsistency exits 1 with reasons.
Never prints secret values; --require-env only checks presence by name.
"""
import argparse, hashlib, json, os, re, sys
from pathlib import Path

REQUIRED = ["bridge-windows-amd64.exe", "install-bridge.ps1",
            "bridge-windows-amd64.exe.sha256", "release-manifest.json"]
VERSION_RE = re.compile(r"^v\d+\.\d+\.\d+$")
SEMVER_RE = re.compile(r"\bv\d+\.\d+\.\d+\b")

def sha256(p): return hashlib.sha256(Path(p).read_bytes()).hexdigest()

def check(d, version, expect_repo, require_env):
    errs, d = [], Path(d)
    if not VERSION_RE.match(version or ""):
        errs.append(f"version {version!r} is not vX.Y.Z")
    for name in require_env:
        if not os.environ.get(name):
            errs.append(f"required env {name} missing/empty (fail-closed)")
    if not d.is_dir():
        return errs + [f"release dir {d} not found"]
    present = sorted(p.name for p in d.iterdir() if p.is_file())
    for name in REQUIRED:
        if name not in present: errs.append(f"missing artifact {name}")
        elif (d / name).stat().st_size == 0: errs.append(f"empty artifact {name}")
    extra = [n for n in present if n not in REQUIRED]
    if extra: errs.append(f"unexpected files in release dir: {extra}")
    exe = d / "bridge-windows-amd64.exe"
    if exe.exists() and exe.read_bytes()[:2] != b"MZ":
        errs.append("exe missing MZ (PE) magic")
    side = d / "bridge-windows-amd64.exe.sha256"
    if exe.exists() and side.exists():
        m = re.match(r"^([0-9a-f]{64})\s+\*?bridge-windows-amd64\.exe\s*$",
                     side.read_text().strip())
        if not m: errs.append("sha256 sidecar malformed")
        elif m.group(1) != sha256(exe): errs.append("sha256 sidecar != exe hash")
    man_p = d / "release-manifest.json"
    if man_p.exists():
        try: man = json.loads(man_p.read_text())
        except Exception as e: man, errs = {}, errs + [f"manifest unparsable: {e}"]
        if man.get("version") != version:
            errs.append(f"manifest version {man.get('version')!r} != {version!r}")
        listed = {a.get("name"): a for a in man.get("artifacts", [])}
        for name in REQUIRED[:-1]:
            a = listed.get(name)
            if not a: errs.append(f"manifest missing artifact {name}"); continue
            p = d / name
            if p.exists():
                if a.get("size") != p.stat().st_size:
                    errs.append(f"manifest size mismatch {name}")
                if a.get("sha256") != sha256(p):
                    errs.append(f"manifest sha256 mismatch {name}")
        for name in listed:
            if name not in REQUIRED: errs.append(f"manifest lists unknown {name}")
    ps1 = d / "install-bridge.ps1"
    if ps1.exists():
        text = ps1.read_text(errors="replace")
        for line in text.splitlines():
            if line.lstrip().startswith("#"): continue  # help/examples, e.g. windows-v1.2.3
            if "=" not in line and "download/" not in line: continue
            for v in sorted(set(SEMVER_RE.findall(line))):
                if v != version: errs.append(f"ps1 pins stale version {v} != {version}")
        if expect_repo and f"github.com/{expect_repo}/" not in text:
            errs.append(f"ps1 ReleaseBase does not point at {expect_repo}")
    return errs

def main(argv=None):
    ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check")
    c.add_argument("--dir", required=True); c.add_argument("--version", required=True)
    c.add_argument("--expect-repo", default="stickland1101/bridge-release")
    c.add_argument("--require-env", action="append", default=[])
    c.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    errs = check(a.dir, a.version, a.expect_repo, a.require_env)
    if a.json:
        print(json.dumps({"ok": not errs, "version": a.version, "errors": errs}))
    elif errs:
        print("RELEASE GUARD FAIL"); [print(" -", e) for e in errs]
    else:
        print(f"RELEASE GUARD PASS {a.version}")
    return 1 if errs else 0

if __name__ == "__main__": sys.exit(main())
