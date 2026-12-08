#!/usr/bin/env python3
"""Kaggle tunnel 死主机修复的确定性断言（2026-12-08）。

事故：gen8 claim 4/4 但 serve 从未到 relay——claim meta tunnel 指向
kaggle-relay.stickland.top（无 DNS）。本文件只做离线、无 sleep/retry/skip 的
硬断言：配置文件值、bootstrap 默认值、backend_tunnel 解析与兜底。

不触网、不起真进程：DNS/端点存活证据写进 reports/kaggle-tunnel-host-20261208.md，
测试本身只锁定“代码里不再出现死主机”这一确定性事实。
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

EXPECTED_KAGGLE_TUNNEL = "wss://code.stickland.top/v1/tunnel/register-kaggle"
EXPECTED_GENERIC_TUNNEL = "wss://code.stickland.top/v1/tunnel/register"
DEAD_HOSTS = ("kaggle-relay.stickland.top", "colab-relay.stickland.top")

import admin_app as aa  # noqa: E402
import executor_lease as lease  # noqa: E402


def test_executor_kaggle_json_tunnel_is_live_code_host():
    """requirement 1: executor-kaggle.json 的 tunnel 必须是存活的 register-kaggle。"""
    doc = json.loads((ROOT / "harness" / "executor-kaggle.json").read_text(encoding="utf-8"))
    assert doc["tunnel"] == EXPECTED_KAGGLE_TUNNEL
    assert all(host not in doc["tunnel"] for host in DEAD_HOSTS)


def test_bootstrap_default_relay_url_is_live_code_host(monkeypatch: pytest.MonkeyPatch):
    """requirement 2: bootstrap 的 BRIDGE_RELAY_URL 默认值必须是同一个存活端点。"""
    monkeypatch.delenv("BRIDGE_RELAY_URL", raising=False)
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_tunnel_host", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert mod.RELAY_URL == EXPECTED_KAGGLE_TUNNEL
    assert all(host not in mod.RELAY_URL for host in DEAD_HOSTS)


def _app_with_relay(relay_url: str):
    """只为 backend_tunnel 这个纯函数构造最小 self，不起服务、不建 vault。"""
    app = object.__new__(aa.App)
    app.lease_config = SimpleNamespace(relay_url=relay_url)
    return app


def test_backend_tunnel_kaggle_resolves_to_code_host():
    """requirement 4: backend_tunnel('kaggle') 必须从 executor-kaggle.json 读到 code-host。"""
    app = _app_with_relay(EXPECTED_GENERIC_TUNNEL)
    assert app.backend_tunnel("kaggle") == EXPECTED_KAGGLE_TUNNEL


def test_backend_tunnel_kaggle_fallback_never_uses_dead_or_generic_host(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """executor-kaggle.json 缺失时末级回退也必须落到 register-kaggle。"""
    app = _app_with_relay(EXPECTED_GENERIC_TUNNEL)
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    assert app.backend_tunnel("kaggle") == lease.DEFAULT_KAGGLE_RELAY_URL
    assert app.backend_tunnel("kaggle") == EXPECTED_KAGGLE_TUNNEL


def test_default_relay_url_is_live_code_host():
    """requirement 3: 共享 DEFAULT_RELAY_URL 不得再指向无 DNS 的 colab-relay。"""
    assert lease.DEFAULT_RELAY_URL == EXPECTED_GENERIC_TUNNEL
    assert all(host not in lease.DEFAULT_RELAY_URL for host in DEAD_HOSTS)


def test_modelscope_relay_fallback_is_live_code_host():
    """同批扫描发现的 modelscope 默认值同样不得落死主机。"""
    import modelscope_lease as ms

    cfg = ms.MsLeaseConfig()
    assert cfg.relay_fallback == EXPECTED_GENERIC_TUNNEL
    assert all(host not in cfg.relay_fallback for host in DEAD_HOSTS)
