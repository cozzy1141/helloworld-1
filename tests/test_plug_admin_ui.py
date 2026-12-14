#!/usr/bin/env python3
"""plug-admin-ui：provider 状态发布/发现聚合/legacy 兼容/UI grep 门禁定向单测。

离线：全部临时目录，假 LeaseManager，不碰真实网络/凭据/家目录状态。
"""

from __future__ import annotations

import http.client
import json
import re
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import admin_pools as ap  # noqa: E402
import cred  # noqa: E402
import kaggle_lease as kl  # noqa: E402
import logging_setup  # noqa: E402
import provider_status as ps  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"
UI_HTML = ROOT / "harness" / "admin_ui.html"


class ProviderStatusPublishTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name) / "provider-status"

    def tearDown(self):
        self._tmp.cleanup()

    def test_publish_atomic_and_transition_events(self):
        doc = ps.publish_status("prized", kind="resident", status_dir=self.dir, now=1000,
                                backends=[{"name": "p1", "state": "starting", "health_ok": False}])
        self.assertEqual(doc["events"][0]["event"], "onboard")
        doc = ps.publish_status("prized", kind="resident", status_dir=self.dir, now=1060,
                                backends=[{"name": "p1", "state": "active", "health_ok": True}])
        events = [e["event"] for e in doc["events"]]
        self.assertIn("register", events)
        self.assertIn("health", events)
        doc = ps.publish_status("prized", kind="resident", status_dir=self.dir, now=1120,
                                backends=[{"name": "p1", "state": "draining", "health_ok": True}])
        self.assertIn("drain", [e["event"] for e in doc["events"]])
        doc = ps.publish_status("prized", kind="resident", status_dir=self.dir, now=1180, backends=[])
        self.assertIn("offboard", [e["event"] for e in doc["events"]])
        self.assertEqual(doc["updated_at"], 1180)
        on_disk = json.loads((self.dir / "prized.json").read_text())
        self.assertEqual(on_disk["kind"], "resident")
        # 原子写不残留临时文件
        self.assertEqual([p.name for p in self.dir.iterdir()], ["prized.json"])

    def test_publisher_explicit_event_flushed_on_next_publish(self):
        pub = ps.ProviderStatusPublisher("acme", kind="leased", status_dir=self.dir)
        record = pub.record_event("migrate", "acme-1", "to-new-node", ts=2000)
        self.assertEqual(record["event"], "migrate")
        doc = pub.publish([{"name": "acme-1", "state": "active"}], now=2010)
        self.assertIn("migrate", [e["event"] for e in doc["events"]])
        self.assertIn("onboard", [e["event"] for e in doc["events"]])

    def test_discover_and_stale(self):
        ps.publish_status("acme", kind="leased", status_dir=self.dir, now=1000,
                          backends=[{"name": "a1", "state": "active"}])
        ps.publish_status("prized", kind="resident", status_dir=self.dir, now=5000,
                          backends=[{"name": "p1", "state": "active"}])
        # 非契约文件静默跳过
        (self.dir / "junk.json").write_text("{not json")
        (self.dir / "other.json").write_text(json.dumps({"hello": 1}))
        docs = ps.discover_status_docs(self.dir)
        self.assertEqual([d["provider"] for d in docs], ["acme", "prized"])
        agg = ps.aggregate_status_docs(docs, now=5060)
        by_name = {p["provider"]: p for p in agg["providers"]}
        self.assertTrue(by_name["acme"]["stale"])  # 5060-1000 > 120s
        self.assertTrue(by_name["acme"]["degraded"])
        self.assertTrue(by_name["acme"]["backends"][0]["degraded"])
        self.assertFalse(by_name["prized"]["stale"])
        # 不是 <=120s 就是新鲜：5000+120 刚好不 stale（>120 才标）
        self.assertFalse(ps.mark_stale(docs[1], now=5120)["stale"])
        self.assertTrue(ps.mark_stale(docs[1], now=5121)["stale"])

    def test_log_record_contract(self):
        rec = ps.make_log_record(level="info", provider="prized", backend="p1",
                                 kind="resident", event="health", msg="ok",
                                 session_id="job42", ts=1234)
        self.assertEqual(rec, {"ts": 1234, "level": "INFO", "provider": "prized",
                               "backend": "p1", "kind": "resident", "event": "health",
                               "msg": "ok", "session_id": "job42"})
        with self.assertRaises(ValueError):
            ps.make_log_record(level="info", provider="x", backend="b", kind="leased",
                               event="bogus-event", msg="nope")

    def test_log_emit_session_id_not_redacted(self):
        base = Path(self._tmp.name) / "logs"
        logger = logging_setup.configure("provider_status", log_dir=base, console=False)
        try:
            ps.emit_log_record(ps.make_log_record(
                level="INFO", provider="prized", backend="p1", kind="resident",
                event="register", msg="ok", session_id="job42"), logger=logger)
            for handler in logger.handlers:
                handler.flush()
            rows = [json.loads(l) for l in (base / "provider_status.jsonl").read_text().splitlines() if l.strip()]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["session_id"], "job42")
            self.assertEqual(rows[0]["provider"], "prized")
            self.assertEqual(rows[0]["event"], "register")
        finally:
            logging_setup.reset("provider_status")

    def test_kaggle_controller_publish_hook(self):
        class FakeStore:
            def __init__(self, rows):
                self._rows = rows

            def all(self):
                return list(self._rows)

        class FakeBudget:
            def remaining(self, slug, now, limit=None):
                return 7

        ctrl = object.__new__(kl.KaggleLeaseController)
        ctrl.store = FakeStore([{
            "id": "owner/k1", "backend": "kaggle-acct", "account": "acct",
            "status": "active", "role": "active", "expires_at": 99999,
            "probe_failures": 0,
        }])
        ctrl.budget = FakeBudget()
        ctrl.cfg = kl.KaggleLeaseConfig(state_dir=self._tmp.name)
        ctrl._session_count = lambda rec: 1
        ctrl._last_error = ""
        ctrl._publish_provider_status(5000.0)
        path = Path(self._tmp.name) / "provider-status" / "kaggle.json"
        self.assertTrue(path.exists(), "kaggle 控制器未发布 provider 状态")
        doc = json.loads(path.read_text())
        self.assertEqual(doc["provider"], "kaggle")
        self.assertEqual(doc["kind"], "leased")
        self.assertEqual(doc["backends"][0]["balance"]["amount"], 7.0)
        self.assertEqual(doc["backends"][0]["balance"]["currency"], "starts")
        self.assertEqual(doc["events"][0]["event"], "onboard")


class _StubLeaseManager:
    def __init__(self):
        self.rows = []

    def list(self):
        return [dict(r) for r in self.rows]

    def stop(self, lease_id, *, force_unassign=False, reason="", async_=True):
        return {"id": lease_id, "status": "stopping"}

    def mark_draining(self, lease_id):
        return {"id": lease_id, "draining": True}


class AdminAggregateHttpTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        store = sch.StateStore(base / "state.json")
        store.upsert(sch.Account(slug="primary", email="p@x"))
        self.uploads = upload_store.UploadStore(base / "uploads")
        self.status_dir = base / "status"
        self.pools_paths = ap.PoolPaths(
            kaggle_state_file=str(base / "kg-state.json"),
            modelscope_state_file=str(base / "ms-state.json"),
            kaggle_budget_file=str(base / "kg-budget.json"),
            modelscope_budget_file=str(base / "ms-budget.json"),
            survival_state_file=str(base / "colab-lease.json"),
            kaggle_accounts_file=str(base / "kg-accounts.json"),
            modelscope_sites_file=str(base / "ms-accounts.json"),
            sentinel_marker_file=str(base / "marker.json"),
            survival_log_file=str(base / "survival.jsonl"),
            token_dir=str(base / "tokens"),
            provider_status_dir=str(self.status_dir),
        )
        Path(self.pools_paths.kaggle_accounts_file).write_text(json.dumps({
            "version": 1, "max_starts_per_day": 10,
            "accounts": [{"slug": "balsercamps", "username": "balsercamps",
                          "token_file": "x", "enabled": True, "max_starts_per_day": 10}],
        }))
        self.app = aa.App(
            vault=vault, store=store, uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0, job_timeout=30, cpu_timeout=5,
            cpu_work_root=base / "work",
            lease_manager=_StubLeaseManager(),
            pools_paths=self.pools_paths,
        )
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = base / "audit.jsonl"
        self.app.auth.set_password(PASSWORD)
        self.httpd = aa.make_server("127.0.0.1", 0, self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = None

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        aa.AUDIT_PATH = self._orig_audit
        self._tmp.cleanup()

    def req(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = {"Content-Type": "application/json", aa.CSRF_HEADER: "1"}
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        set_cookie = resp.getheader("Set-Cookie")
        if set_cookie and set_cookie.startswith(aa.SESSION_COOKIE):
            self.cookie = set_cookie.split(";")[0]
        conn.close()
        return resp.status, json.loads(data or b"{}")

    def login(self):
        code, body = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200, body)

    def publish_fixtures(self, now):
        ps.publish_status("prized", kind="resident", status_dir=self.status_dir, now=now - 60,
                          backends=[{
                              "name": "prized-eu-1", "state": "starting", "health_ok": False,
                          }])
        ps.publish_status("prized", kind="resident", status_dir=self.status_dir, now=now,
                          backends=[{
                              "name": "prized-eu-1", "state": "active", "health_ok": True,
                              "load": 0.4, "mem_pct": 55.0,
                              "sessions": {"active": 2, "max": 4},
                              "balance": {"amount": 42.5, "currency": "USD", "runway_h": 36.0},
                              "region": "eu-west", "size": "gpu-l4", "instance_id": "i-123",
                              "migration_gate": True,
                          }])
        ps.publish_status("kaggle", kind="leased", status_dir=self.status_dir, now=now,
                          backends=[{
                              "name": "kaggle-balsercamps", "state": "active", "health_ok": True,
                              "sessions": {"active": 1, "max": 0},
                              "lease": {"role": "active", "expires_at": int(now + 3600)},
                              "balance": {"amount": 7, "currency": "starts", "runway_h": None},
                              "instance_id": "balsercamps/k1",
                          }])
        ps.publish_status("acme", kind="leased", status_dir=self.status_dir, now=now,
                          backends=[{"name": "acme-1", "state": "active", "health_ok": True,
                                     "instance_id": "acme/1"}])

    def test_aggregate_discovery_and_removal(self):
        self.login()
        now = time.time()
        self.publish_fixtures(now)
        code, agg = self.req("GET", "/api/pools")
        self.assertEqual(code, 200, agg)
        by_name = {p["provider"]: p for p in agg["providers"]}
        self.assertEqual(set(by_name), {"prized", "kaggle", "acme"})
        prized = by_name["prized"]
        self.assertEqual(prized["kind"], "resident")
        self.assertFalse(prized["stale"])
        self.assertEqual(prized["leases"][0]["balance"],
                         {"amount": 42.5, "currency": "USD", "runway_h": 36.0})
        card = prized["leases"][0]
        self.assertIsNone(card["register"])
        self.assertEqual(card["readiness"],
                         {"health_200": True, "real_session": True, "migration_gate": True})
        self.assertEqual(card["controls"], {"stop": False, "takeover": False, "sentinel": False})
        kaggle_card = by_name["kaggle"]["leases"][0]
        self.assertEqual(kaggle_card["register"]["timeout_s"], 5400)
        self.assertEqual(kaggle_card["balance"]["currency"], "starts")
        events = {(e.get("provider"), e["event"]) for e in agg["events"]}
        self.assertIn(("prized", "register"), events)
        self.assertIn(("prized", "onboard"), events)
        # legacy 三池映射保留一版
        self.assertEqual(set(agg["legacy"]), {"kaggle", "modelscope", "survival"})
        self.assertEqual(agg["importable_providers"], ["kaggle", "modelscope"])
        # 通用 provider 快照端点
        code, snap = self.req("GET", "/api/pools/prized")
        self.assertEqual(code, 200, snap)
        self.assertEqual(snap["kind"], "resident")
        self.assertEqual(snap["backends"][0]["region"], "eu-west")
        # 摘除 fixture → 对应区消失
        (self.status_dir / "acme.json").unlink()
        code, agg = self.req("GET", "/api/pools")
        self.assertEqual({p["provider"] for p in agg["providers"]}, {"prized", "kaggle"})
        code, _body = self.req("GET", "/api/pools/acme")
        self.assertEqual(code, 404)

    def test_aggregate_stale_marked_degraded(self):
        self.login()
        now = time.time()
        ps.publish_status("acme", kind="leased", status_dir=self.status_dir, now=now - 1000,
                          backends=[{"name": "acme-1", "state": "active", "health_ok": True}])
        code, agg = self.req("GET", "/api/pools")
        self.assertEqual(code, 200, agg)
        acme = next(p for p in agg["providers"] if p["provider"] == "acme")
        self.assertTrue(acme["stale"])
        self.assertTrue(acme["degraded"])
        self.assertTrue(acme["leases"][0]["degraded"])

    def test_aggregate_legacy_compat_mapping(self):
        self.login()
        base = Path(self._tmp.name)
        Path(self.pools_paths.kaggle_state_file).write_text(json.dumps({
            "version": 1, "updated": 1,
            "leases": {"L1": {"id": "L1", "account": "balsercamps",
                              "backend": "kaggle-balsercamps", "status": "active",
                              "started": 100, "expires_at": 9999999999}},
        }))
        Path(self.pools_paths.kaggle_budget_file).write_text(json.dumps(
            {"day": "20261206", "accounts": {"balsercamps": 3}}))
        code, agg = self.req("GET", "/api/pools")
        self.assertEqual(code, 200, agg)
        # legacy 字段原样保留
        legacy_card = agg["legacy"]["kaggle"]["leases"][0]
        self.assertEqual(legacy_card["budget"], {"day": "20261206", "used": 3, "limit": 10})
        self.assertEqual(legacy_card["register"]["timeout_s"], 5400)
        # 兼容映射进冻结契约 providers（无 status 文档时由 legacy 卡转换）
        kaggle = next(p for p in agg["providers"] if p["provider"] == "kaggle")
        self.assertEqual(kaggle["kind"], "leased")
        backend = kaggle["backends"][0]
        self.assertEqual(backend["name"], "kaggle-balsercamps")
        self.assertEqual(backend["balance"]["amount"], 7.0)
        self.assertEqual(backend["balance"]["currency"], "starts")
        # 空池不制造 provider 列（modelscope 无后端不在 providers 中，但 legacy 映射在）
        self.assertNotIn("modelscope", {p["provider"] for p in agg["providers"]})

    def test_aggregate_requires_auth(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/pools")
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 401)

    def test_aggregate_discovered_kaggle_inherits_legacy_faces(self):
        self.login()
        now = int(time.time())
        Path(self.pools_paths.kaggle_state_file).write_text(json.dumps({
            "version": 1, "updated": now,
            "leases": {"balsercamps/k1": {"id": "balsercamps/k1", "account": "balsercamps",
                                          "backend": "kaggle-balsercamps", "status": "active",
                                          "since_push": now - 600, "expires_at": now + 3600}},
        }))
        Path(self.pools_paths.kaggle_budget_file).write_text(json.dumps(
            {"day": "20261206", "accounts": {"balsercamps": 3}}))
        self.publish_fixtures(float(now))
        code, agg = self.req("GET", "/api/pools")
        self.assertEqual(code, 200, agg)
        by_name = {p["provider"]: p for p in agg["providers"]}
        kaggle_card = by_name["kaggle"]["leases"][0]
        self.assertEqual(kaggle_card["controls"], {"stop": True, "takeover": True, "sentinel": True})
        self.assertEqual(kaggle_card["budget"], {"day": "20261206", "used": 3, "limit": 10})
        self.assertEqual(kaggle_card["register"]["since_push"], now - 600)
        self.assertEqual(kaggle_card["register"]["timeout_s"], 5400)
        self.assertEqual(by_name["kaggle"].get("legacy_key"), "kaggle")
        prized_card = by_name["prized"]["leases"][0]
        self.assertIsNone(prized_card["register"])
        self.assertEqual(prized_card["readiness"],
                         {"health_200": True, "real_session": True, "migration_gate": True})
        self.assertEqual(prized_card["controls"], {"stop": False, "takeover": False, "sentinel": False})
        acme_card = by_name["acme"]["leases"][0]
        self.assertEqual(acme_card["controls"], {"stop": False, "takeover": False, "sentinel": False})


class F1AggregateFallbackTest(unittest.TestCase):
    """3556 F1 回归：discovered 条目缺 controls/budget/REGISTER 面时回退 legacy。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.now = int(time.time())
        self.paths = ap.PoolPaths(
            kaggle_state_file=str(self.base / "kaggle-lease-state.json"),
            modelscope_state_file=str(self.base / "modelscope-lease-state.json"),
            kaggle_budget_file=str(self.base / "kaggle-budget.json"),
            modelscope_budget_file=str(self.base / "modelscope-budget.json"),
            survival_state_file=str(self.base / "colab-lease.json"),
            kaggle_accounts_file=str(self.base / "kaggle-accounts.json"),
            modelscope_sites_file=str(self.base / "modelscope-accounts.json"),
            sentinel_marker_file=str(self.base / "none-sentinel.json"),
            provider_status_dir=str(self.base / "provider-status"),
        )

    def tearDown(self):
        self._tmp.cleanup()

    def _agg_card(self, agg, provider):
        entry = next(p for p in agg["providers"] if p["provider"] == provider)
        return entry, entry["leases"][0]

    def test_f1_kaggle_controller_discovered_inherits_legacy(self):
        now = float(self.now)
        Path(self.paths.kaggle_state_file).write_text(json.dumps({"version": 1, "leases": {"owner/k1": {
            "id": "owner/k1", "backend": "kaggle-acct", "account": "acct", "status": "active",
            "role": "active", "expires_at": self.now + 1800, "since_push": self.now - 600,
            "probe_failures": 0, "queue_latency_s": 42, "site": "x"}}}))
        Path(self.paths.kaggle_accounts_file).write_text(json.dumps(
            {"accounts": [{"slug": "acct", "max_starts_per_day": 10}]}))
        Path(self.paths.kaggle_budget_file).write_text(json.dumps(
            {"day": "d", "accounts": {"acct": 3}}))

        class _Store:
            def __init__(self, now_ts):
                self._now_ts = now_ts
            def all(self):
                return [{"id": "owner/k1", "backend": "kaggle-acct", "account": "acct",
                         "status": "active", "role": "active",
                         "expires_at": self._now_ts + 1800, "probe_failures": 0}]

        class _Budget:
            def remaining(self, slug, _now, limit=None):
                return 7
        ctrl = object.__new__(kl.KaggleLeaseController)
        ctrl.store, ctrl.budget = _Store(self.now), _Budget()
        ctrl.cfg = kl.KaggleLeaseConfig(state_dir=str(self.base))
        ctrl._session_count = lambda rec: 1
        ctrl._last_error = ""
        ctrl._publish_provider_status(now)
        legacy = {"kaggle": ap.snapshot_pool("kaggle", self.paths, now)}
        agg = ap.aggregate_pool_snapshots(self.paths, legacy, now=now)
        entry, card = self._agg_card(agg, "kaggle")
        self.assertEqual(entry.get("legacy_key"), "kaggle")
        self.assertEqual(card["controls"], {"stop": True, "takeover": True, "sentinel": True})
        self.assertEqual(card["budget"], {"day": "d", "used": 3, "limit": 10})
        self.assertEqual(card["register"]["since_push"], self.now - 600)
        self.assertEqual(card["register"]["timeout_s"], 5400)
        self.assertEqual(card["balance"], {"amount": 7.0, "currency": "starts", "runway_h": None})
        self.assertEqual(card["queue_latency_s"], 42)
        self.assertEqual(card["account"], "acct")

    def test_f1_modelscope_discovered_inherits_legacy(self):
        now = float(self.now)
        Path(self.paths.modelscope_state_file).write_text(json.dumps({"version": 1, "leases": {"o/ms1": {
            "id": "o/ms1", "backend": "ms-acct", "account": "macct", "status": "active",
            "expires_at": self.now + 1800, "since_push": self.now - 300, "site": "cn"}}}))
        Path(self.paths.modelscope_sites_file).write_text(json.dumps(
            {"accounts": [{"slug": "macct", "max_deploys_per_day": 20}]}))
        Path(self.paths.modelscope_budget_file).write_text(json.dumps(
            {"day": "d", "accounts": {"macct": 2}}))
        ps.publish_status("modelscope", kind="leased", status_dir=self.paths.provider_status_dir,
                          now=now, backends=[{"name": "ms-acct", "state": "active", "health_ok": True,
                                               "instance_id": "o/ms1",
                                               "lease": {"role": "active", "expires_at": self.now + 1800},
                                               "balance": {"amount": 18, "currency": "starts", "runway_h": None}}])
        legacy = {"modelscope": ap.snapshot_pool("modelscope", self.paths, now)}
        agg = ap.aggregate_pool_snapshots(self.paths, legacy, now=now)
        entry, card = self._agg_card(agg, "modelscope")
        self.assertEqual(entry.get("legacy_key"), "modelscope")
        self.assertEqual(card["controls"], {"stop": True, "takeover": True, "sentinel": True})
        self.assertEqual(card["budget"], {"day": "d", "used": 2, "limit": 20})
        self.assertEqual(card["register"]["since_push"], self.now - 300)
        self.assertEqual(card["register"]["timeout_s"], 1800)
        self.assertEqual(card["site"], "cn")

    def test_f1_survival_colab_alias_discovered_inherits_legacy(self):
        now = float(self.now)
        Path(self.paths.survival_state_file).write_text(json.dumps({"version": 1, "leases": {"lease1": {
            "id": "lease1", "backend": "colab-b1", "account": "main", "status": "active",
            "expires_at": self.now + 1800, "since_push": self.now - 120}}}))
        ps.publish_status("colab", kind="leased", status_dir=self.paths.provider_status_dir, now=now,
                          backends=[{"name": "colab-b1", "state": "active", "health_ok": True,
                                     "instance_id": "lease1",
                                     "lease": {"role": "active", "expires_at": self.now + 1800}}])
        legacy = {"survival": ap.snapshot_pool("survival", self.paths, now)}
        agg = ap.aggregate_pool_snapshots(self.paths, legacy, now=now)
        entry, card = self._agg_card(agg, "colab")
        self.assertEqual(entry.get("legacy_key"), "survival")
        self.assertEqual(card["controls"], {"stop": True, "takeover": True, "sentinel": True})
        self.assertEqual(card["register"]["since_push"], self.now - 120)
        self.assertEqual(card["register"]["timeout_s"], 5400)

    def test_f1_discovered_own_faces_win_over_legacy(self):
        card = {"id": "L1", "backend": "b1", "kind": "leased",
                "controls": {"stop": True, "takeover": False, "sentinel": False},
                "budget": {"day": "x", "used": 1, "limit": 99},
                "register": {"timeout_s": 5, "since_push": 111, "deadline": 222},
                "balance": {"amount": 1, "currency": "USD", "runway_h": 2}}
        legacy = {"id": "L1", "backend": "b1", "kind": "leased",
                  "controls": {"stop": True, "takeover": True, "sentinel": True},
                  "budget": {"day": "d", "used": 9, "limit": 10},
                  "register": {"timeout_s": 5400, "since_push": 999, "deadline": 1000},
                  "balance": {"amount": 9, "currency": "starts", "runway_h": None}}
        merged = ap._apply_legacy_faces(card, legacy)
        self.assertEqual(merged["controls"], card["controls"])
        self.assertEqual(merged["budget"], card["budget"])
        self.assertEqual(merged["register"], card["register"])
        self.assertEqual(merged["balance"], card["balance"])
        resident = dict(card, kind="resident", register=None)
        self.assertIsNone(ap._apply_legacy_faces(resident, legacy)["register"])

    def test_f1_unmatched_discovered_lease_not_inherited(self):
        now = float(self.now)
        ps.publish_status("kaggle", kind="leased", status_dir=self.paths.provider_status_dir, now=now,
                          backends=[{"name": "b1", "state": "active", "instance_id": "L1"},
                                    {"name": "b2", "state": "active", "instance_id": "L2"}])
        legacy = {"kaggle": {"provider": "kaggle", "leases": [{
            "id": "L1", "backend": "b1", "account": "acct",
            "controls": {"stop": True, "takeover": True, "sentinel": True},
            "budget": {"day": "d", "used": 3, "limit": 10},
            "register": {"timeout_s": 5400, "since_push": self.now - 60, "deadline": self.now + 5340},
        }]}}
        agg = ap.aggregate_pool_snapshots(self.paths, legacy, now=now)
        entry = next(p for p in agg["providers"] if p["provider"] == "kaggle")
        by_id = {c["id"]: c for c in entry["leases"]}
        self.assertEqual(by_id["L1"]["controls"], {"stop": True, "takeover": True, "sentinel": True})
        self.assertEqual(by_id["L1"]["budget"], {"day": "d", "used": 3, "limit": 10})
        self.assertEqual(by_id["L1"]["register"]["since_push"], self.now - 60)
        self.assertEqual(by_id["L2"]["controls"], {"stop": False, "takeover": False, "sentinel": False})
        self.assertEqual(by_id["L2"]["budget"]["limit"], 0)
        self.assertEqual(by_id["L2"]["register"]["since_push"], 0)


class UiGrepGateTest(unittest.TestCase):
    def test_admin_ui_no_provider_literals(self):
        src = UI_HTML.read_text()
        hits = re.findall(r"(?i)\b(kaggle|modelscope|survival|prized|acme)\b", src)
        self.assertEqual(hits, [], f"admin_ui.html 含 provider 字面量: {hits}")
        self.assertNotIn("POOL_NAMES", src)
        self.assertIn("api('/api/pools')", src)
        self.assertIn("id=\"residentGrid\"", src)

    def test_pool_card_node_behaviour(self):
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node:
            self.skipTest("node 不可用，跳过 JS 行为证据（静态断言已覆盖）")
        src = UI_HTML.read_text()

        def extract(needle, offset=0):
            start = src.index(needle)
            param_open = src.index("(", start)
            depth = 0
            i = param_open
            while True:
                if src[i] == "(":
                    depth += 1
                elif src[i] == ")":
                    depth -= 1
                    if depth == 0:
                        break
                i += 1
            open_brace = src.index("{", i)
            depth = 0
            i = open_brace
            in_str = None
            while i < len(src):
                ch = src[i]
                if in_str:
                    if ch == in_str and src[i - 1] != "\\":
                        in_str = None
                elif ch in "\"'`":
                    in_str = ch
                elif ch == "/" and src[i + 1:i + 2] == "/":
                    nl = src.index("\n", i)
                    i = nl
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        return src[start:i + 1]
                i += 1
            raise AssertionError(f"unbalanced {needle}")

        snippet = "\n".join([
            "const esc = (v) => String(v ?? '');",
            "const pill = (t, c) => '[' + t + ':' + c + ']';",
            extract("function fmtDur("),
            extract("function fmtNum("),
            extract("function leaseRemainingLabel("),
            extract("function poolCardHtml("),
            """
const resident = poolCardHtml({provider:'prized', id:'i-1', account:'prized-eu-1',
  kind:'resident', state:'active', status_text:'在线', health_ok:true,
  sessions:{active:2,max:4}, balance:{amount:42.5,currency:'USD',runway_h:36},
  readiness:{health_200:true, real_session:true, migration_gate:true},
  controls:{}, budget:{used:0,limit:0}});
const leased = poolCardHtml({provider:'kaggle', id:'L1', account:'a1',
  kind:'leased', status:'active', status_text:'在线', register:{since_push:1,deadline:2,timeout_s:5400},
  budget:{used:3,limit:10}, balance:{amount:7,currency:'starts',runway_h:null},
  controls:{stop:true,takeover:true,sentinel:true}, sentinel:true});
console.log(resident);
console.log(leased);
""",
        ])
        with tempfile.TemporaryDirectory() as td:
            script = Path(td) / "card.mjs"
            script.write_text(snippet)
            proc = subprocess.run([node, str(script)], capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = proc.stdout
        self.assertIn("就绪三件套", out)
        self.assertIn("余额 42.5 USD", out)
        self.assertIn("可运行 36h", out)
        self.assertNotIn("data-act", out.split("kaggle")[0].split("prized")[-1]
                         if "prized" in out else out)
        self.assertIn("REGISTER", out)
        self.assertIn("哨兵", out)
        self.assertIn("data-act=\"stop\"", out)


if __name__ == "__main__":
    unittest.main()
