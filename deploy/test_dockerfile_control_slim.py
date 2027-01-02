#!/usr/bin/env python3
"""control-slim contract (image-slim P2, 2027-01-02).

change_kind=infra; required test types: integration, acceptance, regression
(test-writing.md selection matrix; infra exempt from mutation/property).

Scenarios (frozen Then; executor must not edit):
  S1 happy:      slim stage = alpine + apk subset (no nodejs/npm) + 7 Go
                 binaries + python scripts/entrypoints/healthchecks, and
                 docker.yml matrix builds+pushes helloworld-bridge-control-slim.
  S2 boundary:   slim carries neither acp-bun nor a2a-server/acp-remote/
                 cred-git-helper; full control stage keeps all of them.
  S3 error:      running a2a/agent-create from slim fails fast by absence
                 (no acp-bun, no node) instead of half-working; the
                 agent-reconcile cron stays on the full image (node/npm
                 are required by `bridge agent create`: CheckNode +
                 npm install in internal/agents; dash only queues ops).
  S4 wiring:     compose.control.yml: a2a-server on full anchor, the other
                 12 services on slim anchor; containers.spec.json and its
                 generator agree per-service (image_repo + definition).
  S5 regression: binary mtime normalised (touch -d @0) so identical
                 binaries share COPY layers across targets; compile
                 checksum list covers all 10 binaries; gzip retained
                 explicitly (no zstd output) until the pull-side Docker
                 version is verified.
  S6 behavior:   operator-visible: `docker compose ps` services unchanged,
                 only the image column splits slim/full (asserted via the
                 compose anchors a screenshot/ps would show).
  S7 lifecycle:  image source lifecycle: slim registered in docker.yml
                 matrix + spec image_repo; removing it = revert matrix +
                 anchors; full control remains the a2a/agent-create/
                 acp-remote-extraction source, so no consumer is orphaned.
  S8 presentation: no new UI surface; dash stays on slim with same
                 entrypoint/healthcheck (no Error-state change).

Run: python3 deploy/test_dockerfile_control_slim.py
"""
import importlib.util
import json
import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
DOCKERFILE = ROOT / "deploy/docker/Dockerfile"
DOCKER_YML = ROOT / ".github/workflows/docker.yml"
COMPOSE = ROOT / "deploy/docker/compose.control.yml"
SPEC = ROOT / "deploy/docker/containers.spec.json"
SKELETON = ROOT / "deploy/docker-compose.yml"
RUN_SH = ROOT / "deploy/docker/run-control-compose.sh"
CRON = ROOT / "deploy/cron/bridge-agent-reconcile.cron"

SLIM_BINARIES = ("audit-redact", "bridge", "cred-broker", "cred-key",
                 "cred-lease", "deploy-agent", "deploy-manifest")
SLIM_APK = {"ca-certificates", "tzdata", "bash", "git", "openssh-client",
            "curl", "procps", "su-exec", "python3", "py3-yaml", "rsync",
            "wget"}
SLIM_SCRIPTS = ("codeg-mcp-relay", "codeg-mcp-workspace",
                "claude-transcript-sync", "executor_target.py",
                "gitcred_guard", "entrypoint-ui-proxy.sh",
                "entrypoint-dash-tasks.sh", "entrypoint-executor-link.sh",
                "entrypoint-laneq-owner.sh", "entrypoint-reconciler-owner.sh",
                "healthcheck", "healthcheck-tcp", "healthcheck-laneq",
                "healthcheck-reconciler-owner")
FULL_ONLY_SERVICES = {"a2a-server"}


def stage_text(text, name):
    m = re.search(r"(?m)^FROM .* AS %s\s*$" % re.escape(name), text)
    if not m:
        return ""
    rest = text[m.start():]
    nxt = re.search(r"(?m)^FROM ", rest[len(m.group(0)):])
    return rest[:len(m.group(0)) + nxt.start()] if nxt else rest


class ControlSlimStageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = DOCKERFILE.read_text(encoding="utf-8")
        cls.slim = stage_text(cls.text, "control-slim")
        cls.control = stage_text(cls.text, "control")

    def test_slim_stage_exists_on_alpine(self):
        self.assertTrue(self.slim, "no 'AS control-slim' stage")
        self.assertIn("FROM alpine:3.22 AS control-slim", self.slim)

    def test_slim_apk_subset_without_node(self):
        m = re.search(r"apk add --no-cache ([^\n\\]+(?:\\\n[^\n\\]+)*)", self.slim)
        self.assertTrue(m, "slim stage has no apk add")
        pkgs = set(m.group(1).replace("\\", " ").split())
        self.assertEqual(pkgs, SLIM_APK)

    def test_slim_has_seven_binaries_and_scripts(self):
        for b in SLIM_BINARIES:
            self.assertIn("COPY --from=build /out/%s /usr/local/bin/%s" % (b, b),
                          self.slim, b)
            self.assertIn("test -x /usr/local/bin/%s" % b, self.slim, b)
        for s in SLIM_SCRIPTS:
            self.assertIn("/usr/local/bin/%s" % s, self.slim, s)

    def test_slim_excludes_full_only_payload(self):
        for needle in ("acp-bun", "a2a-server", "acp-remote",
                       "cred-git-helper", "nodejs", "npm",
                       "entrypoint-a2a-server"):
            self.assertNotIn(needle, self.slim, needle)

    def test_full_control_retained_for_a2a(self):
        self.assertIn("FROM ${BRIDGE_BASE_IMAGE} AS control", self.control)
        # pi-only (2027-01-02): a2a defaults pi-acp from base layer,
        # claude is a disabled executor.yaml manifest item, not baked.
        for needle in ("/opt/bridge/pi-acp-pkg/dist/index.js",
                       "/usr/local/bin/a2a-server",
                       "/usr/local/bin/acp-remote"):
            self.assertIn(needle, self.control, needle)


class DockerWorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = DOCKER_YML.read_text(encoding="utf-8")

    def test_matrix_includes_control_slim(self):
        self.assertIn("target: [relay, executor, lane, control, control-slim, dash, broker, mcp]",
                      self.text)
        # image name derives from matrix target -> helloworld-bridge-control-slim
        self.assertIn("helloworld-bridge-${{ matrix.target }}", self.text)

    def test_binary_mtime_normalised(self):
        self.assertIn("touch -d @0 out/*", self.text)

    def test_checksum_covers_all_binaries(self):
        m = re.search(r"for b in ([^;]+); do", self.text)
        self.assertTrue(m)
        self.assertEqual(set(m.group(1).split()),
                         set(SLIM_BINARIES) | {"a2a-server", "acp-remote",
                                               "cred-git-helper"})

    def test_gzip_retained_explicitly(self):
        self.assertNotIn("compression=zstd", self.text)
        self.assertIn("gzip", self.text.lower())

    def test_pr_to_feature_bridge_builds(self):
        doc = yaml.safe_load(self.text)
        branches = doc[True]["pull_request"]["branches"]  # YAML 1.1: on -> True
        self.assertIn("feature-bridge", branches)


class ComposeSpecWiringTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compose_text = COMPOSE.read_text(encoding="utf-8")
        cls.doc = yaml.safe_load(cls.compose_text)
        cls.spec = json.loads(SPEC.read_text(encoding="utf-8"))

    def test_anchors(self):
        slim = self.doc["x-control-slim-image"]
        self.assertIn("BRIDGE_CONTROL_SLIM_IMAGE", slim["image"])
        self.assertIn("bridge-control-slim:local", slim["image"])
        self.assertEqual(slim["build"]["target"], "control-slim")
        full = self.doc["x-control-image"]
        self.assertEqual(full["build"]["target"], "control")

    def test_service_image_split(self):
        services = self.doc["services"]
        self.assertEqual(len(services), 13)
        for name, svc in services.items():
            if name in FULL_ONLY_SERVICES:
                self.assertIn("BRIDGE_CONTROL_IMAGE", svc["image"], name)
                self.assertNotIn("SLIM", svc["image"], name)
            else:
                self.assertIn("BRIDGE_CONTROL_SLIM_IMAGE", svc["image"], name)

    def test_spec_image_repo_split(self):
        for name, entry in self.spec["services"].items():
            want = ("ghcr.io/cozzy1141/helloworld-bridge-control"
                    if name in FULL_ONLY_SERVICES else
                    "ghcr.io/cozzy1141/helloworld-bridge-control-slim")
            self.assertEqual(entry["image_repo"], want, name)
            self.assertEqual(entry["definition"]["image"],
                             self.doc["services"][name]["image"], name)

    def test_generator_agrees_with_spec(self):
        spec_mod_path = ROOT / "deploy/generate_container_spec.py"
        loader = importlib.util.spec_from_file_location("gen_spec", spec_mod_path)
        mod = importlib.util.module_from_spec(loader)
        loader.loader.exec_module(mod)
        built = mod.build_spec(COMPOSE)
        self.assertEqual(built, self.spec)


class ConsumerWiringTest(unittest.TestCase):
    def test_skeleton_compose_uses_slim(self):
        doc = yaml.safe_load(SKELETON.read_text(encoding="utf-8"))
        for name in ("broker", "cred-lease"):
            self.assertIn("helloworld-bridge-control-slim",
                          doc["services"][name]["image"], name)

    def test_run_script_builds_both(self):
        text = RUN_SH.read_text(encoding="utf-8")
        self.assertIn("--target control-slim", text)
        self.assertIn("BRIDGE_CONTROL_SLIM_IMAGE", text)

    def test_agent_reconcile_cron_stays_full(self):
        # agent create needs node/npm (internal/agents CheckNode + npm
        # install); dash only queues ops. The one-off reconcile container
        # must keep the full image, never slim.
        text = CRON.read_text(encoding="utf-8")
        cmd = [ln for ln in text.splitlines() if "agent reconcile" in ln
               and not ln.lstrip().startswith("#")]
        self.assertTrue(cmd)
        self.assertIn("bridge-control:local", cmd[0])
        self.assertNotIn("slim", cmd[0])


if __name__ == "__main__":
    unittest.main()
