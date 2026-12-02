#!/usr/bin/env python3
"""config：类型/范围校验 + 命名访问器 + SETTINGS 注册表。"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import config  # noqa: E402


class EnvHelpersTest(unittest.TestCase):
    def test_int_default_and_value(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(config.env_int("X_TEST_INT", 7), 7)
        with mock.patch.dict(os.environ, {"X_TEST_INT": "42"}):
            self.assertEqual(config.env_int("X_TEST_INT", 7), 42)
        with mock.patch.dict(os.environ, {"X_TEST_INT": ""}):
            self.assertEqual(config.env_int("X_TEST_INT", 7), 7)

    def test_int_invalid_and_range(self):
        with mock.patch.dict(os.environ, {"X_TEST_INT": "abc"}):
            with self.assertRaisesRegex(ValueError, "X_TEST_INT 必须是整数"):
                config.env_int("X_TEST_INT", 7)
        with mock.patch.dict(os.environ, {"X_TEST_INT": "0"}):
            with self.assertRaisesRegex(ValueError, "不能小于 1"):
                config.env_int("X_TEST_INT", 7, min=1)
        with mock.patch.dict(os.environ, {"X_TEST_INT": "99"}):
            with self.assertRaisesRegex(ValueError, "不能大于 10"):
                config.env_int("X_TEST_INT", 7, max=10)

    def test_float(self):
        with mock.patch.dict(os.environ, {"X_TEST_F": "1.5"}):
            self.assertEqual(config.env_float("X_TEST_F", 60.0), 1.5)
        with mock.patch.dict(os.environ, {"X_TEST_F": "nope"}):
            with self.assertRaisesRegex(ValueError, "必须是数字"):
                config.env_float("X_TEST_F", 60.0)
        with mock.patch.dict(os.environ, {"X_TEST_F": "0.5"}):
            with self.assertRaises(ValueError):
                config.env_float("X_TEST_F", 60.0, min=1.0)

    def test_bool(self):
        for raw, want in (
            ("1", True),
            ("true", True),
            ("yes", True),
            ("on", True),
            ("0", False),
            ("false", False),
            ("no", False),
            ("off", False),
            ("", False),
        ):
            with mock.patch.dict(os.environ, {"X_TEST_B": raw}):
                self.assertIs(config.env_bool("X_TEST_B"), want, raw)
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(config.env_bool("X_TEST_B"))
            self.assertIs(config.env_bool("X_TEST_B", True), True)

    def test_str_and_path(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(config.env_str("X_TEST_S"))
            self.assertEqual(config.env_str("X_TEST_S", "d"), "d")
            self.assertEqual(config.env_path("X_TEST_P", Path("/d")), Path("/d"))
        with mock.patch.dict(os.environ, {"X_TEST_S": "", "X_TEST_P": "~/x"}):
            self.assertEqual(config.env_str("X_TEST_S", "d"), "d")
            self.assertEqual(config.env_path("X_TEST_P", Path("/d")), Path.home() / "x")


class NamedAccessorsTest(unittest.TestCase):
    def test_defaults_with_clean_env(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(config.config_dir(), Path.home() / ".config" / "colab-lab")
            self.assertEqual(config.state_dir(), Path.home() / ".local" / "state" / "colab-lab")
            self.assertIsNone(config.log_dir())
            self.assertIsNone(config.log_level_name())
            self.assertEqual(config.log_max_bytes(), 10 * 1024**2)
            self.assertEqual(config.log_backups(), 10)
            self.assertIsNone(config.log_console())
            self.assertEqual(config.lease_session_mem_mb(), 300)
            self.assertEqual(config.lease_suspend_ttl(), "2h")
            self.assertIsNone(config.admin_password())
            self.assertIsNone(config.colab_token())
            self.assertEqual(config.backup_remote(), "colab-lab-backup:vault")
            self.assertEqual(config.rclone_bin(), "rclone")
            self.assertIsNone(config.data_dir())
            self.assertEqual(config.data_remote(), "gdrive:colab-lab-data")
            self.assertEqual(config.probe_interval_s(), 60.0)
            self.assertEqual(config.probe_fail_limit(), 4)
            self.assertEqual(config.probe_degraded_at(), 2)
            self.assertEqual(config.probe_timeout_s(), 30)

    def test_overrides(self):
        env = {
            "COLAB_LAB_CONFIG": "/tmp/cfg",
            "COLAB_LAB_STATE": "/tmp/st",
            "COLAB_LAB_LOG_DIR": "~/logs",
            "COLAB_LAB_LOG_LEVEL": "debug",
            "COLAB_LEASE_SESSION_MEM_MB": "512",
            "COLAB_LEASE_SUSPEND_TTL": "45m",
            "COLAB_LEASE_PROBE_INTERVAL_S": "5",
            "COLAB_LEASE_PROBE_FAIL_LIMIT": "2",
            "COLAB_LEASE_PROBE_DEGRADED_AT": "1",
            "COLAB_LEASE_PROBE_TIMEOUT_S": "10",
        }
        with mock.patch.dict(os.environ, env):
            self.assertEqual(config.config_dir(), Path("/tmp/cfg"))
            self.assertEqual(config.state_dir(), Path("/tmp/st"))
            self.assertEqual(config.log_dir(), Path.home() / "logs")
            self.assertEqual(config.log_level_name(), "DEBUG")
            self.assertEqual(config.lease_session_mem_mb(), 512)
            self.assertEqual(config.lease_suspend_ttl(), "45m")
            self.assertEqual(config.probe_interval_s(), 5.0)
            self.assertEqual(config.probe_fail_limit(), 2)
            self.assertEqual(config.probe_degraded_at(), 1)
            self.assertEqual(config.probe_timeout_s(), 10)

    def test_invalid_probe_value_raises(self):
        with mock.patch.dict(os.environ, {"COLAB_LEASE_PROBE_FAIL_LIMIT": "x"}):
            with self.assertRaises(ValueError):
                config.probe_fail_limit()
        with mock.patch.dict(os.environ, {"COLAB_LEASE_SESSION_MEM_MB": "0"}):
            with self.assertRaises(ValueError):
                config.lease_session_mem_mb()


class SettingsRegistryTest(unittest.TestCase):
    def test_registry_well_formed(self):
        names = [row[0] for row in config.SETTINGS]
        self.assertEqual(len(names), len(set(names)), "SETTINGS 变量名不能重复")
        for row in config.SETTINGS:
            self.assertEqual(len(row), 5, row)
            self.assertIn(row[1], ("path", "str", "int", "float", "bool"), row)
            self.assertTrue(
                row[0] in ("COLAB_TOKEN", "RCLONE_BIN")
                or row[0].startswith(("COLAB_LAB_", "COLAB_LEASE_", "ADMIN_")),
                row,
            )
            self.assertTrue(row[3], row)  # 说明不能为空

    def test_probe_defaults_match_registry(self):
        # SETTINGS 里的默认值字符串必须和访问器的默认值一致，避免两处漂移。
        by_name = {row[0]: row[2] for row in config.SETTINGS}
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                str(config.probe_interval_s()), by_name["COLAB_LEASE_PROBE_INTERVAL_S"]
            )
            self.assertEqual(
                str(config.probe_fail_limit()), by_name["COLAB_LEASE_PROBE_FAIL_LIMIT"]
            )
            self.assertEqual(
                str(config.probe_degraded_at()), by_name["COLAB_LEASE_PROBE_DEGRADED_AT"]
            )
            self.assertEqual(str(config.probe_timeout_s()), by_name["COLAB_LEASE_PROBE_TIMEOUT_S"])
            self.assertEqual(
                str(config.lease_session_mem_mb()), by_name["COLAB_LEASE_SESSION_MEM_MB"]
            )
            self.assertEqual(
                str(config.lease_suspend_ttl()), by_name["COLAB_LEASE_SUSPEND_TTL"]
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
