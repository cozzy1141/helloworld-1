#!/usr/bin/env python3
"""ensure_toolchain 离线测试：假 artifact + 注入 fetcher，零网络。"""
import hashlib, pathlib, io, json, os, sys, tarfile, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import ensure_toolchain as et
import verify_manifest as vm


def make_tgz(files):
    """files: {arcname: (bytes, mode)} 或 {arcname: ('symlink', target)}"""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, spec in files.items():
            if spec[0] == "symlink":
                ti = tarfile.TarInfo(name)
                ti.type, ti.linkname = tarfile.SYMTYPE, spec[1]
                tf.addfile(ti)
            else:
                data, mode = spec
                ti = tarfile.TarInfo(name)
                ti.size, ti.mode = len(data), mode
                tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def sh(body):
    return (f"#!/bin/sh\n{body}\n".encode(), 0o755)


FAKE = {
    "go": ({"go/bin/go": sh('echo "go version go9.9.9 linux/amd64"'),
            "go/bin/gofmt": sh("echo gofmt")}, 1,
           {"go": "bin/go", "gofmt": "bin/gofmt"}, ["go", "version"], "go9.9.9"),
    "crane": ({"crane": sh('echo "v9.9.9"'), "gcrane": sh("echo g")}, 0,
              {"crane": "crane", "gcrane": "gcrane"}, ["crane", "version"], "9.9.9"),
    "ko": ({"ko": sh('echo "9.9.9"')}, 0,
           {"ko": "ko"}, ["ko", "version"], "9.9.9"),
    "node": ({"node-v9.9.9/bin/node": sh(
                  'if [ "$1" = "--version" ]; then echo v9.9.9; '
                  'else shift; exec /bin/sh "$0" "$@"; fi'.replace(
                      '"$0"', '"$PNPM_SCRIPT"')),
              "node-v9.9.9/bin/npm": ("symlink", "../lib/npm"), }, 1,
             {"node": "bin/node"}, ["node", "--version"], "v9.9.9"),
    "pnpm": ({"package/bin/pnpm.mjs": sh('echo "9.9.9"'),
              "package/bin/pnpx.mjs": sh('echo "9.9.9"')}, 0,
             {"pnpm": {"shim_node": "package/bin/pnpm.mjs"},
              "pnpx": {"shim_node": "package/bin/pnpx.mjs"}},
             ["pnpm", "--version"], "9.9.9"),
}
# fake node 需把 .mjs 路径交给 sh：shim 调 node <script> args，
# fake node 脚本第一参即 script。上面占位写法不可靠，改直白版：
FAKE["node"] = ({"node-v9.9.9/bin/node": sh(
                     'if [ "$1" = "--version" ]; then echo v9.9.9; '
                     'else s="$1"; shift; exec /bin/sh "$s" "$@"; fi')}, 1,
                {"node": "bin/node"}, ["node", "--version"], "v9.9.9")


def fake_manifest(bundle=None):
    tools, payloads = [], {}
    for name, (files, strip, bins, argv, expect) in FAKE.items():
        data = make_tgz(files)
        url = f"https://example.invalid/{name}-9.9.9.tar.gz"
        payloads[url] = data
        tools.append({
            "name": name, "version": "9.9.9",
            "archive": {"strip_components": strip}, "bins": bins,
            "probe": {"argv": argv, "expect": expect},
            "artifacts": {"amd64": {
                "url": url, "mirrors": [f"https://mirror.invalid/{name}.tar.gz"],
                "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}}})
    m = {"schema": 1, "bundle": bundle or {"url": None, "sha256": None},
         "tools": tools}
    return m, payloads


class Fetcher:
    def __init__(self, payloads, fail=()):
        self.payloads, self.fail, self.calls = payloads, set(fail), []

    def __call__(self, url, dest, timeout=120):
        self.calls.append(url)
        if url in self.fail or url not in self.payloads:
            raise OSError(f"fetch failed {url}")
        with open(dest, "wb") as f:
            f.write(self.payloads[url])


class EnsureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="toolchain-test-")
        self.root = os.path.join(self.tmp, "opt-toolchain")
        self.manifest, self.payloads = fake_manifest()

    def run_ensure(self, fetcher, **kw):
        kw.setdefault("arch", "x86_64")
        kw.setdefault("system_path", os.path.join(self.tmp, "empty-path"))
        return et.ensure_toolchain(manifest=self.manifest, root=self.root,
                                   fetcher=fetcher, **kw)

    def test_happy_all_ready_and_bins(self):
        r = self.run_ensure(Fetcher(self.payloads))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        for name in FAKE:
            self.assertTrue(r["tools"][name]["ready"], name)
            self.assertTrue(os.path.exists(os.path.join(self.root, "bin", name)))
        self.assertIn("go9.9.9", r["tools"]["go"]["probe"])

    def test_idempotent_second_run_zero_fetch(self):
        self.run_ensure(Fetcher(self.payloads))
        r = self.run_ensure(Fetcher({}, fail=set(self.payloads)))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        self.assertEqual({t["source"] for t in r["tools"].values()}, {"installed"})

    def test_cache_hit_zero_fetch(self):
        cache = os.path.join(self.root, ".cache")
        os.makedirs(cache)
        for url, data in self.payloads.items():
            with open(os.path.join(cache, os.path.basename(url)), "wb") as f:
                f.write(data)
        r = self.run_ensure(Fetcher({}))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        self.assertEqual({t["source"] for t in r["tools"].values()}, {"cache"})

    def test_corrupt_cache_quarantined_and_redownloaded(self):
        cache = os.path.join(self.root, ".cache")
        os.makedirs(cache)
        go_url = [u for u in self.payloads if "/go-" in u][0]
        with open(os.path.join(cache, os.path.basename(go_url)), "wb") as f:
            f.write(b"corrupt")
        r = self.run_ensure(Fetcher(self.payloads))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        self.assertTrue(any(".bad-" in x for x in os.listdir(cache)))

    def test_sha_mismatch_primary_falls_to_mirror(self):
        go_url = [u for u in self.payloads if "/go-" in u][0]
        payloads = dict(self.payloads)
        payloads[go_url] = b"tampered"
        payloads["https://mirror.invalid/go.tar.gz"] = self.payloads[go_url]
        r = self.run_ensure(Fetcher(payloads))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        self.assertEqual(r["tools"]["go"]["source"],
                         "https://mirror.invalid/go.tar.gz")
        self.assertTrue(any("sha256 mismatch" in x for x in r["degraded_reasons"]))

    def test_fetch_fail_system_fallback_pin_only(self):
        sysdir = os.path.join(self.tmp, "sysbin")
        os.makedirs(sysdir)
        with open(os.path.join(sysdir, "go"), "w") as f:
            f.write('#!/bin/sh\necho "go version go9.9.9 linux/amd64"\n')
        os.chmod(os.path.join(sysdir, "go"), 0o755)
        r = self.run_ensure(Fetcher({}), only=["go"], system_path=sysdir)
        self.assertTrue(r["ready"], r["degraded_reasons"])
        self.assertEqual(r["tools"]["go"]["source"], "system")
        # 版本不符的系统件不冒充 pin
        with open(os.path.join(sysdir, "go"), "w") as f:
            f.write('#!/bin/sh\necho "go version go1.0.0 linux/amd64"\n')
        r = self.run_ensure(Fetcher({}), only=["go"], system_path=sysdir)
        self.assertFalse(r["ready"])
        self.assertFalse(r["tools"]["go"]["ready"])

    def test_all_fail_degrades_not_raises(self):
        r = self.run_ensure(Fetcher({}))
        self.assertFalse(r["ready"])
        self.assertEqual(len(r["tools"]), 5)
        self.assertTrue(any("unavailable" in x for x in r["degraded_reasons"]))

    def test_tar_traversal_rejected(self):
        evil = make_tgz({"../evil": sh("echo pwned"),
                         "crane": sh('echo "v9.9.9"')})
        crane = [t for t in self.manifest["tools"] if t["name"] == "crane"][0]
        crane["artifacts"]["amd64"]["sha256"] = hashlib.sha256(evil).hexdigest()
        url = crane["artifacts"]["amd64"]["url"]
        r = self.run_ensure(Fetcher({url: evil}), only=["crane"])
        self.assertFalse(r["ready"])
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "evil")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "evil")))

    def test_disk_preflight_degrades_without_fetch(self):
        f = Fetcher(self.payloads)
        r = self.run_ensure(f, min_free_bytes=10 ** 18)
        self.assertFalse(r["ready"])
        self.assertEqual(f.calls, [])
        self.assertTrue(any("disk preflight" in x for x in r["degraded_reasons"]))

    def test_unsupported_arch_degrades(self):
        r = self.run_ensure(Fetcher(self.payloads), only=["go"], arch="riscv64")
        self.assertFalse(r["ready"])
        self.assertTrue(any("no artifact" in x for x in r["degraded_reasons"]))

    def test_bundle_mode_and_bundle_fallback(self):
        inner = {os.path.basename(u): (d, 0o644)
                 for u, d in self.payloads.items()}
        bundle_data = make_tgz(inner)
        bundle_url = "https://example.invalid/toolchain-bundle.tar.gz"
        self.manifest, _ = fake_manifest(bundle={
            "url": bundle_url,
            "sha256": hashlib.sha256(bundle_data).hexdigest()})
        # per-tool 直连全挂、bundle 通 -> ready
        r = self.run_ensure(Fetcher({bundle_url: bundle_data}))
        self.assertTrue(r["ready"], r["degraded_reasons"])
        # bundle sha 坏 -> 回退直连
        self.root = os.path.join(self.tmp, "root2")
        self.manifest["bundle"]["sha256"] = "0" * 64
        payloads = dict(self.payloads)
        payloads[bundle_url] = bundle_data
        r = self.run_ensure(Fetcher(payloads))
        self.assertTrue(r["ready"], r["degraded_reasons"])

    def test_cli_exit_codes(self):
        orig = et.default_fetcher
        et.default_fetcher = Fetcher({})
        try:
            mpath = os.path.join(self.tmp, "m.json")
            pathlib.Path(mpath).write_text(json.dumps(self.manifest))
            base = ["--manifest", mpath, "--root", self.root, "--only", "go"]
            self.assertEqual(et.main(base), 0)               # 降级不阻断
            self.assertEqual(et.main(base + ["--require"]), 3)  # claim 门
        finally:
            et.default_fetcher = orig


class ManifestTest(unittest.TestCase):
    def test_real_manifest_offline_and_embedded_no_drift(self):
        path = os.path.join(os.path.dirname(HERE), "toolchain.json")
        manifest = json.loads(pathlib.Path(path).read_text())
        self.assertEqual(vm.check_offline(manifest, embedded=et.EMBEDDED_MANIFEST), [])
        pins = {t["name"]: t["version"] for t in manifest["tools"]}
        self.assertEqual(set(pins), {"go", "crane", "ko", "node", "pnpm"})

    def test_tampered_manifest_detected(self):
        path = os.path.join(os.path.dirname(HERE), "toolchain.json")
        manifest = json.loads(pathlib.Path(path).read_text())
        manifest["tools"][0]["artifacts"]["amd64"]["sha256"] = "xyz"
        manifest["tools"][1]["artifacts"]["amd64"]["url"] = \
            "https://evil.example/crane.tar.gz"
        errs = vm.check_offline(manifest)
        self.assertTrue(any("bad sha256" in e for e in errs), errs)
        self.assertTrue(any("not allowlisted" in e for e in errs), errs)


if __name__ == "__main__":
    unittest.main(verbosity=2)
