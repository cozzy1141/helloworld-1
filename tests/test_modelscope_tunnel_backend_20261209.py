#!/usr/bin/env python3
"""ModelScope tunnel 后端配置修复的确定性断言（2026-12-09）。

事故（tonight-watch 2026-12-09 21:10 实证）：魔搭 CN 空间 serve claim 成功后
register 被 relay[18881] 拒绝「REGISTER reject name="modelscope-cn-stickland"
not in backend list」。根因：``backend_tunnel("modelscope")`` 依次查
``harness/relay-backends/modelscope.json`` 与 ``harness/executor-modelscope.json``，
两者都不存在，于是回落 ``lease_config.relay_url``（colab 组 18881）；kaggle 有专用
兜底 ``DEFAULT_KAGGLE_RELAY_URL``，modelscope 没有。leased 组在 relay 18882，
入口 ``wss://code.stickland.top/v1/tunnel/register-kaggle``。

放置对齐（21:18 运维验证）：``relay-backends/*.json`` 会被 keepalive 的
``relay_policy.reconcile`` 同步到 bridge executors 策略目录，minimal 的纯 tunnel
文件缺 ``token_file`` 等策略字段会被 relay 拒读；实际生效放置是
``harness/executor-modelscope.json``（``backend_tunnel`` 第二顺位，与 kaggle 的
``executor-kaggle.json`` 同构），不在 relay_policy 的 src-dir glob 内，不会被误同步。

覆盖：(i) 配置文件存在时返回 register-kaggle；(ii) 配置均缺失时仍返回专用兜底；
(iii) kaggle 既有行为不变；(iv) 未知 backend 仍回落 lease_config.relay_url。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

EXPECTED_MODELSCOPE_TUNNEL = "wss://code.stickland.top/v1/tunnel/register-kaggle"
EXPECTED_KAGGLE_TUNNEL = "wss://code.stickland.top/v1/tunnel/register-kaggle"
SENTINEL_RELAY_URL = "wss://sentinel.invalid/v1/tunnel/register"

import admin_app as aa  # noqa: E402
import executor_lease as lease  # noqa: E402


def _app_with_relay(relay_url: str):
    """只为 backend_tunnel 这个纯函数构造最小 self，不起服务、不建 vault。"""
    app = object.__new__(aa.App)
    app.lease_config = SimpleNamespace(relay_url=relay_url)
    return app


def test_executor_modelscope_json_tunnel_is_register_kaggle():
    """仓内生效配置：executor-modelscope.json 的 tunnel 必须是 register-kaggle。"""
    doc = json.loads((ROOT / "harness" / "executor-modelscope.json").read_text(encoding="utf-8"))
    assert doc["tunnel"] == EXPECTED_MODELSCOPE_TUNNEL
    assert doc["name"] == "modelscope"
    assert doc["kind"] == "modelscope"
    assert doc["version"] == 1
    # 最小集：不照抄 colab 的 roots/sessions 等策略字段（它不是 relay 策略文件）。
    assert set(doc) == {"version", "name", "kind", "tunnel"}


def test_modelscope_config_not_shipped_in_relay_backends_sync_dir():
    """不得把 minimal tunnel 文件放进 relay-backends/ 同步目录（21:18 实证）。

    keepalive 每分钟跑 ``relay_policy.reconcile --src-dir harness/relay-backends``，
    该目录下每个 ``*.json`` 都会被写入 bridge executors 策略目录；缺 token_file
    的文件会被 relay 拒读。生效放置在根目录 executor-modelscope.json（第二顺位）。
    """
    assert not (ROOT / "harness" / "relay-backends" / "modelscope.json").exists()


def test_backend_tunnel_modelscope_resolves_from_executor_json():
    """(i) 仓内 executor-modelscope.json 存在时返回 register-kaggle。"""
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("modelscope") == EXPECTED_MODELSCOPE_TUNNEL


def test_backend_tunnel_modelscope_resolves_from_relay_backends_when_present(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """(i) relay-backends/modelscope.json 存在时（第一顺位）按其 tunnel 返回。"""
    fixture_tunnel = "wss://fixture.invalid/v1/tunnel/register-kaggle"
    relay_dir = tmp_path / "relay-backends"
    relay_dir.mkdir()
    (relay_dir / "modelscope.json").write_text(
        json.dumps(
            {
                "version": 1,
                "name": "modelscope",
                "kind": "modelscope",
                "tunnel": fixture_tunnel,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("modelscope") == fixture_tunnel


def test_backend_tunnel_modelscope_fallback_when_configs_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """(ii) 两处配置均缺失时仍返回 register-kaggle 专用兜底，绝不落 colab relay。"""
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    app = _app_with_relay(SENTINEL_RELAY_URL)
    result = app.backend_tunnel("modelscope")
    assert result == lease.DEFAULT_MODELSCOPE_RELAY_URL
    assert result == EXPECTED_MODELSCOPE_TUNNEL
    assert result != SENTINEL_RELAY_URL


def test_backend_tunnel_kaggle_resolves_to_code_host():
    """(iii) kaggle 既有行为：从 executor-kaggle.json 读到 register-kaggle。"""
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("kaggle") == EXPECTED_KAGGLE_TUNNEL


def test_backend_tunnel_kaggle_fallback_unchanged(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """(iii) kaggle 配置缺失时仍回落 DEFAULT_KAGGLE_RELAY_URL，未被 ms 改动波及。"""
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("kaggle") == lease.DEFAULT_KAGGLE_RELAY_URL
    assert app.backend_tunnel("kaggle") == EXPECTED_KAGGLE_TUNNEL


def test_backend_tunnel_unknown_falls_back_to_lease_relay_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """(iv) 未知 backend（无任何配置文件）仍回落 lease_config.relay_url。"""
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("unknown-backend") == SENTINEL_RELAY_URL
