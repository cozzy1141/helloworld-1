#!/usr/bin/python3
"""Fail-first tests: storage image prune structural fixes (2026-12-24)."""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, fname):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, fname))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


RET = load("image_retention_prune", "image-retention.py")
SYNC = load("sync_acp_prune", "sync-acp-remote-from-image.py")


def iso(day):
    return "2026-12-%02dT00:00:00Z" % day


class GhcrRepoPruneTest(unittest.TestCase):
    def test_ghcr_repos_managed_keep_live_plus_one(self):
        doc = {"schema": "bridge-image-inventory/v1",
               "running_images": ["sha256:live", "sha256:relay-live",
                                  "sha256:colab-live"],
               "images": []}
        for repo, live in (("ghcr.io/stickland1101/bridge-control", "live"),
                           ("ghcr.io/stickland1101/bridge-relay", "relay-live"),
                           ("ghcr.io/stickland1101/colab-lab", "colab-live")):
            for i, suffix in enumerate((live, "r1", "old1", "old2")):
                doc["images"].append({
                    "id": "sha256:%s-%s" % (repo.rsplit("/", 1)[1], suffix)
                    if suffix != live else "sha256:%s" % live,
                    "repo": repo, "tags": ["%s:sha-%s" % (repo, suffix)],
                    "created_at": iso(20 - i)})
        with tempfile.TemporaryDirectory() as td:
            inv = os.path.join(td, "inv.json")
            Path(inv).write_text(json.dumps(doc))
            lines = []
            rc = RET.main(["--inventory", inv], out=lines.append)
        text = "\n".join(lines)
        self.assertEqual(rc, 0, text)
        # live + exactly 1 rollback per repo; 2 candidates per repo
        self.assertIn("kept_rollbacks=3", text)
        self.assertIn("candidates=6", text)
        self.assertNotIn("keep-unmanaged image=sha256:live", text)


class ExitedContainerPruneTest(unittest.TestCase):
    def test_exited_containers_removed_before_image_rm(self):
        calls = []

        def fake_run(cmd, timeout=60):
            calls.append(list(cmd))
            if cmd[:3] == ["docker", "ps", "-aq"]:
                return 0, "cid-exited-1\ncid-exited-2\n", ""
            return 0, "", ""

        orig_run, orig_collect = RET._run, RET.collect_docker_inventory
        RET._run = fake_run
        RET.collect_docker_inventory = lambda: (
            {"running_images": ["sha256:live"], "images": []}, "")
        try:
            lines = []
            deleted, rc = RET.run_docker_prune(
                [{"id": "sha256:old", "repo": "ghcr.io/x/bridge-control"}],
                "bridge-", lines.append)
        finally:
            RET._run, RET.collect_docker_inventory = orig_run, orig_collect
        self.assertEqual((deleted, rc), (1, 0), lines)
        flat = [" ".join(c) for c in calls]
        rm_container = [i for i, c in enumerate(flat)
                        if c.startswith("docker rm ") and "cid-exited-1" in c]
        rm_image = [i for i, c in enumerate(flat)
                    if "image rm sha256:old" in c]
        self.assertTrue(rm_container, flat)
        self.assertTrue(rm_image, flat)
        self.assertLess(rm_container[0], rm_image[0])


class AcpBackupHardlinkTest(unittest.TestCase):
    def test_backup_is_hardlink_no_extra_bytes(self):
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "acp-remote"
            src.write_bytes(b"x" * 4096)
            dst = Path(td) / "backups" / "acp-remote"
            dst.parent.mkdir()
            mode = SYNC.backup_file(src, dst)
            self.assertEqual(mode, "hardlink")
            self.assertEqual(os.stat(src).st_ino, os.stat(dst).st_ino)
            self.assertEqual(dst.read_bytes(), b"x" * 4096)


class DockerfileLabelTest(unittest.TestCase):
    def test_version_label_after_big_layers_control_stage(self):
        text = Path(HERE, "docker", "Dockerfile").read_text()
        # pi-only: control FROM shared base (pi-acp), no acp-bun payload;
        # VERSION label still after the binary COPY layers.
        control = text[text.rindex("AS control\n"):]
        self.assertNotIn("/opt/bridge/acp-bun", control)
        self.assertLess(control.index("COPY --from=build /out/bridge"),
                        control.index("org.opencontainers.image.version"))
        self.assertLess(control.index("RUN apk add"),
                        control.index("org.opencontainers.image.version"))


if __name__ == "__main__":
    unittest.main()
