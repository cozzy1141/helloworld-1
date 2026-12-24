#!/usr/bin/env python3
"""Red/green fixtures. Run: python3 test_check_executor_image.py"""
import json, os, shutil, subprocess, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
def run(*a): return subprocess.run([sys.executable, os.path.join(HERE, "check_executor_image.py"), *a], capture_output=True, text=True)
def fake(root, rel, out):
    p = os.path.join(root, rel); os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write(f'#!/bin/sh\necho "{out}"\n'); os.chmod(p, 0o755)
fails = 0
def expect(name, rc, want):
    global fails
    print(("ok  " if rc == want else "FAIL"), name, f"rc={rc} want={want}")
    if rc != want: fails += 1
tmp = tempfile.mkdtemp()
try:
    expect("empty rootfs", run("--rootfs", tmp).returncode, 1)
    expect("missing rootfs", run("--rootfs", "/nonexistent-xyz").returncode, 1)
    expect("no args", run().returncode, 1)
    fake(tmp, "usr/local/go/bin/go", "go version go1.27.5 linux/amd64")
    fake(tmp, "usr/bin/chromium", "Chromium 131.0.6778.85 Alpine Linux")
    expect("green rootfs", run("--rootfs", tmp).returncode, 0)
    fake(tmp, "usr/local/go/bin/go", "go version go1.21.0 linux/amd64")
    expect("old go", run("--rootfs", tmp).returncode, 1)
    fake(tmp, "usr/local/go/bin/go", "go version go1.27.5 linux/amd64")
    man = json.load(open(os.path.join(HERE, "executor-image-manifest.json")))
    man["total_added_budget_mb"] = 0
    mp = os.path.join(tmp, "man.json"); json.dump(man, open(mp, "w"))
    expect("over budget", run("--rootfs", tmp, "--manifest", mp).returncode, 1)
    df = os.path.join(tmp, "Dockerfile")
    open(df, "w").write("FROM alpine:3.22 AS executor\nRUN apk add --no-cache bash\n")
    expect("dockerfile missing tools", run("--dockerfile", df).returncode, 1)
    open(df, "w").write("FROM alpine:3.22 AS executor\nCOPY --from=build /usr/local/go /usr/local/go\nENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local\nRUN apk add --no-cache chromium nss freetype harfbuzz \\\n    && go version && chromium --version\n")
    expect("dockerfile green", run("--dockerfile", df).returncode, 0)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("RESULT", "FAIL" if fails else "PASS", f"({fails} failures)")
sys.exit(1 if fails else 0)
