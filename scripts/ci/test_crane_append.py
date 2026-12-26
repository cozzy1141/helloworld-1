import os, subprocess, sys, tempfile
S = os.path.join(os.path.dirname(__file__), "crane_append.py")
BASE = "ghcr.io/o/bridge-relay@sha256:" + "a" * 64
def run(bins, *extra):
    return subprocess.run([sys.executable, S, "--target", "relay", "--base", BASE,
        "--tag", "ghcr.io/o/bridge-relay:test", "--bins-dir", bins, *extra],
        capture_output=True, text=True)
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "bridge"), "wb").write(b"\x7fELF-fake")
    r1 = run(d, "--changed-files", "cmd/bridge/main.go,internal/x/y.go", "--out", d + "/l1.tgz")
    assert r1.returncode == 0, r1.stderr
    r2 = run(d, "--changed-files", "cmd/bridge/main.go", "--out", d + "/l2.tgz")
    assert open(d + "/l1.tgz", "rb").read() == open(d + "/l2.tgz", "rb").read(), "非确定性"
    assert run(d, "--changed-files", "deploy/docker/Dockerfile").returncode == 3
    assert run(d).returncode == 3  # 未知变更 fail-closed
    os.remove(os.path.join(d, "bridge"))
    assert run(d, "--changed-files", "cmd/x.go").returncode == 3
print("test_crane_append PASS 5/5")
