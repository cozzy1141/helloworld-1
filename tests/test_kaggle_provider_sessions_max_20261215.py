#!/usr/bin/env python3
"""Kaggle provider-status ``sessions.max`` 上报口径回归。

背景：bridge dash 概览会话聚合已合入，但 ``provider-status/kaggle.json``
仍把 ``sessions.max`` 写死为 0，provider-only 卡片分母恒为 0。本文件锁定：

1. 有真实容量来源（执行端 /v1/health.max_sessions / relay 策略 sessions.max /
   账号调度配置 max_concurrent）时，max 上报真实正整数；
2. 无真实来源时 max 为 ``null``（不是 0）；
3. 既有 provider-status 字段/事件不回归。
"""

from __future__ import annotations

import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402
import provider_status as ps  # noqa: E402

T0 = 1_800_000_000


class _Store:
    def __init__(self, rows: list[dict]):
        self._rows = rows

    def all(self) -> list[dict]:
        return [dict(row) for row in self._rows]


class _Budget:
    def remaining(self, slug: str, now: float, limit=None) -> int:
        return 7


def _controller(
    tmp_path: Path,
    rows: list[dict],
    *,
    accounts: list[kl.KaggleAccount] | None = None,
    health_ports: dict[str, int] | None = None,
):
    ctrl = object.__new__(kl.KaggleLeaseController)
    ctrl.store = _Store(rows)
    ctrl.budget = _Budget()
    ctrl.accounts = accounts or []
    ctrl.cfg = kl.KaggleLeaseConfig(
        state_dir=str(tmp_path),
        health_backend_ports=dict(health_ports or {}),
        health_relay_status_path=str(tmp_path / "missing-relay-status.json"),
        health_probe_timeout_s=0.5,
    )
    ctrl._session_count = lambda rec: int(rec.get("_active", 0))
    ctrl._relay_health_probe = lambda rec: True
    ctrl._last_error = ""
    return ctrl


def _row(
    *,
    account: str = "balsercamps",
    slot: int = 0,
    backend: str = "",
    active: int = 2,
) -> dict:
    rid = f"{account}/bridge-kaggle-{account}-{slot + 1}-20261215T000000"
    return {
        "id": rid,
        "account": account,
        "slot": slot,
        "backend": backend or kl.backend_name(account, slot),
        "status": kl.LEASE_ACTIVE,
        "role": "active",
        "expires_at": T0 + 3600,
        "started": T0 - 3600,
        "probe_failures": 0,
        "_active": active,
    }


def _publish(ctrl, tmp_path: Path, now: float = T0) -> dict:
    ctrl._publish_provider_status(now)
    return json.loads((tmp_path / "provider-status" / "kaggle.json").read_text())


def _no_health(monkeypatch) -> None:
    monkeypatch.setattr(
        kl, "fetch_relay_health", lambda host, port, timeout_s=3.0: (0, None, "test")
    )


def _health_server(payload: dict):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):  # noqa: D401
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def test_sessions_max_uses_relay_health_capacity(tmp_path, monkeypatch):
    """执行端 /v1/health.max_sessions 是真实容量，优先于模板/账号配置。"""
    server, thread = _health_server({"ok": True, "sessions": 1, "max_sessions": 7})
    try:
        port = int(server.server_address[1])
        acct = kl.KaggleAccount(slug="balsercamps", max_concurrent=5)
        ctrl = _controller(
            tmp_path,
            [_row(account="balsercamps", active=1)],
            accounts=[acct],
            health_ports={"kaggle-balsercamps": port},
        )
        doc = _publish(ctrl, tmp_path)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
    backend = doc["backends"][0]
    assert backend["sessions"] == {"active": 1, "max": 7}


def test_sessions_max_uses_relay_policy_when_health_unavailable(tmp_path, monkeypatch):
    """relay 探针拿不到时，用注册策略模板的 sessions.max（真实声明值）。"""
    _no_health(monkeypatch)
    acct = kl.KaggleAccount(slug="balsercamps", max_concurrent=5)
    ctrl = _controller(
        tmp_path,
        [_row(account="balsercamps")],
        accounts=[acct],
        health_ports={},
    )
    doc = _publish(ctrl, tmp_path)
    assert doc["backends"][0]["sessions"]["max"] == 2


def test_sessions_max_uses_account_max_concurrent_when_no_policy(tmp_path, monkeypatch):
    """无 relay 健康/策略来源时，回退到账号调度配置 max_concurrent。"""
    _no_health(monkeypatch)
    acct = kl.KaggleAccount(slug="freshacct", max_concurrent=4)
    ctrl = _controller(
        tmp_path,
        [_row(account="freshacct", backend="kaggle-freshacct")],
        accounts=[acct],
        health_ports={},
    )
    doc = _publish(ctrl, tmp_path)
    assert doc["backends"][0]["sessions"]["max"] == 4


def test_sessions_max_is_null_not_zero_without_capacity_source(tmp_path, monkeypatch):
    """任何真实容量来源都没有时上报 null，绝不写 0。"""
    _no_health(monkeypatch)
    ctrl = _controller(
        tmp_path,
        [_row(account="ghost", slot=0, backend="kaggle-ghost")],
        accounts=[],
        health_ports={},
    )
    doc = _publish(ctrl, tmp_path)
    sessions = doc["backends"][0]["sessions"]
    assert "max" in sessions
    assert sessions["max"] is None
    assert sessions["max"] != 0


def test_provider_status_normalization_preserves_null_and_real_max(tmp_path):
    doc = ps.publish_status(
        "kaggle",
        kind="leased",
        status_dir=tmp_path,
        now=T0,
        backends=[
            {"name": "unknown", "state": "active", "health_ok": True,
             "sessions": {"active": 1}},
            {"name": "legacy-zero", "state": "active", "health_ok": True,
             "sessions": {"active": 0, "max": 0}},
            {"name": "known", "state": "active", "health_ok": True,
             "sessions": {"active": 1, "max": 6}},
        ],
    )
    by_name = {b["name"]: b for b in doc["backends"]}
    assert by_name["unknown"]["sessions"] == {"active": 1, "max": None}
    assert by_name["legacy-zero"]["sessions"] == {"active": 0, "max": None}
    assert by_name["known"]["sessions"] == {"active": 1, "max": 6}


def test_kaggle_provider_status_existing_fields_not_regressed(tmp_path, monkeypatch):
    """修复 sessions.max 不改变既有契约字段、事件与逐槽命名。"""
    _no_health(monkeypatch)
    acct = kl.KaggleAccount(slug="balsercamps", max_concurrent=5)
    rows = [
        _row(account="balsercamps", slot=0, active=2),
        _row(account="balsercamps", slot=1, active=0),
    ]
    ctrl = _controller(tmp_path, rows, accounts=[acct], health_ports={})
    doc = _publish(ctrl, tmp_path)
    assert doc["provider"] == "kaggle"
    assert doc["kind"] == "leased"
    assert doc["updated_at"] == int(T0)
    assert len(doc["backends"]) == 2
    assert [b["name"] for b in doc["backends"]] == [
        "kaggle-balsercamps",
        "kaggle-balsercamps-2",
    ]
    first = doc["backends"][0]
    assert first["state"] == "active"
    assert first["health_ok"] is True
    assert first["sessions"] == {"active": 2, "max": 2}
    assert first["lease"] == {"role": "active", "remaining_s": 3600,
                              "expires_at": T0 + 3600}
    assert first["balance"] == {"amount": 7.0, "currency": "starts",
                                "runway_h": None}
    assert first["instance_id"] == rows[0]["id"]
    assert first["load"] is None and first["mem_pct"] is None
    assert first["region"] == "" and first["size"] == ""
    events = doc["events"]
    assert any(e["event"] == "onboard" and e["backend"] == "kaggle-balsercamps"
               for e in events)
    assert any(e["event"] == "health" and e["instance_id"] == rows[0]["id"]
               for e in events)
