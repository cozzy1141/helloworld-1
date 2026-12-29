#!/usr/bin/env python3
"""colab-close-ensure 红测（冻结 Then，离线）。

场景表（规格 colab-close-20261229.md）：
- Given rotation.json 缺失/损坏/无 enabled 键（desired 未显式开启）
  When ensure tick
  Then desired=0 止血：不发起新认领（starts 冻结）、tick 返回 0。
- Given enabled=false（冷备） Then 同上不认领。
- Given enabled=true（回滚开关显式打开） Then 恢复认领（回滚路径保留）。
- Given 非布尔 enabled Then fail-closed 不认领。
手动 ensure 入口不在本测范围（保留不变）。
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import admin_pools as pools  # noqa: E402
import claim  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402


class FakeLeaseManager:
    def __init__(self):
        self.ensure_calls: list[str] = []
        self.rotation_managed = True

    def ensure(self, account, *, ttl_s=None, async_=True):
        self.ensure_calls.append(account)
        return {"id": f"lease-{account}", "account": account, "status": "active"}, True

    def list(self):
        return []

    def holding_slugs(self):
        return set()


class ColabCloseEnsureTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.cfg_path = self.base / "rotation.json"
        vault = cred.Vault.init(path=self.base / "vault.json", key_path=self.base / "master.key")
        store = sch.StateStore(self.base / "state.json")
        store.upsert(sch.Account(slug="primary", email="p@x"))
        self.mgr = FakeLeaseManager()
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.base / "audit.jsonl"
        self.app = aa.App(
            vault=vault, store=store,
            uploads=upload_store.UploadStore(self.base / "uploads"),
            claim_store=claim.NonceStore(self.base / "nonces.json"),
            cpu_work_root=self.base / "work",
            lease_manager=self.mgr, ensure_leases=["primary"], ensure_interval_s=5.0,
            rotation_config_path=self.cfg_path,
            pools_paths=pools.PoolPaths(
                kaggle_state_file=str(self.base / "kaggle.json"),
                modelscope_state_file=str(self.base / "modelscope.json"),
                kaggle_budget_file=str(self.base / "kaggle-budget.json"),
                modelscope_budget_file=str(self.base / "modelscope-budget.json"),
                survival_state_file=str(self.base / "survival.json"),
                kaggle_accounts_file=str(self.base / "kaggle-accounts.json"),
                modelscope_sites_file=str(self.base / "modelscope-sites.json"),
                sentinel_marker_file=str(self.base / "sentinel.json"),
                survival_log_file=str(self.base / "survival.jsonl"),
                provider_status_dir=str(self.base / "provider-status"),
            ),
            log_dir=self.base / "logs",
        )

    def tearDown(self):
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def assert_no_claim(self):
        with self.assertLogs(aa.LOG, level="INFO"):
            self.assertEqual(self.app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])

    def test_missing_config_file_desired_zero(self):
        self.assertFalse(self.cfg_path.exists())
        self.assert_no_claim()

    def test_missing_enabled_field_desired_zero(self):
        self.cfg_path.write_text(json.dumps({"accounts": {"primary": {"port": 8664}}}))
        self.assert_no_claim()

    def test_corrupt_config_desired_zero(self):
        self.cfg_path.write_text("{not json")
        self.assert_no_claim()

    def test_enabled_false_cold_standby(self):
        self.cfg_path.write_text(json.dumps({"enabled": False}))
        self.assert_no_claim()

    def test_non_bool_enabled_fail_closed(self):
        self.cfg_path.write_text(json.dumps({"enabled": "true"}))
        self.assert_no_claim()

    def test_enabled_true_rollback_claims(self):
        self.cfg_path.write_text(json.dumps({"enabled": True}))
        self.assertEqual(self.app._ensure_tick(), 1)
        self.assertEqual(self.mgr.ensure_calls, ["primary"])


if __name__ == "__main__":
    unittest.main()
