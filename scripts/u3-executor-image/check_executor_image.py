#!/usr/bin/env python3
"""Fail-first guard: executor image must preinstall Go toolchain + chromium deps.
  --dockerfile PATH  assert executor stage installs go + chromium + deps and
                     build-time version asserts exist
  --rootfs PATH      assert binaries exist, versions >= floors, sizes in budget
Exit 1 with explicit FAIL lines on any miss. Stdlib only; missing input = failure.
"""
import argparse, json, os, re, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__))
fails = []
def fail(m): fails.append(m); print(f"FAIL {m}")
def ok(m): print(f"ok   {m}")

def executor_stage(text):
    m = re.search(r"^FROM\s+\S+\s+AS\s+executor\s*$", text, re.M)
    if not m: return None
    rest = text[m.start():]
    nxt = re.search(r"^FROM\s+\S+\s+AS\s+\w+\s*$", rest[4:], re.M)
    return rest[: nxt.start() + 4] if nxt else rest

def check_dockerfile(path, man):
    if not os.path.isfile(path): fail(f"dockerfile missing: {path}"); return
    stage = executor_stage(open(path, encoding="utf-8").read())
    if stage is None: fail("dockerfile: no 'AS executor' stage"); return
    for name, spec in man["tools"].items():
        for marker in spec["dockerfile_markers"]:
            (ok if marker in stage else fail)(
                f"dockerfile executor {name} marker {marker!r}" + ("" if marker in stage else " missing"))
    for probe in ("go version", "chromium --version"):
        (ok if probe in stage else fail)(
            f"dockerfile build-time assert {probe!r}" + ("" if probe in stage else " missing"))

def size_mb(path):
    if os.path.isfile(path): return os.path.getsize(path) / 1048576
    total = 0
    for root, _d, files in os.walk(path):
        for fn in files:
            try: total += os.path.getsize(os.path.join(root, fn))
            except OSError: pass
    return total / 1048576

def check_rootfs(root, man):
    if not os.path.isdir(root): fail(f"rootfs missing: {root}"); return
    added = 0.0
    for name, spec in man["tools"].items():
        found = next((p for p in spec["paths"] if os.path.isfile(os.path.join(root, p))), None)
        if not found: fail(f"rootfs {name}: none of {spec['paths']} exists"); continue
        ok(f"rootfs {name}: {found} exists")
        try:
            out = subprocess.run([os.path.join(root, found)] + spec["version_cmd"],
                                 capture_output=True, text=True, timeout=30)
            text = out.stdout + out.stderr
        except Exception as e: fail(f"rootfs {name}: version cmd failed: {e}"); continue
        m = re.search(spec["version_regex"], text)
        if not m: fail(f"rootfs {name}: version unparsable {text.strip()[:80]!r}"); continue
        ver, floor = tuple(int(g or 0) for g in m.groups()), tuple(spec["min_version"])
        (ok if ver >= floor else fail)(f"rootfs {name}: version {ver} {'>=' if ver>=floor else '<'} floor {floor}")
        size = sum(size_mb(os.path.join(root, p)) for p in spec["size_paths"]
                   if os.path.exists(os.path.join(root, p)))
        added += size
        (ok if size <= spec["size_budget_mb"] else fail)(
            f"rootfs {name}: size {size:.1f}MB {'<=' if size<=spec['size_budget_mb'] else '>'} budget {spec['size_budget_mb']}MB")
    (ok if added <= man["total_added_budget_mb"] else fail)(
        f"rootfs total added {added:.1f}MB {'<=' if added<=man['total_added_budget_mb'] else '>'} budget {man['total_added_budget_mb']}MB")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dockerfile"); ap.add_argument("--rootfs")
    ap.add_argument("--manifest", default=os.path.join(HERE, "executor-image-manifest.json"))
    a = ap.parse_args()
    if not a.dockerfile and not a.rootfs:
        fail("no --dockerfile/--rootfs given; nothing checked is not a pass")
    man = json.load(open(a.manifest, encoding="utf-8"))
    if a.dockerfile: check_dockerfile(a.dockerfile, man)
    if a.rootfs: check_rootfs(a.rootfs, man)
    print(f"RESULT {'FAIL' if fails else 'PASS'}" + (f" ({len(fails)} failures)" if fails else ""))
    return 1 if fails else 0

if __name__ == "__main__":
    sys.exit(main())
