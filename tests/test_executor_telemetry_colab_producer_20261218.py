#!/usr/bin/env python3
"""Colab executor telemetry producer: overflow / lease lifecycle / alive / JSONL / CLI.

Locks the remaining PLAN §1 producer fields on top of the existing nested
telemetry parser:

1. provider-status lease exposes activated_at / reclaimed_at / reclaim_reason /
   alive_s, and admin_pools discovery projects them onto UI cards;
2. admission/memory/load rejections emit ``overflow`` events (provider-status
   event stream + append-only survival JSONL) with dedup/throttle, never
   fabricated when health is missing;
3. alive survival events carry alive_s/activated_at and fold exposes alive_s;
4. standalone JSONL store auto-creates its state dir, missing file reads as
   empty state rc0, and produced records satisfy bridge schemaV6 CHECKs.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_pools as ap  # noqa: E402
import executor_lease as el  # noqa: E402
import executor_telemetry as et  # noqa: E402
import provider_status as ps  # noqa: E402
import scheduler as sch  # noqa: E402
import survival_log as sl  # noqa: E402

T0 = 1_800_000_000.0


def _row(**overrides):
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


class ProducerFieldsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.clock = [T0]
        self.store = sch.StateStore(self.base / "state.json")
        self.ps_dir = self.base / "provider-status"
        self.survival = self.base / "colab-survival.jsonl"
        self._old_survival_env = os.environ.get(sl.ENV_LOG_PATH)
        os.environ[sl.ENV_LOG_PATH] = str(self.survival)
        self._old_store_env = os.environ.pop(et.ENV_STORE_PATH, None)

    def tearDown(self):
        if self._old_survival_env is None:
            os.environ.pop(sl.ENV_LOG_PATH, None)
        else:
            os.environ[sl.ENV_LOG_PATH] = self._old_survival_env
        if self._old_store_env is not None:
            os.environ[et.ENV_STORE_PATH] = self._old_store_env
        self._tmp.cleanup()

    def _manager(self, serve_health):
        return el.LeaseManager(
            self.store,
            token_for=lambda slug: "tok-test",
            relay_token="relay-token-0123456789abcdef",
            config=el.LeaseConfig(
                state_file="",
                provider_status_dir=str(self.ps_dir),
                max_sessions=4,
                provider_status_probe_ttl_s=0.0,
                provider_status_periodic_interval_s=20.0,
            ),
            now=lambda: self.clock[0],
            serve_health=serve_health,
        )

    def _read(self):
        return json.loads((self.ps_dir / "colab.json").read_text())

    def _store_records(self):
        return et.load_records(self.base / et.STORE_FILENAME)

    def test_lease_lifecycle_and_card_alive_s(self):
        self.store.add_lease(_row())
        mgr = self._manager(lambda name: None)
        mgr.publish_provider_status(force=True)
        doc = self._read()
        backend = doc["backends"][0]
        self.assertEqual(backend["lease"]["activated_at"], int(T0) - 300)
        self.assertEqual(backend["lease"]["reclaimed_at"], 0)
        self.assertEqual(backend["lease"]["reclaim_reason"], "")
        self.assertEqual(backend["lease"]["alive_s"], 300)

        card = ap.discovered_snapshot(
            doc, ap.PoolPaths(provider_status_dir=str(self.ps_dir)), now=T0
        )["leases"][0]
        self.assertEqual(card["activated_at"], int(T0) - 300)
        self.assertEqual(card["reclaimed_at"], 0)
        self.assertEqual(card["alive_s"], 300)

        # 回收租约：保留启用/回收时间、原因与固定存活时长（不随 now 增长）。
        self.store.add_lease(_row(
            id="lease-old", name="colab-old", status=el.LEASE_LOST,
            activated_at=int(T0) - 1000, reclaimed_at=int(T0) - 200,
            reclaim_reason="session_max",
        ))
        self.clock[0] = T0 + 50
        mgr.publish_provider_status(force=True)
        doc = self._read()
        old = next(b for b in doc["backends"] if b["instance_id"] == "lease-old")
        self.assertEqual(old["lease"]["activated_at"], int(T0) - 1000)
        self.assertEqual(old["lease"]["reclaimed_at"], int(T0) - 200)
        self.assertEqual(old["lease"]["reclaim_reason"], "session_max")
        self.assertEqual(old["lease"]["alive_s"], 800)
        card = next(
            c for c in ap.discovered_snapshot(
                doc, ap.PoolPaths(provider_status_dir=str(self.ps_dir)), now=self.clock[0]
            )["leases"] if c["id"] == "lease-old"
        )
        self.assertEqual(card["reclaim_reason"], "session_max")
        self.assertEqual(card["alive_s"], 800)

    def test_overflow_events_and_jsonl_store(self):
        self.store.add_lease(_row())
        health = {
            "name": "colab-a",
            "max_sessions": 4,
            "mem_rejected": True,
            "reject_reason": "memory limit",
            "telemetry": {
                "captured_at_ms": int(T0 * 1000) - 500,
                "source": "measured",
                "mem_total_mb": 1000,
                "mem_avail_mb": 100,
                "load1": 0.5,
                "acp_sessions": 2,
            },
        }
        mgr = self._manager(lambda name: health)
        mgr.publish_provider_status(force=True)

        doc = self._read()
        overflow_rows = [e for e in doc["events"] if e["event"] == "overflow"]
        self.assertEqual(len(overflow_rows), 1)
        self.assertIn("memory", overflow_rows[0]["detail"])
        self.assertEqual(overflow_rows[0]["instance_id"], "lease-1")
        self.assertEqual(doc["backends"][0]["lease"]["alive_s"], 300)

        # 隔离的状态目录：JSONL 自动落在 provider-status 同级 state dir，
        # 不污染 provider-status/（该目录契约只放 <provider>.json）。
        store_path = self.base / et.STORE_FILENAME
        self.assertTrue(store_path.is_file())
        self.assertEqual([p.name for p in self.ps_dir.iterdir()], ["colab.json"])
        records = self._store_records()
        self.assertEqual(len(records), 1)
        rec = records[0]
        self.assertEqual(rec["backend"], "colab-a")
        self.assertEqual(rec["source"], "measured")
        self.assertEqual(rec["mem_total_mb"], 1000)
        self.assertEqual(rec["lease"]["activated_at"], int(T0) - 300)
        self.assertEqual(rec["lease"]["alive_s"], 300)
        self.assertTrue(rec["overflow"]["active"])
        self.assertEqual(rec["overflow"]["kind"], "memory")
        self.assertEqual(et.validate_record(rec), [])

        # 持续溢出：20s 后不重复写 overflow 事件，但计数递增、遥测仍标 active。
        self.clock[0] = T0 + 20
        mgr.publish_provider_status(force=True)
        doc = self._read()
        self.assertEqual(len([e for e in doc["events"] if e["event"] == "overflow"]), 1)
        recs = self._store_records()
        self.assertEqual(recs[-1]["overflow"]["count"], 2)
        # 超过 rollup 周期再发一条汇总事件。
        self.clock[0] = T0 + 400
        mgr.publish_provider_status(force=True)
        doc = self._read()
        overflow_rows = [e for e in doc["events"] if e["event"] == "overflow"]
        self.assertEqual(len(overflow_rows), 2)
        self.assertIn("ticks=", overflow_rows[-1]["detail"])

        # 溢出进入/恢复也写 survival_log（append-only）；fold 暴露计数。
        events = sl.SurvivalEventLog(self.survival).events("lease-1")
        self.assertEqual(sum(1 for e in events if e["event"] == sl.EVENT_OVERFLOW), 2)
        folded = sl.SurvivalEventLog(self.survival).fold("lease-1", now=self.clock[0])
        self.assertEqual(folded["overflow_count"], 2)

        # 恢复：overflow 不再 active，事件历史保留。
        health.clear()
        health.update({"name": "colab-a", "telemetry": {
            "captured_at_ms": int(self.clock[0] * 1000), "source": "measured",
            "mem_total_mb": 1000, "mem_avail_mb": 700, "load1": 0.1,
            "acp_sessions": 0,
        }})
        self.clock[0] = T0 + 420
        mgr.publish_provider_status(force=True)
        self.assertFalse(self._store_records()[-1]["overflow"]["active"])
        self.assertEqual(len([e for e in self._read()["events"] if e["event"] == "overflow"]), 2)

    def test_missing_health_still_emits_missing_record_without_overflow(self):
        self.store.add_lease(_row())
        mgr = self._manager(lambda name: None)
        mgr.publish_provider_status(force=True)
        doc = self._read()
        self.assertFalse(any(e["event"] == "overflow" for e in doc["events"]))
        rec = self._store_records()[-1]
        self.assertEqual(rec["source"], "missing")
        self.assertIsNone(rec["mem_total_mb"])
        self.assertIsNone(rec["load1"])
        self.assertFalse(rec["overflow"]["active"])
        self.assertEqual(et.validate_record(rec), [])


class StoreCliAndBridgeSchemaTest(unittest.TestCase):
    SCHEMA_V6 = """
CREATE TABLE executor_telemetry_current (
 backend TEXT PRIMARY KEY,
 observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms > 0),
 captured_at_ms INTEGER CHECK (captured_at_ms IS NULL OR captured_at_ms > 0),
 source TEXT NOT NULL CHECK (source IN ('measured','synthetic','legacy','provider_status','missing')),
 synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0,1)),
 mem_total_mb INTEGER CHECK (mem_total_mb IS NULL OR mem_total_mb >= 0),
 mem_avail_mb INTEGER CHECK (mem_avail_mb IS NULL OR mem_avail_mb >= 0),
 load1 REAL CHECK (load1 IS NULL OR load1 >= 0),
 acp_sessions INTEGER CHECK (acp_sessions IS NULL OR acp_sessions >= 0),
 estimated_mem_mb INTEGER CHECK (estimated_mem_mb IS NULL OR estimated_mem_mb > 0)
);
CREATE TABLE executor_telemetry_history (
 history_id INTEGER PRIMARY KEY AUTOINCREMENT,
 backend TEXT NOT NULL,
 observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms > 0),
 captured_at_ms INTEGER CHECK (captured_at_ms IS NULL OR captured_at_ms > 0),
 source TEXT NOT NULL CHECK (source IN ('measured','synthetic','legacy','provider_status','missing')),
 synthetic INTEGER NOT NULL DEFAULT 0 CHECK (synthetic IN (0,1)),
 mem_total_mb INTEGER CHECK (mem_total_mb IS NULL OR mem_total_mb >= 0),
 mem_avail_mb INTEGER CHECK (mem_avail_mb IS NULL OR mem_avail_mb >= 0),
 load1 REAL CHECK (load1 IS NULL OR load1 >= 0),
 acp_sessions INTEGER CHECK (acp_sessions IS NULL OR acp_sessions >= 0),
 estimated_mem_mb INTEGER CHECK (estimated_mem_mb IS NULL OR estimated_mem_mb > 0),
 CHECK (length(backend) BETWEEN 1 AND 256)
);
"""

    def _run(self, args, env=None, input_text=None):
        full_env = dict(os.environ)
        full_env.update(env or {})
        return subprocess.run(
            [sys.executable, str(ROOT / "harness" / "executor_telemetry.py"), *args],
            capture_output=True, text=True, env=full_env, input=input_text,
        )

    def test_cli_missing_store_is_empty_state_rc0_and_auto_creates_dir(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            missing = base / "nested" / "state" / "executor-telemetry.jsonl"
            p = self._run(["--store-path", str(missing), "show"])
            self.assertEqual(p.returncode, 0, p.stderr)
            out = json.loads(p.stdout)
            self.assertTrue(out["empty"])
            self.assertEqual(out["count"], 0)
            self.assertEqual(out["records"], [])
            v = self._run(["--store-path", str(missing), "validate"])
            self.assertEqual(v.returncode, 0, v.stderr)
            self.assertTrue(json.loads(v.stdout)["valid"])
            self.assertFalse(missing.exists(), "empty read must not create files")

            health = base / "health.json"
            health.write_text(json.dumps({
                "name": "colab-a", "max_sessions": 4,
                "telemetry": {
                    "captured_at_ms": int(T0 * 1000) - 500,
                    "source": "measured", "mem_total_mb": 2048,
                    "mem_avail_mb": 512, "load1": 0.0, "acp_sessions": 1,
                },
                "mem_rejected": False,
            }))
            lease = base / "lease.json"
            lease.write_text(json.dumps({
                "activated_at": int(T0) - 100, "reclaimed_at": 0,
                "reclaim_reason": "", "status": "active",
            }))
            p = self._run([
                "--store-path", str(missing), "emit",
                "--backend", "colab-a", "--health-file", str(health),
                "--lease-file", str(lease), "--now", str(T0),
            ])
            self.assertEqual(p.returncode, 0, p.stderr)
            rec = json.loads(p.stdout)
            self.assertEqual(rec["source"], "measured")
            self.assertEqual(rec["load1"], 0.0)
            self.assertEqual(rec["lease"]["alive_s"], 100)
            self.assertTrue(missing.is_file(), "emit auto-creates parent state dir")
            p = self._run(["--store-path", str(missing), "validate"])
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertTrue(json.loads(p.stdout)["valid"])

            # 缺 health 文件 -> 显式 missing 记录，不报错 rc0。
            p = self._run([
                "--store-path", str(missing), "emit", "--backend", "colab-a",
                "--health-file", str(base / "nope.json"), "--no-write", "--now", str(T0),
            ])
            self.assertEqual(p.returncode, 0, p.stderr)
            rec = json.loads(p.stdout)
            self.assertEqual(rec["source"], "missing")
            self.assertIsNone(rec["mem_total_mb"])

    def test_record_passes_bridge_schema_v6_constraints(self):
        rec = et.build_record(
            "colab-a",
            et.parse_health_telemetry("colab-a", {
                "telemetry": {
                    "captured_at_ms": int(T0 * 1000) - 500,
                    "source": "measured", "mem_total_mb": 2048,
                    "mem_avail_mb": None, "load1": 0.0, "acp_sessions": 0,
                },
            }),
            observed_at=T0,
            lease={"activated_at": int(T0) - 60, "reclaimed_at": 0,
                   "reclaim_reason": "", "alive_s": 60},
            overflow={"active": False, "count": 0},
        )
        self.assertEqual(et.validate_record(rec), [])
        conn = sqlite3.connect(":memory:")
        conn.executescript(self.SCHEMA_V6)
        cols = (
            "backend, observed_at_ms, captured_at_ms, source, synthetic, "
            "mem_total_mb, mem_avail_mb, load1, acp_sessions, estimated_mem_mb"
        )
        vals = (
            rec["backend"], rec["observed_at_ms"], rec["captured_at_ms"],
            rec["source"], int(rec["synthetic"]), rec["mem_total_mb"],
            rec["mem_avail_mb"], rec["load1"], rec["acp_sessions"],
            rec.get("estimated_mem_mb"),
        )
        conn.execute(f"INSERT INTO executor_telemetry_current ({cols}) VALUES (?,?,?,?,?,?,?,?,?,?)", vals)
        conn.execute(f"INSERT INTO executor_telemetry_history ({cols}) VALUES (?,?,?,?,?,?,?,?,?,?)", vals)
        row = conn.execute(
            "SELECT source, synthetic, mem_total_mb, mem_avail_mb, load1, acp_sessions "
            "FROM executor_telemetry_current WHERE backend='colab-a'"
        ).fetchone()
        self.assertEqual(row, ("measured", 0, 2048, None, 0.0, 0))


class AliveAndFoldTest(unittest.TestCase):
    def test_alive_event_data_and_fold_alive_s(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "colab-survival.jsonl"
            log = sl.SurvivalEventLog(p)
            log.append("colab", "acct", "L1", sl.EVENT_ACTIVE, {}, ts=T0)
            log.append("colab", "acct", "L1", sl.EVENT_ALIVE,
                       {"activated_at": int(T0), "alive_s": 600}, ts=T0 + 600)
            log.append("colab", "acct", "L1", sl.EVENT_OVERFLOW,
                       {"kind": "memory", "reason": "mem_rejected"}, ts=T0 + 700)
            log.append("colab", "acct", "L1", sl.EVENT_DEATH,
                       {"cause": "session_max", "lost": False}, ts=T0 + 1000)
            rec = log.fold("L1", now=T0 + 2000)
            self.assertEqual(rec["alive_s"], 1000.0)
            self.assertEqual(rec["uptime_s"], 1000.0)
            self.assertEqual(rec["last_alive"], T0 + 600)
            self.assertEqual(rec["overflow_count"], 1)
            self.assertEqual(rec["last_overflow_at"], T0 + 700)
            alive_ev = [e for e in log.events("L1") if e["event"] == sl.EVENT_ALIVE][0]
            self.assertEqual(alive_ev["data"]["alive_s"], 600)


if __name__ == "__main__":
    unittest.main()
