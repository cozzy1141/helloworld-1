#!/usr/bin/python3
"""FAIL_TO_PASS/PASS_TO_PASS checks for the retention surface manifest.

The checker is read-only.  These tests prove the manifest names exactly the
five cron.d writers that deploy/retention-converge.sh retires, that every
entry carries watermark/exit/owner registration, and that no active
destructive --apply line is reintroduced by the manifest work.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHECKER = HERE / "retention-surface-check.py"
MANIFEST = HERE / "retention-surface-manifest.json"
CONVERGE = HERE / "retention-converge.sh"


def load_checker():
    spec = importlib.util.spec_from_file_location(
        "retention_surface_check", str(CHECKER))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class RetentionSurfaceManifestTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_checker()

    def test_checker_passes_on_repo_manifest(self):
        proc = subprocess.run(
            [sys.executable, str(CHECKER), "--json"],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        summary = json.loads(proc.stdout)
        self.assertEqual(summary["schema"],
                         "bridge-retention-surface-manifest/v1")
        self.assertEqual(summary["legacy_hand_crons"], 5)
        self.assertFalse(summary["changes_live_cron_behavior"])
        self.assertEqual(summary["result"], "PASS")

    def test_converge_list_is_exactly_five(self):
        names = self.mod.converge_cron_names(str(CONVERGE))
        self.assertEqual(len(names), 5)
        self.assertEqual(sorted(names), sorted(set(names)))

    def test_missing_manifest_is_fail_closed(self):
        with self.assertRaises(self.mod.CheckError):
            self.mod.check(str(HERE / "does-not-exist.json"),
                           str(HERE / "disk-retention-policy.json"),
                           str(CONVERGE))

    def test_exit_date_drift_is_rejected(self):
        manifest = json.loads(MANIFEST.read_text())
        manifest["exit"]["hard_date"] = "2099-01-01"
        with tempfile.NamedTemporaryFile(
                "w", suffix=".json", delete=False) as fh:
            json.dump(manifest, fh)
            tmp = fh.name
        try:
            with self.assertRaises(self.mod.CheckError):
                self.mod.check(tmp, str(HERE / "disk-retention-policy.json"),
                               str(CONVERGE))
        finally:
            os.unlink(tmp)

    def test_all_entries_register_owner_watermark_exit(self):
        manifest = json.loads(MANIFEST.read_text())
        self.assertEqual(len(manifest["legacy_hand_crons"]), 5)
        for entry in manifest["legacy_hand_crons"]:
            for key in ("owner", "watermark_role", "exit",
                        "control_plane_state"):
                self.assertTrue(entry[key], (entry["name"], key))
            self.assertFalse(entry["destructive_apply"], entry["name"])

    def test_no_active_destructive_apply_line(self):
        manifest = json.loads(MANIFEST.read_text())
        for entry in manifest["legacy_hand_crons"]:
            source = HERE.parent / entry["repo_source"]
            active = self.mod.active_schedule_lines(str(source))
            for line in active:
                self.assertNotIn("--apply", line, (entry["name"], line))


if __name__ == "__main__":
    unittest.main()
