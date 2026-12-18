#!/usr/bin/env python3
"""Colab lane executor-telemetry producer regression (EXECUTOR-TELEMETRY-COLAB).

Bridge 49d8eff adds executor telemetry to `/v1/health` under a nested
``telemetry`` object (nullable fields, explicit source/synthetic, captured_at_ms)
and derives staleness on the read side from that timestamp. Colab-lab's lane
producer (provider-status colab.json) previously only looked at top-level
``load1``/``mem_pct``: it dropped nested telemetry completely, so a bridge
executor reporting raw mem_total/mem_avail produced no mem_pct and no telemetry
snapshot, while missing values risked looking like 0.

This file locks the Colab producer contract:

1. parse both the new nested ``telemetry`` object and the legacy flat
   ``/v1/health`` payload exactly like bridge ``internal/telemetry``;
2. preserve missing != 0 (null/omitted, explicit measured zero retained);
3. project load + mem_pct into the frozen provider-status backend fields and
   keep the normalized snapshot in the optional ``telemetry`` extension;
4. annotate staleness explicitly at read time (age_exceeded /
   missing_timestamp / missing), never persisting a stale=false forever.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_pools as ap  # noqa: E402
import executor_lease as el  # noqa: E402
import provider_status as ps  # noqa: E402
import scheduler as sch  # noqa: E402

try:
    import executor_telemetry as et  # noqa: E402
except ImportError:  # pragma: no cover — pre-fix main fails these tests
    et = None

T0 = 1_800_000_000.0
CAP_MS = int(T0 * 1000) - 5_000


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


class TelemetryContractParseTest(unittest.TestCase):
    def setUp(self):
        if et is None:
            self.fail("harness/executor_telemetry.py producer module missing")

    def test_nested_measured_telemetry_preserves_zero_and_null(self):
        doc = {
            "name": "colab-a",
            "telemetry_ts": CAP_MS,
            "telemetry": {
                "backend": "colab-a",
                "captured_at_ms": CAP_MS,
                "source": "measured",
                "mem_total_mb": 4096,
                "mem_avail_mb": None,
                "load1": 0.0,
                "acp_sessions": 0,
            },
        }
        snap = et.parse_health_telemetry("colab-a", doc)
        self.assertEqual(snap["source"], "measured")
        self.assertEqual(snap["captured_at_ms"], CAP_MS)
        self.assertEqual(snap["mem_total_mb"], 4096)
        self.assertIsNone(snap["mem_avail_mb"], "missing memory must stay null, not 0")
        self.assertEqual(snap["load1"], 0.0, "explicit measured zero must survive")
        self.assertEqual(snap["acp_sessions"], 0)

        view = et.evaluate_telemetry(snap, now=T0)
        self.assertFalse(view["stale"])
        self.assertEqual(view["stale_reason"], "")
        self.assertFalse(view["complete"], "missing mem_avail_mb is incomplete")

    def test_missing_snapshot_is_explicit_missing_and_stale(self):
        snap = et.parse_health_telemetry("colab-a", None)
        self.assertEqual(snap["source"], "missing")
        for key in ("mem_total_mb", "mem_avail_mb", "load1", "acp_sessions"):
            self.assertIsNone(snap[key], key)
        view = et.evaluate_telemetry(snap, now=T0)
        self.assertTrue(view["stale"])
        self.assertEqual(view["stale_reason"], "missing")

    def test_legacy_flat_payload_is_legacy_and_stale_missing_timestamp(self):
        doc = {
            "name": "colab-a",
            "mem_total_mb": 0,     # old backend: <=0 is unknown, not real zero
            "mem_avail_mb": 0,
            "load1": 0.25,
            "sessions": 3,
            "mem_pct": 37,
        }
        snap = et.parse_health_telemetry("colab-a", doc)
        self.assertEqual(snap["source"], "synthetic")
        self.assertTrue(snap["synthetic"])
        self.assertIsNone(snap["captured_at_ms"])
        self.assertIsNone(snap["mem_total_mb"])
        self.assertIsNone(snap["mem_avail_mb"])
        self.assertEqual(snap["load1"], 0.25)
        view = et.evaluate_telemetry(snap, now=T0)
        self.assertTrue(view["stale"])
        self.assertEqual(view["stale_reason"], "missing_timestamp")
        # 顶层 mem_pct 不是原始内存；快照里不伪造可推导的 mem_pct。
        self.assertIsNone(view["mem_pct"])

    def test_evaluate_marks_old_capture_age_exceeded(self):
        snap = et.normalize_snapshot({
            "backend": "colab-a",
            "captured_at_ms": int((T0 - 600) * 1000),
            "source": "measured",
            "mem_total_mb": 1000,
            "mem_avail_mb": 400,
            "load1": 0.0,
            "acp_sessions": 1,
        })
        view = et.evaluate_telemetry(snap, now=T0)
        self.assertTrue(view["stale"])
        self.assertEqual(view["stale_reason"], "age_exceeded")
        self.assertGreaterEqual(view["age_s"], 599)
        self.assertTrue(view["complete"])
        self.assertEqual(view["mem_pct"], 60.0)


class ColabTelemetryProducerPublishTest(unittest.TestCase):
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
            "provider_status_probe_ttl_s": 0.0,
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

    def _read(self) -> dict:
        return json.loads((self.ps_dir / "colab.json").read_text())

    def _backend(self, doc: dict, name: str = "colab-a") -> dict:
        return next(b for b in doc["backends"] if b["name"] == name)

    def test_nested_telemetry_projects_load_mem_pct_and_snapshot(self):
        self.store.add_lease(_lease_row())
        health_doc = {
            "name": "colab-a",
            "sessions": 2,
            "max_sessions": 4,
            "load1": 0.0,  # top-level legacy alias: must not win over nested
            "telemetry": {
                "backend": "colab-a",
                "captured_at_ms": int(self.clock[0] * 1000) - 1000,
                "source": "measured",
                "mem_total_mb": 1000,
                "mem_avail_mb": 400,
                "load1": 0.0,
                "acp_sessions": 2,
            },
        }
        mgr = self._manager(serve_health=lambda name: health_doc)
        mgr.publish_provider_status(force=True)

        backend = self._backend(self._read())
        self.assertEqual(backend["load"], 0.0, "explicit zero load must be carried")
        self.assertEqual(backend["mem_pct"], 60.0, "derived from total/avail MB")
        snap = backend["telemetry"]
        self.assertEqual(snap["source"], "measured")
        self.assertEqual(snap["captured_at_ms"], int(T0 * 1000) - 1000)
        self.assertEqual(snap["mem_total_mb"], 1000)
        self.assertEqual(snap["mem_avail_mb"], 400)
        self.assertEqual(snap["load1"], 0.0)
        self.assertEqual(snap["acp_sessions"], 2)
        self.assertNotIn("stale", snap, "staleness must be evaluated at read time")

        # Read side evaluates freshness at now and exposes the view on the card.
        doc = self._read()
        paths = ap.PoolPaths(provider_status_dir=str(self.ps_dir))
        snap_read = ap.discovered_snapshot(doc, paths, now=T0)
        card = snap_read["leases"][0]
        self.assertFalse(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["stale_reason"], "")
        self.assertEqual(card["telemetry"]["mem_pct"], 60.0)

    def test_missing_telemetry_fields_stay_null_not_zero(self):
        self.store.add_lease(_lease_row())
        health_doc = {
            "name": "colab-a",
            "telemetry": {
                "captured_at_ms": int(self.clock[0] * 1000) - 1000,
                "source": "measured",
                "mem_total_mb": None,
                "mem_avail_mb": None,
                "load1": None,
                "acp_sessions": None,
            },
        }
        mgr = self._manager(serve_health=lambda name: health_doc)
        mgr.publish_provider_status(force=True)

        backend = self._backend(self._read())
        self.assertIsNone(backend["load"], "missing load must be null, not 0")
        self.assertIsNone(backend["mem_pct"], "missing memory must be null, not 0")
        snap = backend["telemetry"]
        self.assertEqual(snap["source"], "measured")
        self.assertIsNone(snap["mem_total_mb"])
        self.assertIsNone(snap["mem_avail_mb"])
        self.assertIsNone(snap["load1"])
        self.assertIsNone(snap["acp_sessions"])
        self.assertFalse(snap.get("synthetic", False))

    def test_stale_telemetry_is_annotated_explicitly_on_read(self):
        self.store.add_lease(_lease_row())
        health_doc = {
            "name": "colab-a",
            "telemetry": {
                "captured_at_ms": int((T0 - 600) * 1000),
                "source": "measured",
                "mem_total_mb": 1000,
                "mem_avail_mb": 400,
                "load1": 0.0,
                "acp_sessions": 1,
            },
        }
        mgr = self._manager(serve_health=lambda name: health_doc)
        mgr.publish_provider_status(force=True)
        doc = self._read()
        backend = self._backend(doc)
        self.assertEqual(backend["telemetry"]["captured_at_ms"], int((T0 - 600) * 1000))
        self.assertNotIn("stale", backend["telemetry"])

        paths = ap.PoolPaths(provider_status_dir=str(self.ps_dir))
        card = ap.discovered_snapshot(doc, paths, now=T0)["leases"][0]
        self.assertTrue(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["stale_reason"], "age_exceeded")

    def test_legacy_flat_health_still_produces_and_is_marked_stale(self):
        self.store.add_lease(_lease_row())
        health_doc = {
            "sessions": 2,
            "max_sessions": 5,
            "load1": 1.25,
            "mem_pct": 37,
        }
        mgr = self._manager(serve_health=lambda name: health_doc)
        mgr.publish_provider_status(force=True)
        doc = self._read()
        backend = self._backend(doc)
        self.assertEqual(backend["load"], 1.25)
        self.assertEqual(backend["mem_pct"], 37.0)
        self.assertEqual(backend["telemetry"]["source"], "synthetic")
        self.assertTrue(backend["telemetry"]["synthetic"])
        self.assertIsNone(backend["telemetry"]["captured_at_ms"])

        paths = ap.PoolPaths(provider_status_dir=str(self.ps_dir))
        card = ap.discovered_snapshot(doc, paths, now=T0)["leases"][0]
        self.assertTrue(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["stale_reason"], "missing_timestamp")


    def test_missing_sessions_active_is_no_data_not_zero(self):
        self.store.add_lease(_lease_row())
        mgr = self._manager(
            serve_health=lambda name: {
                "name": "colab-a",
                "max_sessions": 4,
                "telemetry": {
                    "captured_at_ms": int(self.clock[0] * 1000) - 1000,
                    "source": "missing",
                },
            }
        )
        mgr.publish_provider_status(force=True)
        doc = self._read()
        backend = self._backend(doc)
        self.assertIsNone(backend["sessions"]["active"])
        self.assertEqual(backend["sessions"]["max"], 4)
        self.assertEqual(backend["telemetry"]["source"], "missing")
        for key in ("mem_total_mb", "mem_avail_mb", "load1", "acp_sessions"):
            self.assertIsNone(backend["telemetry"][key])

        card = ap.discovered_snapshot(
            doc, ap.PoolPaths(provider_status_dir=str(self.ps_dir)), now=T0
        )["leases"][0]
        self.assertIsNone(card["sessions"]["active"])
        self.assertTrue(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["stale_reason"], "missing")

    def test_explicit_zero_sessions_active_survives_normalization(self):
        doc = ps.normalize_status_doc({
            "provider": "colab",
            "kind": "leased",
            "updated_at": int(T0),
            "backends": [{
                "name": "colab-a",
                "state": "active",
                "health_ok": True,
                "sessions": {"active": 0, "max": 2},
            }],
            "events": [],
        }, now=T0)
        backend = doc["backends"][0]
        self.assertEqual(backend["sessions"], {"active": 0, "max": 2})
        card = ap.discovered_snapshot(doc, ap.PoolPaths(), now=T0)["leases"][0]
        self.assertEqual(card["sessions"]["active"], 0)
        self.assertEqual(card["telemetry"]["source"], "missing")
        self.assertEqual(card["telemetry"]["stale_reason"], "missing")

    def test_legacy_doc_without_telemetry_marks_card_missing_no_data(self):
        doc = ps.normalize_status_doc({
            "provider": "colab",
            "kind": "leased",
            "updated_at": int(T0),
            "backends": [{
                "name": "colab-a",
                "state": "starting",
                "health_ok": None,
            }],
            "events": [],
        }, now=T0)
        card = ap.discovered_snapshot(doc, ap.PoolPaths(), now=T0)["leases"][0]
        self.assertIsNone(card["sessions"]["active"])
        self.assertIsNone(card["sessions"]["max"])
        self.assertEqual(card["telemetry"]["source"], "missing")
        self.assertTrue(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["stale_reason"], "missing")
        self.assertIsNone(card["telemetry"]["mem_total_mb"])

    def test_provider_status_normalize_preserves_telemetry_extension(self):
        doc = ps.normalize_status_doc({
            "provider": "colab",
            "kind": "leased",
            "updated_at": int(T0),
            "backends": [{
                "name": "colab-a",
                "state": "active",
                "health_ok": True,
                "load": 0.0,
                "mem_pct": None,
                "sessions": {"active": 1, "max": 2},
                "telemetry": {
                    "backend": "colab-a",
                    "captured_at_ms": CAP_MS,
                    "source": "measured",
                    "mem_total_mb": 2048,
                    "mem_avail_mb": None,
                    "load1": 0.0,
                    "acp_sessions": 1,
                },
            }],
            "events": [],
        }, now=T0)
        backend = doc["backends"][0]
        self.assertEqual(backend["load"], 0.0)
        self.assertIsNone(backend["mem_pct"])
        self.assertEqual(backend["telemetry"]["source"], "measured")
        self.assertIsNone(backend["telemetry"]["mem_avail_mb"])
        self.assertEqual(backend["telemetry"]["load1"], 0.0)

        card = ap.discovered_snapshot(doc, ap.PoolPaths(), now=T0)["leases"][0]
        self.assertFalse(card["telemetry"]["stale"])
        self.assertEqual(card["telemetry"]["complete"], False)


if __name__ == "__main__":
    unittest.main()
