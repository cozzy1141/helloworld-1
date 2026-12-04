#!/usr/bin/env python3
"""租约池区定向单测：fixture 解析 / 标记双格式 round-trip / 导入校验 / 未鉴权 401。

离线：池路径全部指向临时目录，探针用假函数，不碰真实网络与家目录。
"""

from __future__ import annotations

import http.client
import json
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import admin_app as aa  # noqa: E402
import admin_pools as ap  # noqa: E402
import cred  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"


class StubLeaseManager:
    """survival 池的假 LeaseManager：只实现池区用到的三个方法。"""

    def __init__(self):
        self.rows = []
        self.stopped = []
        self.drained = []

    def list(self):
        return [dict(r) for r in self.rows]

    def stop(self, lease_id, *, force_unassign=False, reason="", async_=True):
        self.stopped.append((lease_id, reason))
        return {"id": lease_id, "status": "stopping", "reason": reason}

    def mark_draining(self, lease_id):
        self.drained.append(lease_id)
        return {"id": lease_id, "draining": True}


class AdminPoolsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        self.vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        self.store = sch.StateStore(base / "state.json")
        self.store.upsert(sch.Account(slug="primary", email="p@x"))
        self.uploads = upload_store.UploadStore(base / "uploads")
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
        )
        Path(self.pools_paths.kaggle_accounts_file).write_text(json.dumps({
            "version": 1, "max_starts_per_day": 10,
            "accounts": [{"slug": "balsercamps", "username": "balsercamps",
                          "token_file": "x", "enabled": True, "max_starts_per_day": 10}],
        }))
        Path(self.pools_paths.modelscope_sites_file).write_text(json.dumps({
            "version": 1, "max_deploys_per_day": 20, "sites": {}, "accounts": [],
        }))
        self.probe_calls = []

        def fake_probe(provider, entry):
            self.probe_calls.append((provider, entry["slug"]))
            return (entry["token"] != "bad-token-000", "fake")

        self.leases_stub = StubLeaseManager()
        self.app = aa.App(
            vault=self.vault, store=self.store, uploads=self.uploads,
            token_for=lambda slug: f"token-{slug}",
            run_code=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            cpu_run=lambda *a, **k: {"stdout": "", "stderr": "", "exit_code": 0},
            min_interval_s=0.0, job_timeout=30, cpu_timeout=5,
            cpu_work_root=base / "work",
            lease_manager=self.leases_stub,
            pools_paths=self.pools_paths,
            pool_probe=fake_probe,
        )
        self.audit_path = base / "audit.jsonl"
        self._orig_audit = aa.AUDIT_PATH
        aa.AUDIT_PATH = self.audit_path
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

    def req(self, method, path, body=None, csrf=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = {"Content-Type": "application/json"}
        if csrf:
            hdrs[aa.CSRF_HEADER] = "1"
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

    def write_kg(self, leases, marker=None, budget=None):
        Path(self.pools_paths.kaggle_state_file).write_text(
            json.dumps({"version": 1, "updated": 1, "leases": leases}))
        if marker is not None:
            Path(self.pools_paths.sentinel_marker_file).write_text(json.dumps(marker))
        if budget is not None:
            Path(self.pools_paths.kaggle_budget_file).write_text(json.dumps(budget))

    def audit_events(self):
        if not self.audit_path.exists():
            return []
        return [json.loads(l).get("event") for l in self.audit_path.read_text().splitlines()]
