#!/usr/bin/env python3
"""Executor telemetry JSONL size/age rotation + retention + consumer compat.

Covers PLAN §3 disk root-cause: executor-telemetry.jsonl producer grows without
bound. Rotation must be configurable (env/args), atomic rename, bounded by
retention, and consumer load/show must still see the recent window across
backups instead of losing data at rotation boundaries.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_telemetry as et  # noqa: E402

T0 = 1_800_000_000.0


def _record(seq: int, *, observed_at: float = T0, pad: str = "") -> dict:
    snap = et.parse_health_telemetry(
        "colab-a",
        {
            "telemetry": {
                "captured_at_ms": int(observed_at * 1000) - 500,
                "source": "measured",
                "mem_total_mb": 2048,
                "mem_avail_mb": 1024,
                "load1": 0.1,
                "acp_sessions": seq % 4,
            }
        },
    )
    rec = et.build_record(
        "colab-a",
        snap,
        observed_at=observed_at,
        lease={"activated_at": int(T0) - 100, "reclaimed_at": 0,
               "reclaim_reason": "", "alive_s": 100},
        overflow={"active": False, "count": seq},
    )
    if pad:
        rec["pad"] = pad
    return rec


class TelemetryRotationTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = self.base / et.STORE_FILENAME

    def tearDown(self):
        self._tmp.cleanup()

    def test_over_limit_store_rotates_and_consumer_keeps_recent_window(self):
        # Pre-existing over-limit file written without rotation (raw producer).
        old_rows = [_record(i, observed_at=T0 + i, pad="x" * 220) for i in range(30)]
        old_text = "".join(json.dumps(r, sort_keys=True) + "\n" for r in old_rows)
        self.store.write_text(old_text, encoding="utf-8")
        self.assertGreater(self.store.stat().st_size, 2048)

        new_rec = _record(999, observed_at=T0 + 100)
        with mock.patch.dict(os.environ, {
            et.ENV_MAX_BYTES: "2048",
            et.ENV_MAX_BACKUPS: "2",
            et.ENV_MAX_AGE_S: "0",
        }):
            et.append_record(new_rec, self.store, now=T0 + 100)

        backup = self.store.with_name(self.store.name + ".1")
        self.assertTrue(backup.is_file(), "rotation must create .1 backup")
        self.assertEqual(backup.read_text(encoding="utf-8"), old_text)
        self.assertLessEqual(self.store.stat().st_size, 2048)
        self.assertNotIn('"pad": "xxxxxxxx', self.store.read_text(encoding="utf-8"))

        # Consumer sees recent window across backup + active file, newest last.
        rows = et.load_records(self.store)
        self.assertGreaterEqual(len(rows), 2)
        self.assertEqual(rows[-1]["overflow"]["count"], 999)
        self.assertTrue(all(r["backend"] == "colab-a" for r in rows))

        # More writes keep the active file bounded and retention prunes old files.
        with mock.patch.dict(os.environ, {
            et.ENV_MAX_BYTES: "2048",
            et.ENV_MAX_BACKUPS: "2",
            et.ENV_MAX_AGE_S: "0",
        }):
            for i in range(1000, 1060):
                et.append_record(
                    _record(i, observed_at=T0 + i, pad="y" * 220),
                    self.store,
                    now=T0 + i,
                )
        self.assertLessEqual(self.store.stat().st_size, 2048)
        self.assertTrue(self.store.with_name(self.store.name + ".1").is_file())
        self.assertTrue(self.store.with_name(self.store.name + ".2").is_file())
        self.assertFalse(self.store.with_name(self.store.name + ".3").exists())
        rows = et.load_records(self.store)
        self.assertEqual(rows[-1]["overflow"]["count"], 1059)
        observed = [r["observed_at_ms"] for r in rows]
        self.assertEqual(observed, sorted(observed), "consumer order oldest->newest")

    def test_age_rotation_uses_oldest_record_even_when_mtime_is_fresh(self):
        old = _record(1, observed_at=T0)
        self.store.write_text(json.dumps(old, sort_keys=True) + "\n", encoding="utf-8")
        fresh = _record(2, observed_at=T0 + 7200)
        et.append_record(
            fresh,
            self.store,
            max_bytes=10 * 1024**2,
            max_backups=3,
            max_age_s=3600,
            now=T0 + 7200,
        )
        backup = self.store.with_name(self.store.name + ".1")
        self.assertTrue(backup.is_file(), "age rotation must archive old file")
        self.assertIn('"count": 1', backup.read_text(encoding="utf-8"))
        rows = et.load_records(self.store)
        self.assertEqual([r["overflow"]["count"] for r in rows], [1, 2])

    def test_rotation_is_atomic_and_retention_bounded(self):
        # Repeated rotations must shift backups via rename, never truncating old
        # active content, and prune beyond max_backups.
        for i in range(5):
            et.append_record(
                _record(i, observed_at=T0 + i, pad="z" * 300),
                self.store,
                max_bytes=800,
                max_backups=2,
                max_age_s=0,
                now=T0 + i,
            )
            active = self.store.read_text(encoding="utf-8")
            self.assertIn(f'"count": {i}', active)
            self.assertLessEqual(self.store.stat().st_size, 800)
        self.assertTrue(self.store.with_name(self.store.name + ".1").is_file())
        self.assertTrue(self.store.with_name(self.store.name + ".2").is_file())
        self.assertFalse(self.store.with_name(self.store.name + ".3").exists())
        leftovers = [p.name for p in self.base.iterdir() if p.name not in {
            self.store.name, self.store.name + ".1", self.store.name + ".2",
        }]
        self.assertEqual(leftovers, [], "atomic rename leaves no temp files")

    def test_cli_env_rotation_and_show_validate_read_backups(self):
        env = dict(os.environ)
        env[et.ENV_MAX_BYTES] = "700"
        env[et.ENV_MAX_BACKUPS] = "2"
        env[et.ENV_MAX_AGE_S] = "0"
        health = self.base / "health.json"
        health.write_text(json.dumps({
            "name": "colab-a",
            "telemetry": {
                "captured_at_ms": int(T0 * 1000),
                "source": "measured", "mem_total_mb": 2048,
                "mem_avail_mb": 1024, "load1": 0.1, "acp_sessions": 1,
            },
        }), encoding="utf-8")
        for i in range(12):
            p = subprocess.run(
                [
                    sys.executable, str(ROOT / "harness" / "executor_telemetry.py"),
                    "--store-path", str(self.store), "emit", "--backend", "colab-a",
                    "--health-file", str(health), "--now", str(T0 + i),
                ],
                capture_output=True, text=True, env=env,
            )
            self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(self.store.with_name(self.store.name + ".1").is_file())
        self.assertLessEqual(self.store.stat().st_size, 700)
        self.assertFalse(self.store.with_name(self.store.name + ".3").exists())
        shown = subprocess.run(
            [
                sys.executable, str(ROOT / "harness" / "executor_telemetry.py"),
                "--store-path", str(self.store), "show",
            ],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(shown.returncode, 0, shown.stderr)
        out = json.loads(shown.stdout)
        self.assertGreaterEqual(out["count"], 1)
        self.assertEqual(
            out["records"][-1]["observed_at_ms"], int((T0 + 11) * 1000)
        )
        validated = subprocess.run(
            [
                sys.executable, str(ROOT / "harness" / "executor_telemetry.py"),
                "--store-path", str(self.store), "validate",
            ],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(validated.returncode, 0, validated.stderr)
        self.assertTrue(json.loads(validated.stdout)["valid"])


if __name__ == "__main__":
    unittest.main()
