#!/usr/bin/env python3
"""COLAB-VAULT-MIRROR-R4: mirror fail-open acceptance (fail-first).

Reproduces the 01:36 failure mode: rclone/Drive unreachable raised out of
vault_backup.backup / drive_scheduler.sync_once, so the backup cron/lease loop
was blocked (rc=3) instead of degrading to a visible degraded state.

All clocks/sleeps are injected; no real sleep, no network.
"""

from __future__ import annotations

import errno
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

import cred  # noqa: E402
import disk_guard  # noqa: E402
import drive_scheduler as ds  # noqa: E402
import vault_backup  # noqa: E402


class FakeRclone:
    """Minimal rclone with an injectable mirror outage."""

    _VALUE_FLAGS = {
        "--config",
        "--log-level",
        "--retries",
        "--low-level-retries",
        "--timeout",
        "--contimeout",
    }

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.calls: list[list[str]] = []
        self.fail = False
        self.fail_stderr = "503 Service Unavailable"

    def _parse(self, argv: list[str]) -> tuple[str, list[str]]:
        i = 1
        while i < len(argv):
            if argv[i] in self._VALUE_FLAGS:
                i += 2
            elif argv[i].startswith("-"):
                i += 1
            else:
                return argv[i], argv[i + 1 :]
        raise AssertionError(f"no command in {argv}")

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        if self.fail:
            return subprocess.CompletedProcess(argv, 1, "", self.fail_stderr)
        cmd, rest = self._parse(argv)
        positional = [a for a in rest if not a.startswith("-")]
        if cmd == "copyto":
            src, dst = positional[0], positional[-1]
            if ":" in src and not Path(src).exists():
                data = self.files.get(src)
                if data is None:
                    return subprocess.CompletedProcess(argv, 1, "", "not found")
                Path(dst).write_bytes(data)
            else:
                self.files[dst] = Path(src).read_bytes()
            return subprocess.CompletedProcess(argv, 0, "", "")
        if cmd == "lsjson":
            data = self.files.get(positional[0])
            if data is None:
                return subprocess.CompletedProcess(argv, 1, "", "not found")
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"Size": len(data), "ModTime": "2026-12-24T00:00:00Z"}), ""
            )
        if cmd == "delete":
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected command {cmd}")


class MirrorFailOpenTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._saved = {
            k: os.environ.pop(k, None)
            for k in (
                "COLAB_LAB_CONFIG",
                "COLAB_LAB_STATE",
                "RCLONE_CONFIG",
                "COLAB_LAB_BACKUP_REMOTE",
            )
        }
        os.environ["COLAB_LAB_CONFIG"] = str(self.base / "cfg")
        os.environ["COLAB_LAB_STATE"] = str(self.base / "state")
        (self.base / "state").mkdir()
        self.vault_path = self.base / "vault.json"
        self.key_path = self.base / "master.key"
        self.config = self.base / "rclone.conf"
        self.config.write_text("[fake]\ntype = drive\n")
        os.chmod(self.config, 0o600)
        self.backup_state = self.base / "vault-backup.json"
        self.sync_state = self.base / "drive-sync.json"
        self.cache_file = self.base / "index.json"
        self.v = cred.Vault.init(self.vault_path, self.key_path)
        self.v.put("colab/account/a", {"token": "t"})
        self.fake = FakeRclone()
        self.sleeps: list[float] = []

    def tearDown(self) -> None:
        self._tmp.cleanup()
        for k, val in self._saved.items():
            if val is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = val

    def _sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)

    def _backup(self, **kw):
        kw.setdefault("remote", "fake:vault")
        kw.setdefault("config", str(self.config))
        kw.setdefault("state_file", self.backup_state)
        kw.setdefault("runner", self.fake)
        kw.setdefault("sleep", self._sleep)
        return vault_backup.backup(self.vault_path, **kw)

    def _sync(self, trigger="t5", **kw):
        kw.setdefault("vault_path", self.vault_path)
        kw.setdefault("backup_remote", "fake:vault")
        kw.setdefault("data_remote", "fake:data")
        kw.setdefault("config_path", str(self.config))
        kw.setdefault("rclone_bin", "rclone")
        kw.setdefault("runner", self.fake)
        kw.setdefault("state_path", self.sync_state)
        kw.setdefault("cache_path", self.cache_file)
        kw.setdefault("sleep", self._sleep)
        return ds.sync_once(trigger=trigger, **kw)

    # —— FAIL_TO_PASS 1: transient mirror outage degrades, does not raise ——

    def test_backup_transient_mirror_unreachable_degrades_fail_open(self):
        self.fake.fail = True
        self.fake.fail_stderr = "503 Service Unavailable: connection reset"
        res = self._backup()
        self.assertTrue(res["degraded"])
        self.assertTrue(res["fail_open"])
        self.assertEqual(res["status"], "degraded")
        self.assertEqual(res["error_class"], "transient")
        self.assertGreaterEqual(res["attempts"], 2, "transient should retry")
        self.assertLessEqual(res["attempts"], 1 + vault_backup.MIRROR_MAX_RETRIES)
        self.assertTrue(self.sleeps, "bounded backoff should have been used")
        self.assertTrue(all(0 < s <= vault_backup.MIRROR_RETRY_MAX_S for s in self.sleeps))
        self.assertLessEqual(len(self.fake.calls), 4 * (1 + vault_backup.MIRROR_MAX_RETRIES))
        state = json.loads(self.backup_state.read_text())
        self.assertTrue(state["degraded"])
        self.assertEqual(state["result"], "degraded")
        self.assertEqual(state["error_class"], "transient")
        self.assertTrue(state["last_error"])
        self.assertGreaterEqual(state["consecutive_failures"], 1)
        self.assertGreater(state["next_retry_at"], 0)
        self.assertFalse(state.get("alert"))

    # —— FAIL_TO_PASS 2: permanent mirror error is single-attempt + alert ——

    def test_backup_permanent_mirror_error_single_attempt_no_tight_retry(self):
        self.fake.fail = True
        self.fake.fail_stderr = "403 Forbidden: token expired"
        res = self._backup()
        self.assertTrue(res["degraded"])
        self.assertEqual(res["status"], "degraded")
        self.assertEqual(res["error_class"], "permanent")
        self.assertEqual(res["attempts"], 1)
        self.assertEqual(self.sleeps, [])
        self.assertTrue(res["alert"])
        state = json.loads(self.backup_state.read_text())
        self.assertTrue(state["degraded"])
        self.assertEqual(state["error_class"], "permanent")
        self.assertTrue(state["alert"])
        self.assertEqual(state["next_retry_at"], 0)

    # —— FAIL_TO_PASS 3: sync_once fail-open + visible state + bounded retry ——

    def test_sync_once_mirror_unreachable_degrades_fail_open_and_state_visible(self):
        self.fake.fail = True
        self.fake.fail_stderr = "503 Service Unavailable"
        before = __import__("time").time()
        out = self._sync(trigger="t5")
        self.assertTrue(out["result"].get("degraded"))
        self.assertTrue(out["result"].get("fail_open"))
        self.assertEqual(out["result"].get("error_class"), "transient")
        state = json.loads(self.sync_state.read_text())
        self.assertTrue(state["degraded"])
        self.assertEqual(state["error_class"], "transient")
        self.assertTrue(state["last_error"])
        self.assertEqual(state["consecutive_failures"], 1)
        self.assertGreater(state["next_retry_at"], before)
        self.assertLessEqual(state["next_retry_at"], before + 3600 + 5)
        # t1 inside the backoff window skips without calling the mirror again.
        calls_before = len(self.fake.calls)
        out2 = self._sync(trigger="t1")
        self.assertEqual(out2["result"]["status"], "backoff")
        self.assertEqual(len(self.fake.calls), calls_before)
        # Recovery clears the degraded row.
        self.fake.fail = False
        out3 = self._sync(trigger="t5")
        self.assertEqual(out3["result"]["status"], "ok")
        state3 = json.loads(self.sync_state.read_text())
        self.assertFalse(state3.get("degraded"))
        self.assertEqual(state3["consecutive_failures"], 0)
        self.assertEqual(state3["result"], "ok")

    # —— FAIL_TO_PASS 4: CLI rc=0 (fail-open) on mirror outage ——

    def test_cli_returns_zero_when_mirror_degraded(self):
        script = self.base / "fake-rclone"
        script.write_text("#!/bin/sh\necho '503 Service Unavailable' >&2\nexit 1\n")
        os.chmod(script, 0o755)
        with mock.patch("time.sleep", lambda _s: None):
            rc_backup = vault_backup.main(
                [
                    "--vault",
                    str(self.vault_path),
                    "--remote",
                    "fake:vault",
                    "--config",
                    str(self.config),
                    "--state-file",
                    str(self.backup_state),
                    "--rclone",
                    str(script),
                    "backup",
                ]
            )
            rc_sync = ds.main(
                [
                    "--vault",
                    str(self.vault_path),
                    "--config",
                    str(self.config),
                    "--state-file",
                    str(self.sync_state),
                    "--cache-file",
                    str(self.cache_file),
                    "--backup-remote",
                    "fake:vault",
                    "--rclone",
                    str(script),
                    "once",
                    "--trigger",
                    "t5",
                ]
            )
        self.assertEqual(rc_backup, 0, "vault_backup CLI must fail-open (rc=0)")
        self.assertEqual(rc_sync, 0, "drive_scheduler CLI must fail-open (rc=0)")
        self.assertTrue(json.loads(self.backup_state.read_text())["degraded"])
        self.assertTrue(json.loads(self.sync_state.read_text())["degraded"])

    # —— state write ENOSPC must not turn a successful upload into failure ——

    def test_state_write_enospc_does_not_block_successful_backup(self):
        real_atomic = disk_guard.atomic_write_bytes

        def enospc(path, data, **kw):
            if Path(path) == self.backup_state:
                raise OSError(errno.ENOSPC, "No space left on device")
            return real_atomic(path, data, **kw)

        with mock.patch.object(disk_guard, "atomic_write_bytes", side_effect=enospc):
            res = self._backup()
        self.assertEqual(res["status"], "uploaded")
        self.assertFalse(self.backup_state.exists())
        self.assertTrue(self.sleeps, "ResilientStateWriter should back off, not raise")
        self.assertIn(self.fake.files["fake:vault/vault.json"], (self.vault_path.read_bytes(),))

    def test_backup_recovery_after_degraded_clears_state_on_unchanged(self):
        self.assertEqual(self._backup()["status"], "uploaded")
        self.fake.fail = True
        self.fake.fail_stderr = "503 Service Unavailable"
        degraded = self._backup()
        self.assertTrue(degraded["degraded"])
        self.assertTrue(json.loads(self.backup_state.read_text())["degraded"])
        self.fake.fail = False
        recovered = self._backup()
        self.assertEqual(recovered["status"], "unchanged")
        self.assertTrue(recovered["recovered"])
        state = json.loads(self.backup_state.read_text())
        self.assertFalse(state["degraded"])
        self.assertEqual(state["consecutive_failures"], 0)
        self.assertEqual(state["result"], "unchanged")

    # —— unified classifier contract ——

    def test_classify_error_single_place(self):
        self.assertEqual(
            vault_backup.classify_backup_error(
                vault_backup.MirrorTransientError("503 Service Unavailable")
            ),
            "transient",
        )
        self.assertEqual(
            vault_backup.classify_backup_error(
                vault_backup.MirrorPermanentError("403 Forbidden")
            ),
            "permanent",
        )
        self.assertEqual(
            vault_backup.classify_backup_error(OSError(errno.ENOSPC, "disk full")),
            "transient",
        )
        self.assertEqual(
            vault_backup.classify_backup_error(OSError(errno.ENOENT, "missing")),
            "permanent",
        )
        self.assertEqual(vault_backup.classify_backup_error(ValueError("bad arg")), "permanent")


if __name__ == "__main__":
    unittest.main(verbosity=2)
