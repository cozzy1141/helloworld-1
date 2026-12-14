#!/usr/bin/env python3
"""控制台移除魔搭（ModelScope）展示层：口令门禁 + HTTP + 页面渲染定向单测。

契约：
- /api/pools 仍完整返回 modelscope 数据（后端契约不变），只多一条
  ``ui.hidden_providers`` 呈现提示；
- admin_ui.html 按提示过滤，页面只画 colab + kaggle，且不再有「状态过期」徽标；
- admin_ui.html 保持 provider 字面量零命中（展示层 discovery 驱动）。

离线：全部临时目录/假 LeaseManager，不碰真实网络、凭据或家目录状态。
"""

from __future__ import annotations

import http.client
import json
import shutil
import subprocess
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
import provider_status as ps  # noqa: E402
import scheduler as sch  # noqa: E402
import uploads as upload_store  # noqa: E402

PASSWORD = "test-password-123"
UI_HTML = ROOT / "harness" / "admin_ui.html"
HIDDEN_PROVIDER = "modelscope"  # 被测的「消失」对象（仅测试侧可写死）


class _StubLeaseManager:
    def __init__(self):
        self.rows = []

    def list(self):
        return [dict(r) for r in self.rows]

    def stop(self, lease_id, *, force_unassign=False, reason="", async_=True):
        return {"id": lease_id, "status": "stopping"}

    def mark_draining(self, lease_id):
        return {"id": lease_id, "draining": True}


class _ConsoleFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        base = Path(self._tmp.name)
        vault = cred.Vault.init(path=base / "vault.json", key_path=base / "master.key")
        store = sch.StateStore(base / "state.json")
        store.upsert(sch.Account(slug="primary", email="p@x"))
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
        self.app = aa.App(
            vault=vault, store=store, uploads=upload_store.UploadStore(base / "uploads"),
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
        return resp.status, data

    def login(self):
        code, _ = self.req("POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(code, 200)

    def publish(self, now):
        """colab（lease 在场）+ kaggle（lease 在场）+ modelscope（0 条 · 过期）。"""
        ps.publish_status("colab", kind="leased", status_dir=self.status_dir, now=now,
                          backends=[{"name": "colab-a", "state": "active", "health_ok": True,
                                     "instance_id": "colab/L1"}])
        ps.publish_status("kaggle", kind="leased", status_dir=self.status_dir, now=now,
                          backends=[{"name": "kaggle-b", "state": "active", "health_ok": True,
                                     "instance_id": "kaggle/L2"}])
        # 过期 + 空池：正是用户在控制台看到的「状态过期 · 0 条 · 暂无在场后端」
        ps.publish_status(HIDDEN_PROVIDER, kind="leased", status_dir=self.status_dir,
                          now=now - ps.STALE_S - 600, backends=[])


class ApiContractTest(_ConsoleFixture):
    def test_aggregate_still_carries_hidden_provider_and_ui_hint(self):
        self.login()
        self.publish(time.time())
        code, raw = self.req("GET", "/api/pools")
        self.assertEqual(code, 200)
        agg = json.loads(raw)
        # 契约不变：被隐藏 provider 的数据照旧返回
        names = {p["provider"] for p in agg["providers"]}
        self.assertEqual(names, {"colab", "kaggle", HIDDEN_PROVIDER})
        hidden_pool = next(p for p in agg["providers"] if p["provider"] == HIDDEN_PROVIDER)
        self.assertTrue(hidden_pool["stale"])
        self.assertEqual(hidden_pool["leases"], [])
        # 只多一条呈现提示
        self.assertEqual(agg["ui"]["hidden_providers"], [HIDDEN_PROVIDER])
        # 单池端点与池操作契约不变
        code, snap = self.req("GET", f"/api/pools/{HIDDEN_PROVIDER}")
        self.assertEqual(code, 200, snap)
        self.assertEqual(json.loads(snap)["provider"], HIDDEN_PROVIDER)

    def test_hidden_policy_is_not_in_ui_source(self):
        """展示层不含 provider 字面量：隐藏名单只在后端配置。"""
        src = UI_HTML.read_text(encoding="utf-8")
        self.assertNotIn(HIDDEN_PROVIDER, src.lower())
        self.assertNotIn("魔搭", src)
        self.assertNotIn("状态过期", src)
        self.assertIn("ui.hidden_providers", src)

    def test_served_page_has_no_modelscope_copy(self):
        self.login()
        code, body = self.req("GET", "/")
        self.assertEqual(code, 200)
        html = body.decode("utf-8")
        for token in ("modelscope", "ModelScope", "魔搭", "状态过期"):
            self.assertNotIn(token, html)


class PoolRenderNodeTest(unittest.TestCase):
    """真跑抽取出来的 renderPools/visiblePools：页面分区只剩 colab + kaggle。"""

    def _run(self, agg):
        node = shutil.which("node")
        if not node:
            self.skipTest("node 不可用，跳过 JS 行为证据（静态断言已覆盖）")
        src = UI_HTML.read_text(encoding="utf-8")
        # 合并 console-lease-list lane 后，renderPools 依赖其显示层辅助函数
        # （fmtHMS/leaseStatus/splitLeases/poolColumnHtml 等），故抽取范围前移到
        # 最早的公共辅助函数，仍只截取纯函数声明区到 refreshPools 之前。
        chunk = src[src.index("function fmtHMS("):src.index("async function refreshPools(")]
        snippet = "\n".join([
            "const els = {};",
            "const mk = (id) => (els[id] = { innerHTML: '', textContent: '', value: '', options: [] });",
            "['#poolGrid','#residentGrid','#poolImportProvider','#poolsSummary','#residentSummary']",
            "  .forEach(mk);",
            "const $ = (s) => els[s] || null;",
            "const state = {};",
            "const esc = (v) => String(v ?? '').replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
            "const pill = (t, c) => '[' + t + ':' + c + ']';",
            chunk,
            "const agg = " + json.dumps(agg) + ";",
            "renderPools(agg);",
            "console.log(JSON.stringify({",
            "  pool: els['#poolGrid'].innerHTML,",
            "  resident: els['#residentGrid'].innerHTML,",
            "  summary: els['#poolsSummary'].textContent,",
            "  imports: els['#poolImportProvider'].innerHTML,",
            "  visible: visiblePools(agg).map(p => p.provider),",
            "  importable: visibleImportProviders(agg),",
            "}));",
        ])
        with tempfile.TemporaryDirectory() as td:
            script = Path(td) / "pools.mjs"
            script.write_text(snippet, encoding="utf-8")
            proc = subprocess.run([node, str(script)], capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return json.loads(proc.stdout)

    @staticmethod
    def _agg():
        stale_ts = int(time.time()) - ps.STALE_S - 600
        return {
            "generated_at": int(time.time()),
            "providers": [
                {"provider": "colab", "kind": "leased", "stale": False, "leases": [
                    {"provider": "colab", "id": "L1", "account": "colab-a", "kind": "leased",
                     "status": "active", "status_text": "在线", "controls": {"stop": True}}]},
                {"provider": "kaggle", "kind": "leased", "stale": False, "leases": [
                    {"provider": "kaggle", "id": "L2", "account": "kaggle-b", "kind": "leased",
                     "status": "active", "status_text": "在线", "controls": {"stop": True}}]},
                {"provider": HIDDEN_PROVIDER, "kind": "leased", "stale": True,
                 "generated_at": stale_ts, "leases": []},
            ],
            "events": [],
            "legacy": {},
            "importable_providers": ["kaggle", HIDDEN_PROVIDER],
            "ui": {"hidden_providers": [HIDDEN_PROVIDER]},
        }

    def test_page_renders_only_colab_and_kaggle(self):
        out = self._run(self._agg())
        pool = out["pool"]
        self.assertEqual(out["visible"], ["colab", "kaggle"])
        self.assertEqual(out["importable"], ["kaggle"])
        self.assertIn("colab", pool)
        self.assertIn("kaggle", pool)
        self.assertIn("colab-a", pool)
        self.assertIn("kaggle-b", pool)
        self.assertNotIn(HIDDEN_PROVIDER, pool)
        self.assertNotIn("状态过期", pool)
        self.assertNotIn("暂无在场后端", pool)  # 空+过期的魔搭分区不再占位
        self.assertNotIn(HIDDEN_PROVIDER, out["imports"])
        self.assertIn("2 个 provider 在场", out["summary"])

    def test_rendering_without_ui_hint_is_unchanged(self):
        """老后端（无 ui 提示）时行为不变：不误伤在场 provider。"""
        agg = self._agg()
        agg.pop("ui")
        out = self._run(agg)
        self.assertEqual(out["visible"], ["colab", "kaggle", HIDDEN_PROVIDER])
        self.assertEqual(out["importable"], ["kaggle", HIDDEN_PROVIDER])


if __name__ == "__main__":
    unittest.main()
