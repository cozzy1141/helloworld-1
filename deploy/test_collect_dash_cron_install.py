#!/usr/bin/env python3
"""Regression tests for deploy/collect-dash-cron/install.sh.

Run: python3 deploy/test_collect_dash_cron_install.py
"""
import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALLER = ROOT / "deploy/collect-dash-cron/install.sh"
CRON = ROOT / "deploy/cron/bridge-collect-dash.cron"


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def schedule_lines(path):
    lines = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" in stripped.split(None, 1)[0]:
            continue
        lines.append(line)
    return lines


class CollectDashCronInstallTest(unittest.TestCase):
    def run_installer(self, *args):
        return subprocess.run(
            ["bash", str(INSTALLER), *map(str, args)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )

    def test_source_has_single_expected_schedule_line(self):
        lines = schedule_lines(CRON)
        self.assertEqual(len(lines), 1)
        self.assertIn("flock", lines[0])
        self.assertIn("docker exec bridge-dash", lines[0])
        self.assertIn("collect-dash -once", lines[0])

    def test_dry_run_is_write_free_and_previews_enable(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cron_dir = root / "etc/cron.d"
            log = root / "state/collect-dash.cron.log"
            proc = self.run_installer(
                "--enable", "--dry-run", "--cron-dir", cron_dir, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("[dry-run] would create:", proc.stdout)
            self.assertIn("collect-dash -once", proc.stdout)
            self.assertFalse(cron_dir.exists())
            self.assertFalse(log.exists())

    def test_enable_is_idempotent_and_disable_removes_only_managed_file(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cron_dir = root / "cron.d"
            log = root / "state/collect-dash.cron.log"
            cron_dir.mkdir()
            unrelated = cron_dir / "keep-me"
            unrelated.write_text("keep\n", encoding="utf-8")
            target = cron_dir / "bridge-collect-dash"

            for _ in range(2):
                proc = self.run_installer(
                    "--enable", "--cron-dir", cron_dir, "--log", log)
                self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(sha256(target), sha256(CRON))
            self.assertEqual(len(schedule_lines(target)), 1)
            self.assertTrue(log.exists())

            proc = self.run_installer(
                "--status", "--cron-dir", cron_dir, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("与仓库源一致", proc.stdout)

            # dry-run disable must not remove the installed file
            proc = self.run_installer(
                "--disable", "--dry-run", "--cron-dir", cron_dir, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(target.exists())
            self.assertIn("[dry-run] would remove:", proc.stdout)

            proc = self.run_installer(
                "--disable", "--cron-dir", cron_dir, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(target.exists())
            self.assertTrue(unrelated.exists())
            self.assertTrue(log.exists())

    def test_enable_overwrites_stale_duplicate_lines(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "tmp-crontab"
            target.write_text(
                (CRON.read_text(encoding="utf-8").splitlines()[-1] + "\n") * 2,
                encoding="utf-8",
            )
            proc = self.run_installer(
                "--enable", "--cron-dir", root, "--log", root / "state/log")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            target = root / "bridge-collect-dash"
            self.assertEqual(sha256(target), sha256(CRON))
            self.assertEqual(len(schedule_lines(target)), 1)

    def test_temp_crontab_file_two_installs_disable_and_uninstall(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cron_file = root / "crontab.tmp"
            log = root / "state/collect-dash.cron.log"
            sums = []
            for _ in range(2):
                proc = self.run_installer(
                    "--enable", "--cron-file", cron_file, "--log", log)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                sums.append(sha256(cron_file))
            self.assertEqual(sums[0], sums[1])
            self.assertEqual(sha256(cron_file), sha256(CRON))
            self.assertEqual(len(schedule_lines(cron_file)), 1)

            proc = self.run_installer(
                "--enable", "--dry-run", "--cron-file", cron_file, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("[dry-run] would unchanged:", proc.stdout)

            proc = self.run_installer(
                "--uninstall", "--cron-file", cron_file, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(cron_file.exists())
            self.assertTrue(log.exists())
            self.assertEqual(len(schedule_lines(log)), 0)

            # second uninstall is a harmless no-op
            proc = self.run_installer(
                "--disable", "--cron-file", cron_file, "--log", log)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("未安装", proc.stdout)


if __name__ == "__main__":
    unittest.main()
