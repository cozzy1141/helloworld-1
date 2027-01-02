#!/usr/bin/env python3
"""executor loader contract (image-pi-only-distributor, 2027-01-02).

change_kind=infra; required: integration, acceptance, regression.
Scenarios S2 boundary / S3 error / S4 wiring / S7 lifecycle (row
image-pi-only-distributor, then_hash anchored in task-table).
Run: python3 deploy/test_executor_loader.py
"""
import hashlib, importlib.util, io, json, tarfile, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "executor_loader", ROOT / "deploy/docker/executor_loader.py")
loader = importlib.util.module_from_spec(spec); spec.loader.exec_module(loader)

def manifest(items): return {"version": 1, "items": items}

class LoaderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "agents"
        self.baked = Path(self.tmp.name) / "baked"
        (self.baked / "pi-acp-pkg/dist").mkdir(parents=True)
        (self.baked / "pi-acp-pkg/dist/index.js").write_text("#!/usr/bin/env node\n")
    def tearDown(self): self.tmp.cleanup()
    def pi(self):
        return {"name": "pi-acp", "kind": "agent", "enabled": True,
                "source": {"type": "baked"}, "provides": ["pi-acp-pkg/dist/index.js"]}
    def skill_file(self, enabled=True):
        src = Path(self.tmp.name) / "skill.md"; src.write_text("skill-body")
        return {"name": "demo-skill", "kind": "skill", "enabled": enabled,
                "source": {"type": "file", "path": str(src), "dest": "SKILL.md"},
                "provides": ["SKILL.md"]}

    def test_s2_empty_optional_zero_download_default_pi(self):
        r = loader.reconcile(manifest([self.pi()]), self.home, self.baked)
        self.assertEqual(r["installed"], ["pi-acp"]); self.assertEqual(r["removed"], [])
        r2 = loader.reconcile(manifest([self.pi()]), self.home, self.baked)
        self.assertEqual(r2["installed"], []); self.assertEqual(r2["kept"], ["pi-acp"])
        self.assertEqual(r["config_hash"], r2["config_hash"])

    def test_s2_duplicate_name_fail_closed(self):
        with self.assertRaises(ValueError):
            loader.reconcile(manifest([self.pi(), self.pi()]), self.home, self.baked)

    def test_s3_unknown_kind_and_bad_sha_reject_no_partial(self):
        bad = {"name": "x", "kind": "bogus", "enabled": True, "source": {"type": "baked"}}
        with self.assertRaises(ValueError):
            loader.reconcile(manifest([bad]), self.home, self.baked)
        # tarball with wrong sha: build a local tar, point url at file://
        blob = Path(self.tmp.name) / "a.tar.gz"
        with tarfile.open(blob, "w:gz") as tf:
            data = b"hi"; info = tarfile.TarInfo("claude"); info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        item = {"name": "claude-agent-acp", "kind": "agent", "enabled": True,
                "source": {"type": "tarball", "url": blob.as_uri(),
                           "sha256": "0" * 64},
                "provides": ["claude"]}
        with self.assertRaises(ValueError):
            loader.reconcile(manifest([self.pi(), item]), self.home, self.baked)
        self.assertFalse((self.home / "claude-agent-acp").exists())

    def test_s4_tarball_install_with_correct_sha(self):
        blob = Path(self.tmp.name) / "a.tar.gz"
        with tarfile.open(blob, "w:gz") as tf:
            data = b"#!/bin/sh\n"; info = tarfile.TarInfo("claude"); info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        sha = hashlib.sha256(blob.read_bytes()).hexdigest()
        item = {"name": "claude-agent-acp", "kind": "agent", "enabled": True,
                "source": {"type": "tarball", "url": blob.as_uri(), "sha256": sha},
                "provides": ["claude"]}
        r = loader.reconcile(manifest([self.pi(), item]), self.home, self.baked)
        self.assertIn("claude-agent-acp", r["installed"])
        self.assertTrue((self.home / "claude-agent-acp/claude").exists())

    def test_s7_uninstall_back_to_default(self):
        loader.reconcile(manifest([self.pi(), self.skill_file()]), self.home, self.baked)
        self.assertTrue((self.home / "demo-skill/SKILL.md").exists())
        r = loader.reconcile(manifest([self.pi(), self.skill_file(enabled=False)]),
                             self.home, self.baked)
        self.assertEqual(r["removed"], ["demo-skill"])
        self.assertFalse((self.home / "demo-skill").exists())
        # re-add restores
        r = loader.reconcile(manifest([self.pi(), self.skill_file()]), self.home, self.baked)
        self.assertIn("demo-skill", r["installed"])

    def test_config_hash_changes_only_with_enabled_items(self):
        h1 = loader.config_hash(manifest([self.pi(), self.skill_file(enabled=False)]))
        h2 = loader.config_hash(manifest([self.pi()]))
        self.assertEqual(h1, h2)
        h3 = loader.config_hash(manifest([self.pi(), self.skill_file()]))
        self.assertNotEqual(h1, h3)

if __name__ == "__main__":
    unittest.main()
