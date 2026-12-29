#!/usr/bin/env python3
"""ensure 循环认 rotation.json enabled 开关的门控测试（离线）。

目标形态：
* ``enabled=false`` 时不发起新认领/补位，只记一条可观测日志（含抑制计数），
  不每 tick 刷屏；
* ``enabled=true`` 为回滚开关恢复认领；字段缺失/文件缺失/损坏默认 desired=0 不认领（colab-close-ensure 止血）；
* 配置热更新：改文件后下一轮生效，不需要重启进程。
"""

from __future__ import annotations

import json
import sys
import tempfile
import types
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
    """只实现 ensure 循环用到的面；ensure 记录调用并按需失败。"""

    def __init__(self):
        self.ensure_calls: list[str] = []
        self.fail_for: set[str] = set()
        self.rotation_managed = True

    def ensure(self, account: str, *, ttl_s: float | None = None, async_: bool = True):
        self.ensure_calls.append(account)
        if account in self.fail_for:
            raise RuntimeError("fake allocate failed")
        return {"id": f"lease-{account}", "account": account, "status": "active"}, True

    def list(self):
        return []

    def holding_slugs(self):
        return set()


class EnsureRotationGateTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.cfg_path = self.base / "rotation.json"
        self.vault = cred.Vault.init(
            path=self.base / "vault.json", key_path=self.base / "master.key"
        )
        self.store = sch.StateStore(self.base / "state.json")
        self.store.upsert(sch.Account(slug="primary", email="p@x"))
        self.mgr = FakeLeaseManager()
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.base / "audit.jsonl"
        self.app = aa.App(
            vault=self.vault,
            store=self.store,
            uploads=upload_store.UploadStore(self.base / "uploads"),
            claim_store=claim.NonceStore(self.base / "nonces.json"),
            cpu_work_root=self.base / "work",
            lease_manager=self.mgr,
            ensure_leases=["primary"],
            ensure_interval_s=5.0,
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

    # —— helpers ——

    def write_cfg(self, doc: dict) -> None:
        self.cfg_path.write_text(json.dumps(doc))

    def audit_events(self) -> list[dict]:
        if not aa.AUDIT_PATH.exists():
            return []
        return [
            json.loads(line)
            for line in aa.AUDIT_PATH.read_text().splitlines()
            if line.strip()
        ]

    def log_lines(self, records) -> list[str]:
        return [r.getMessage() for r in records]

    # —— enabled=false：抑制认领 + 一条日志 ——

    def test_disabled_suppresses_claims_and_logs_once(self):
        self.write_cfg({"enabled": False})
        with self.assertLogs(aa.LOG, level="INFO") as cm:
            for _ in range(5):
                self.assertEqual(self.app._ensure_tick(), 0)

        self.assertEqual(self.mgr.ensure_calls, [], "enabled=false 时不能发起新认领")
        paused = [m for m in self.log_lines(cm.records) if "ensure loop paused" in m]
        self.assertEqual(len(paused), 1, f"暂停日志应只出现一次，实际：{paused}")
        self.assertIn("primary", paused[0])
        self.assertEqual(
            [e["event"] for e in self.audit_events() if e["event"] == "lease_ensure_auto"],
            [],
            "暂停期间不能写 lease_ensure_auto 审计",
        )
        self.assertEqual(self.app._ensure_suppressed_ticks, 5)
        self.assertEqual(self.app._ensure_suppressed_claims, 5)

    # —— enabled=true 回滚认领 / 字段缺失 desired=0 ——

    def test_enabled_true_claims_and_audits(self):
        self.write_cfg({"enabled": True})
        self.assertEqual(self.app._ensure_tick(), 1)
        self.assertEqual(self.mgr.ensure_calls, ["primary"])
        auto = [e for e in self.audit_events() if e["event"] == "lease_ensure_auto"]
        self.assertEqual(len(auto), 1)
        self.assertEqual(auto[0]["account"], "primary")
        self.assertTrue(auto[0]["created"])

    def test_missing_enabled_field_desired_zero(self):
        self.write_cfg({"accounts": {"primary": {"port": 8664}}})
        with self.assertLogs(aa.LOG, level="INFO"):
            self.assertEqual(self.app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])

    def test_missing_config_file_desired_zero(self):
        self.assertFalse(self.cfg_path.exists())
        with self.assertLogs(aa.LOG, level="INFO"):
            self.assertEqual(self.app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])

    def test_corrupt_config_desired_zero(self):
        self.cfg_path.write_text("{not json")
        with self.assertLogs(aa.LOG, level="INFO"):
            self.assertEqual(self.app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])

    def test_non_bool_enabled_fails_closed_like_loader(self):
        # load_rotation_config 对非布尔 enabled 告警并按 false 处理；ensure 门控
        # 必须与控制器同语义，否则拼写错误会让代码层继续认领。
        self.write_cfg({"enabled": "false"})
        self.assertEqual(self.app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])

    # —— 热更新：翻转后下一轮生效 ——

    def test_hot_flip_applies_next_tick_and_reports_suppressed_counts(self):
        self.write_cfg({"enabled": False})
        with self.assertLogs(aa.LOG, level="INFO") as cm:
            self.assertEqual(self.app._ensure_tick(), 0)
            self.assertEqual(self.app._ensure_tick(), 0)
            self.assertEqual(self.mgr.ensure_calls, [])

            self.write_cfg({"enabled": True})
            self.assertEqual(self.app._ensure_tick(), 1, "改回 true 后下一轮应恢复补位")
            self.assertEqual(self.mgr.ensure_calls, ["primary"])

            resumed = [m for m in self.log_lines(cm.records) if "ensure loop resumed" in m]
            self.assertEqual(len(resumed), 1)
            self.assertIn("suppressed_ticks=2", resumed[0])
            self.assertIn("suppressed_claims=2", resumed[0])

            # 再关一次：重新进入暂停并能再次记日志（状态没有粘住）。
            self.write_cfg({"enabled": False})
            self.assertEqual(self.app._ensure_tick(), 0)
            self.assertEqual(self.mgr.ensure_calls, ["primary"])

        paused = [m for m in self.log_lines(cm.records) if "ensure loop paused" in m]
        self.assertEqual(len(paused), 2, "每次进入暂停各记一条，不随 tick 刷屏")
        self.assertEqual(self.app._ensure_suppressed_ticks, 1)
        self.assertEqual(self.app._ensure_suppressed_claims, 1)

    # —— 既有错误路径不受门控影响 ——

    def test_enabled_error_path_still_audited(self):
        self.write_cfg({"enabled": True})
        self.mgr.fail_for = {"primary"}
        with self.assertLogs(aa.LOG, level="WARNING"):
            self.assertEqual(self.app._ensure_tick(), 1)
        errors = [e for e in self.audit_events() if e["event"] == "lease_ensure_error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["account"], "primary")

    # —— 生产路径：未显式注入时复用控制器的 config_path ——

    def test_falls_back_to_rotation_controller_config_path(self):
        self.cfg_path.write_text(json.dumps({"enabled": False}))
        app = aa.App(
            vault=self.vault,
            store=self.store,
            uploads=upload_store.UploadStore(self.base / "uploads-2"),
            claim_store=claim.NonceStore(self.base / "nonces-2.json"),
            cpu_work_root=self.base / "work",
            lease_manager=self.mgr,
            ensure_leases=["primary"],
            ensure_interval_s=5.0,
            rotation_controller=types.SimpleNamespace(config_path=self.cfg_path),
            log_dir=self.base / "logs",
        )
        self.assertEqual(app._rotation_config_path(), self.cfg_path)
        self.assertEqual(app._ensure_tick(), 0)
        self.assertEqual(self.mgr.ensure_calls, [])


    def test_ensure_thread_needed_for_refresh_even_without_ensure_accounts(self):
        # 即使没配 --ensure-lease，只要 manager 有 refresh_active_leases，
        # 也必须启动后台 ensure 循环，否则 existing-lease cred refresh 永不触发。
        with_refresh = types.SimpleNamespace(
            ensure_leases=[],
            leases=types.SimpleNamespace(refresh_active_leases=lambda: []),
        )
        self.assertTrue(aa.App._needs_lease_ensure_thread(with_refresh))
        no_refresh = types.SimpleNamespace(ensure_leases=[], leases=object())
        self.assertFalse(aa.App._needs_lease_ensure_thread(no_refresh))
        ensure_only = types.SimpleNamespace(ensure_leases=["primary"], leases=object())
        self.assertTrue(aa.App._needs_lease_ensure_thread(ensure_only))


if __name__ == "__main__":
    unittest.main()
