#!/usr/bin/env python3
"""Colab provider-status 产出端回归（COLAB-PROVIDER-STATUS-0042）。

背景：2026-12-15 控制面 provider-status 目录只有 kaggle.json 与过期
modelscope.json、没有 colab.json，bridge dash 概览 Colab 恒 0/X、会话恒 0。
审计结论：产出端早已存在（executor_lease._publish 内联发布），但四处与
kaggle 不一致——落点在 state_file 同级 legacy 目录而非 canonical 状态
目录、sessions.active 硬编码 0、health_ok 合成口径、写失败静默且无周期
心跳。本文件锁定修复后的产出端口径：

1. active 租约的 sessions/max/health 取执行端 /v1/health 真实值，
   与 kaggle 同格式（remaining_s 显式、instance_id 追踪键）；
2. health_ok 三态（非 active 未知、draining False、面不可达 False），
   serve 面未接线时才回退合成口径；
3. 空池/state_file 为空也写新鲜 colab.json，周期入口节流可控；
4. canonical + legacy 双写、env 覆盖最高优先；
5. 写失败不静默（_provider_status_last_error + warning），原子写无残留。
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import rotation_controller as rc  # noqa: E402
import scheduler as sch  # noqa: E402

T0 = 1_800_000_000.0


def _lease_row(**overrides):
    row = {
        "id": "lease-1",
        "name": "colab-a",
        "account": "acct1",
        "status": el.LEASE_ACTIVE,
        "accelerator": "GPU",
        "role": "active",
        "degraded": False,
        "draining": False,
        "probe_failures": 0,
        "endpoint": "m-test",
        "expires_at": int(T0) + 1800,
        "started": int(T0) - 600,
        "activated_at": int(T0) - 300,
        "created": T0 - 600,
        "updated": int(T0) - 10,
    }
    row.update(overrides)
    return row


class ColabProviderStatusPublishTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.clock = [T0]
        self.store = sch.StateStore(self.base / "state.json")
        self.ps_dir = self.base / "provider-status"

    def tearDown(self):
        self._tmp.cleanup()

    def _manager(self, *, serve_health=None, **cfg_overrides):
        cfg_kwargs = {
            "state_file": "",
            "provider_status_dir": str(self.ps_dir),
            "max_sessions": 2,
            "provider_status_probe_ttl_s": 30.0,
            "provider_status_periodic_interval_s": 20.0,
        }
        cfg_kwargs.update(cfg_overrides)
        return el.LeaseManager(
            self.store,
            token_for=lambda slug: "tok-test",
            relay_token="relay-token-0123456789abcdef",
            config=el.LeaseConfig(**cfg_kwargs),
            now=lambda: self.clock[0],
            serve_health=serve_health,
        )

    def _read(self, directory: Path | None = None) -> dict:
        return json.loads(((directory or self.ps_dir) / "colab.json").read_text())

    def _backend(self, doc: dict, name: str = "colab-a") -> dict:
        return next(b for b in doc["backends"] if b["name"] == name)

    # —— 格式与真实会话 ——

    def test_active_sessions_health_from_serve_doc(self):
        doc_health = {
            "sessions": 2,
            "suspended": 1,
            "resumable_sessions": 3,
            "max_sessions": 5,
            "load1": 1.25,
            "mem_pct": 37,
        }
        self.store.add_lease(_lease_row())
        mgr = self._manager(serve_health=lambda name: doc_health)
        mgr.publish_provider_status(force=True)

        doc = self._read()
        self.assertEqual(doc["provider"], "colab")
        self.assertEqual(doc["kind"], "leased")
        self.assertEqual(doc["updated_at"], int(T0))
        backend = self._backend(doc)
        self.assertEqual(backend["state"], "active")
        self.assertIs(backend["health_ok"], True)
        # rotation_rescue 口径：sessions/suspended/resumable 取最大值（不是写死 0）
        self.assertEqual(backend["sessions"], {"active": 3, "max": 5})
        self.assertEqual(backend["instance_id"], "lease-1")
        self.assertEqual(backend["lease"]["role"], "active")
        self.assertEqual(backend["lease"]["expires_at"], int(T0) + 1800)
        self.assertEqual(backend["lease"]["remaining_s"], 1800)
        self.assertEqual(backend["load"], 1.25)
        self.assertEqual(backend["mem_pct"], 37.0)

    def test_starting_health_unknown_and_never_probes(self):
        def boom(name):
            raise AssertionError("starting 租约不该探 serve 面")

        self.store.add_lease(_lease_row(status=el.LEASE_STARTING))
        mgr = self._manager(serve_health=boom)
        mgr.publish_provider_status(force=True)

        backend = self._backend(self._read())
        self.assertEqual(backend["state"], "starting")
        self.assertIsNone(backend["health_ok"])
        # 无 health 文档时 max 退回配置容量（serve 启动上限），不冒充 0
        self.assertEqual(backend["sessions"]["max"], 2)

    def test_draining_active_health_false_even_with_doc(self):
        self.store.add_lease(_lease_row(draining=True))
        mgr = self._manager(serve_health=lambda name: {"sessions": 1, "max_sessions": 2})
        mgr.publish_provider_status(force=True)
        self.assertIs(self._backend(self._read())["health_ok"], False)

    def test_surface_wired_but_doc_none_health_false(self):
        self.store.add_lease(_lease_row())
        mgr = self._manager(serve_health=lambda name: None)
        mgr.publish_provider_status(force=True)
        backend = self._backend(self._read())
        self.assertIs(backend["health_ok"], False)
        self.assertIsNone(
            backend["sessions"]["active"],
            "probe failure leaves active sessions unknown (no_data), not 0",
        )

    def test_surface_unavailable_falls_back_to_synthetic_health(self):
        self.store.add_lease(_lease_row())
        self.store.add_lease(
            _lease_row(
                id="lease-2",
                name="colab-b",
                probe_failures=2,
                created=T0 - 500,
            )
        )
        mgr = self._manager()  # 无 serve 面注入
        mgr.publish_provider_status(force=True)

        doc = self._read()
        self.assertIs(self._backend(doc, "colab-a")["health_ok"], True)
        self.assertEqual(
            self._backend(doc, "colab-a")["sessions"],
            {"active": None, "max": 2},
        )
        self.assertIs(self._backend(doc, "colab-b")["health_ok"], False)

    def test_sessions_max_null_when_no_real_source(self):
        self.store.add_lease(_lease_row())
        mgr = self._manager(max_sessions=0)
        mgr.publish_provider_status(force=True)
        backend = self._backend(self._read())
        self.assertIsNone(backend["sessions"]["max"])

    # —— 空池 / 解耦 / 周期心跳 ——

    def test_empty_pool_writes_fresh_file_without_state_file(self):
        mgr = self._manager(state_file="")
        mgr.publish_provider_status(force=True)
        doc = self._read()
        self.assertEqual(doc["backends"], [])
        self.assertEqual(doc["updated_at"], int(T0))

    def test_periodic_throttle_and_force_and_publish_bypass(self):
        mgr = self._manager()
        mgr.publish_provider_status(force=True)
        self.assertEqual(self._read()["updated_at"], int(T0))

        self.clock[0] = T0 + 10
        mgr.publish_provider_status()  # 节流窗口内：不重发
        self.assertEqual(self._read()["updated_at"], int(T0))

        self.clock[0] = T0 + 25
        mgr.publish_provider_status()  # 超过 20s 节流：重发
        self.assertEqual(self._read()["updated_at"], int(T0) + 25)

        self.clock[0] = T0 + 30
        mgr._publish()  # 状态变更触发的热路径不受周期节流限制
        self.assertEqual(self._read()["updated_at"], int(T0) + 30)

    # —— 落点：canonical + legacy 双写、env 优先 ——

    def test_canonical_and_legacy_dual_write(self):
        canonical = self.base / "canonical"
        state_file = self.base / "bridge" / "colab-lease.json"
        self.store.add_lease(_lease_row())
        mgr = self._manager(
            provider_status_dir=str(canonical),
            state_file=str(state_file),
        )
        mgr.publish_provider_status(force=True)

        primary = self._read(canonical)
        legacy = json.loads(
            (self.base / "bridge" / "provider-status" / "colab.json").read_text()
        )
        self.assertEqual(primary["updated_at"], legacy["updated_at"])
        self.assertEqual(primary["backends"], legacy["backends"])
        self.assertEqual(len(primary["backends"]), 1)

    def test_env_override_wins_over_cfg_dir_but_legacy_still_dual_written(self):
        env_dir = self.base / "env-status"
        state_file = self.base / "bridge" / "colab-lease.json"
        self.store.add_lease(_lease_row())
        mgr = self._manager(state_file=str(state_file))
        with mock.patch.dict(os.environ, {"COLAB_LAB_PROVIDER_STATUS_DIR": str(env_dir)}):
            mgr.publish_provider_status(force=True)
        self.assertTrue((env_dir / "colab.json").is_file())
        self.assertFalse((self.ps_dir / "colab.json").exists())
        self.assertTrue(
            (self.base / "bridge" / "provider-status" / "colab.json").is_file()
        )

    # —— 失败不静默、原子写 ——

    def test_write_failure_not_silent_and_never_raises(self):
        blocker = self.base / "blocker"
        blocker.write_text("not a directory")
        mgr = self._manager(
            provider_status_dir=str(blocker),
            provider_status_probe_ttl_s=0.0,
        )
        with self.assertLogs(el.logger, level="WARNING") as logs:
            mgr.publish_provider_status(force=True)  # 不抛
        self.assertTrue(
            mgr._provider_status_last_error.startswith("provider_status_publish_failed:"),
            mgr._provider_status_last_error,
        )
        self.assertTrue(any("provider_status_publish_failed" in line for line in logs.output))

    def test_atomic_write_no_tmp_leftovers_and_mode_0600(self):
        self.store.add_lease(_lease_row())
        mgr = self._manager()
        for step in range(5):
            self.clock[0] = T0 + step * 30
            mgr.publish_provider_status(force=True)
            doc = self._read()  # 每拍读到的都是完整 JSON，不是半截文件
            self.assertEqual(doc["updated_at"], int(T0) + step * 30)
        entries = sorted(p.name for p in self.ps_dir.iterdir())
        self.assertEqual(entries, ["colab.json"])
        mode = stat.S_IMODE((self.ps_dir / "colab.json").stat().st_mode)
        self.assertEqual(mode, 0o600)


class RotationPeriodicPublishWiringTest(unittest.TestCase):
    """rotation tick 的周期发布接线（替身无该方法时必须安全跳过）。"""

    def test_helper_calls_manager_and_tolerates_missing_method(self):
        ctrl = object.__new__(rc.RotationController)
        calls = []

        class _Mgr:
            def publish_provider_status(self):
                calls.append(1)

        ctrl.lease_manager = _Mgr()
        ctrl._publish_provider_status_periodic()
        self.assertEqual(calls, [1])

        ctrl.lease_manager = object()  # FakeLeaseManager 形态：无该方法
        ctrl._publish_provider_status_periodic()  # 不抛即可


if __name__ == "__main__":
    unittest.main()
