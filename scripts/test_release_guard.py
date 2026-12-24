import hashlib, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
HERE = Path(__file__).parent

def make_release(d, version="v0.2.0", ps1_version=None, repo="stickland1101/bridge-release",
                 corrupt_sha=False, extra=None, manifest_version=None, omit=()):
    d = Path(d)
    exe = b"MZ" + b"\x00" * 2048
    ps1 = (f'$ReleaseBase = "https://github.com/{repo}/releases"\n'
           f'$Version = "{ps1_version or version}"\n').encode()
    files = {"bridge-windows-amd64.exe": exe, "install-bridge.ps1": ps1}
    sha = hashlib.sha256(exe).hexdigest()
    if corrupt_sha: sha = "0" * 64
    files["bridge-windows-amd64.exe.sha256"] = f"{sha}  bridge-windows-amd64.exe\n".encode()
    arts = [{"name": n, "size": len(b), "sha256": hashlib.sha256(b).hexdigest()}
            for n, b in files.items()]
    files["release-manifest.json"] = json.dumps(
        {"version": manifest_version or version, "artifacts": arts}).encode()
    if extra: files[extra] = b"x"
    for n, b in files.items():
        if n not in omit: (d / n).write_bytes(b)
    return d

def run(d, version="v0.2.0", env=None, extra_args=()):
    e = dict(os.environ); e.update(env or {})
    return subprocess.run([sys.executable, str(HERE / "release_guard.py"), "check",
                           "--dir", str(d), "--version", version, *extra_args],
                          capture_output=True, text=True, env=e)

class Guard(unittest.TestCase):
    def setUp(self): self.td = tempfile.mkdtemp()
    def test_good_release_passes(self):
        make_release(self.td); r = run(self.td)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
    def test_missing_artifact_fails(self):
        make_release(self.td, omit=("install-bridge.ps1",))
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_corrupt_sha_fails(self):
        make_release(self.td, corrupt_sha=True)
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_manifest_version_mismatch_fails(self):
        make_release(self.td, manifest_version="v0.1.0")
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_ps1_stale_version_fails(self):
        make_release(self.td, ps1_version="v0.1.0")
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_ps1_wrong_repo_fails(self):
        make_release(self.td, repo="stickland1101/bridge")
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_extra_file_fails(self):
        make_release(self.td, extra="stray.bin")
        self.assertNotEqual(run(self.td).returncode, 0)
    def test_missing_secret_env_fail_closed(self):
        make_release(self.td)
        r = run(self.td, env={"BRIDGE_RELEASE_TOKEN": ""},
                extra_args=("--require-env", "BRIDGE_RELEASE_TOKEN"))
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("BRIDGE_RELEASE_TOKEN=", r.stdout)
    def test_secret_env_present_passes_without_leaking(self):
        make_release(self.td)
        r = run(self.td, env={"BRIDGE_RELEASE_TOKEN": "s3cr3t-value"},
                extra_args=("--require-env", "BRIDGE_RELEASE_TOKEN"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("s3cr3t-value", r.stdout + r.stderr)
    def test_bad_version_format_fails(self):
        make_release(self.td)
        self.assertNotEqual(run(self.td, version="0.2").returncode, 0)

if __name__ == "__main__": unittest.main()
