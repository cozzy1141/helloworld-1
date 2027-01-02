#!/usr/bin/env python3
"""pi-only image contract (image-pi-only-distributor, 2027-01-02).

change_kind=infra; required: integration, acceptance, regression
(test-writing.md; infra exempt mutation/property).
Scenarios (row image-pi-only-distributor, then_hash in task-table):
  S1 happy: distributor shells dash/broker/mcp/relay + control/executor
            carry no acp-bun/claude payload, pi-acp retained in base.
  S4 wiring: loader+manifest baked, entrypoints reconcile before exec,
            Actions session cache key carries manifest config-hash.
  S5 regression: a2a defaults backend=pi via pi-acp, claude only as
            disabled manifest item; docker.yml no longer pins the old
            stickland acp-base digest (which baked claude back in).
  S9: zstd not enabled without pull-side verification; gzip retained.
Run: python3 deploy/test_dockerfile_pi_only.py
"""
import json, re, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
def read(p): return (ROOT / p).read_text(encoding="utf-8")
def stage(text, name):
    m = re.search(r"(?m)^FROM .* AS %s\s*$" % re.escape(name), text)
    if not m: return ""
    rest = text[m.start():]
    nxt = re.search(r"(?m)^FROM ", rest[len(m.group(0)):])
    return rest[:len(m.group(0)) + nxt.start()] if nxt else rest

class PiOnlyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.df = read("deploy/docker/Dockerfile")
        cls.docker_yml = read(".github/workflows/docker.yml")
        cls.session_yml = read(".github/workflows/session.yml")
        cls.compose = read("deploy/docker/compose.control.yml")
        cls.manifest = json.loads(read("deploy/docker/executor.yaml"))

    def test_s1_no_claude_payload_baked(self):
        for needle in ("claude-agent-acp/releases", "CLAUDE_AGENT_ACP",
                       "/opt/bridge/acp-bun", "opencode/releases",
                       "OPENCODE_SHA256"):
            self.assertNotIn(needle, self.df, needle)

    def test_s1_pi_acp_in_shared_base(self):
        base = stage(self.df, "acp-base")
        self.assertIn("pi-acp@0.0.35", base)
        self.assertIn("pi-acp-mcp-patched-dist.js", base)
        for target in ("executor", "control"):
            self.assertIn("FROM ${BRIDGE_BASE_IMAGE} AS %s" % target, self.df)

    def test_s1_distributor_shell_matrix(self):
        for shell in ("dash", "broker", "mcp", "relay"):
            self.assertTrue(stage(self.df, shell), shell)
            self.assertIn(shell, self.docker_yml)
        self.assertIn("helloworld-bridge-${{ matrix.target }}", self.docker_yml)

    def test_s4_loader_and_manifest_baked_and_wired(self):
        self.assertIn("executor_loader.py", self.df)
        self.assertIn("executor.yaml", self.df)
        for ep in ("deploy/docker/entrypoint-executor.sh",
                   "deploy/docker/entrypoint-a2a-server.sh"):
            self.assertIn("executor_loader", read(ep), ep)

    def test_s4_actions_session_manifest_hash_cache(self):
        self.assertIn("executor.yaml", self.session_yml)
        self.assertIn("hashFiles", self.session_yml)
        self.assertIn("actions/cache", self.session_yml)

    def test_s5_a2a_defaults_pi(self):
        self.assertIn("-backend pi", self.compose)
        self.assertIn("-acp-command /opt/bridge/pi-acp-pkg/dist/index.js", self.compose)
        self.assertNotIn("CLAUDE_CODE_EXECUTABLE", self.compose)
        ep = read("deploy/docker/entrypoint-a2a-server.sh")
        self.assertIn("/opt/bridge/pi-acp-pkg/dist/index.js", ep)
        self.assertNotIn("acp-bun", ep)

    def test_s5_claude_only_disabled_manifest_item(self):
        items = {i["name"]: i for i in self.manifest["items"]}
        self.assertTrue(items["pi-acp"]["enabled"])
        self.assertFalse(items["claude-agent-acp"]["enabled"])
        self.assertFalse(items["opencode"]["enabled"])
        self.assertEqual(len(items["claude-agent-acp"]["source"]["sha256"]), 64)

    def test_s5_no_old_base_digest_pin(self):
        self.assertNotIn("stickland1101/bridge-acp-base", self.docker_yml)

    def test_s6_s8_presentation_and_evidence_keywords(self):
        # S6/S8/S10 contract surface: operator-visible wording + evidence
        # keywords are frozen in design doc and loader logs; dash rendering
        # itself is the S10 deploy true-row, not this contract test.
        doc = read("docs/image-pi-only-distributor.md")
        for kw in ("image_pi_only_shell_pull_mb", "image_pi_only_loader_applied",
                   "未装载", "Keep-2"):
            self.assertIn(kw, doc, kw)
        loader = read("deploy/docker/executor_loader.py")
        for kw in ("image_pi_only_loader_applied", "image_pi_only_loader_removed",
                   "image_pi_only_loader_reject"):
            self.assertIn(kw, loader, kw)

    def test_s9_zstd_not_enabled_unverified(self):
        self.assertNotIn("compression=zstd", self.docker_yml)

if __name__ == "__main__":
    unittest.main()
