#!/usr/bin/env python3
"""Self-check tests for deploy/deploy-bridge.py (Task 4 formal deploy script).

Run: python3 deploy/test_deploy_bridge_script.py
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "deploy" / "deploy-bridge.py"
SHA = "abcdef1234567890abcdef1234567890abcdef12"


def make_spec(path: Path, names: list[str], profiles: dict[str, list[str]] | None = None) -> None:
    services = {}
    for i, name in enumerate(names):
        services[name] = {
            "service": name,
            "container_name": f"bridge-{name}",
            "profiles": (profiles or {}).get(name, []),
        }
    doc = {
        "schema": 1,
        "default_order": [n for n in names if not (profiles or {}).get(n)],
        "services": services,
        "order": list(names),
    }
    path.write_text(json.dumps(doc), encoding="utf-8")


def run_script(*args: str):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        capture_output=True, text=True, timeout=30,
    )


class DeployBridgeScriptTest(unittest.TestCase):
    def test_real_repo_dry_run_owner_create_missing_and_self_check(self):
        with tempfile.TemporaryDirectory(prefix="deploy-bridge-dry-") as td:
            point = Path(td) / "rollback-point.json"
            proc = run_script(
                "--target-sha", SHA,
                "--dry-run",
                "--rollback-point", str(point),
                "--existing-containers", "bridge-relay,bridge-dash",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            plan = json.loads(proc.stdout)
            self.assertTrue(plan["dry_run"])
            self.assertEqual(plan["target_sha"], SHA)
            self.assertEqual(plan["image_tag"], "sha-abcdef1")
            self.assertEqual(plan["image_ref"], "bridge-control:sha-abcdef1")
            self.assertEqual(plan["spec"]["default_order_count"], 10)
            self.assertEqual(plan["spec"]["desired_count"], 10)
            self.assertEqual(plan["spec"]["services_count"], 13)
            self.assertEqual(plan["spec"]["allowed_counts"], [10, 11])
            self.assertIn("laneq", plan["spec"]["known_profiles"])
            self.assertTrue(plan["owner"]["create_missing"])
            self.assertEqual(plan["owner"]["action"], "create-if-missing")
            self.assertIn("bridge-reconciler-owner", plan["create_missing_containers"])
            self.assertFalse(point.exists(), "dry-run must not write rollback point")

            # If the owner container already exists, the plan keeps it.
            all_names = [s["container_name"] for s in plan["services"]]
            proc = run_script(
                "--target-sha", SHA, "--dry-run",
                "--existing-containers", ",".join(all_names),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            plan2 = json.loads(proc.stdout)
            self.assertFalse(plan2["owner"]["create_missing"])
            self.assertEqual(plan2["owner"]["action"], "keep-existing")
            self.assertEqual(plan2["create_missing_containers"], [])

    def test_spec_tolerance_accepts_ten_and_eleven_not_rc4(self):
        with tempfile.TemporaryDirectory(prefix="deploy-bridge-spec-") as td:
            tmp = Path(td)
            names10 = [f"svc{i}" for i in range(9)] + ["reconciler-owner"]
            names11 = [f"svc{i}" for i in range(10)] + ["reconciler-owner"]
            names9 = [f"svc{i}" for i in range(8)] + ["reconciler-owner"]
            compose = tmp / "compose.yml"
            compose.write_text("services: {}\n", encoding="utf-8")
            for count, names, expect_rc in ((10, names10, 0), (11, names11, 0), (9, names9, 2)):
                spec = tmp / f"spec{count}.json"
                make_spec(spec, names)
                proc = run_script(
                    "--target-sha", SHA, "--dry-run",
                    "--repo-root", str(tmp),
                    "--spec", str(spec),
                    "--compose", str(compose),
                    "--env-file", str(tmp / "control.env"),
                    "--existing-containers", "",
                )
                self.assertEqual(proc.returncode, expect_rc, f"count={count}: {proc.stdout} {proc.stderr}")
                if expect_rc == 0:
                    plan = json.loads(proc.stdout)
                    self.assertEqual(plan["spec"]["desired_count"], count)
                else:
                    self.assertNotEqual(proc.returncode, 4)
                    self.assertIn("outside tolerance [10, 11]", proc.stderr)

    def test_laneq_profile_adds_eleventh_service(self):
        with tempfile.TemporaryDirectory(prefix="deploy-bridge-profile-") as td:
            point = Path(td) / "rollback.json"
            proc = run_script(
                "--target-sha", SHA, "--dry-run",
                "--include-profile", "laneq",
                "--rollback-point", str(point),
                "--existing-containers", "",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            plan = json.loads(proc.stdout)
            self.assertEqual(plan["spec"]["desired_count"], 11)
            self.assertIn("laneq-owner", [s["service"] for s in plan["services"]])
            self.assertFalse(point.exists())

    def test_rollback_point_parameter_written_by_dry_roundtrip(self):
        with tempfile.TemporaryDirectory(prefix="deploy-bridge-rb-") as td:
            tmp = Path(td)
            point = tmp / "rollback.json"
            point.write_text(json.dumps({
                "schema": 1, "target_sha": SHA, "image_tag": "sha-abcdef1",
                "image_ref": "bridge-control:sha-abcdef1",
                "previous_image_ref": "bridge-control:sha-old0000",
                "services": ["relay", "reconciler-owner"],
            }), encoding="utf-8")
            proc = run_script(
                "--rollback-from", str(point), "--dry-run",
                "--existing-containers", "",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            plan = json.loads(proc.stdout)
            self.assertEqual(plan["action"], "rollback")
            self.assertEqual(plan["rollback_image_ref"], "bridge-control:sha-old0000")
            self.assertEqual(plan["image_ref"], "bridge-control:sha-old0000")

    def test_invalid_target_sha_is_precondition_error(self):
        proc = run_script("--target-sha", "xyz", "--dry-run")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("7-40 hex", proc.stderr)

    def test_no_rc4_path_in_script(self):
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("return 4", text)
        self.assertIn("DEFAULT_ALLOWED_COUNTS = \"10,11\"", text)
        self.assertIn("create_missing_containers", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
