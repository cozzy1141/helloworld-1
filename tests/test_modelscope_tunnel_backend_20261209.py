#!/usr/bin/env python3
"""ModelScope tunnel 后端配置修复的确定性断言（2026-12-09）。

事故（tonight-watch 2026-12-09 21:10 实证）：魔搭 CN 空间 serve claim 成功后
register 被 relay[18881] 拒绝「REGISTER reject name="modelscope-cn-stickland"
not in backend list」。根因：``backend_tunnel("modelscope")`` 依次查
``harness/relay-backends/modelscope.json`` 与 ``harness/executor-modelscope.json``，
两者都不存在，于是回落 ``lease_config.relay_url``（colab 组 18881）；kaggle 有专用
兜底 ``DEFAULT_KAGGLE_RELAY_URL``，modelscope 没有。leased 组在 relay 18882，
入口 ``wss://code.stickland.top/v1/tunnel/register-kaggle``。

放置对齐（2026-12-09 21:18 / 12-10 05:48 两次运维实证对账）：``backend_tunnel``
第一顺位读 ``relay-backends/<backend>.json``、第二顺位读 ``executor-<backend>.json``，
只读 ``tunnel`` 字段；而 keepalive 每分钟跑 ``relay_policy.reconcile`` 把
``relay-backends/*.json`` 全量同步进 bridge executors 策略目录，minimal 纯 tunnel
文件缺 ``token_file`` 等策略字段会被 relay 拒读。故定案两处都带：根目录
``executor-modelscope.json`` 保留 minimal 隧道文件（不在 relay_policy 的 src glob
内、同步不到，安全），``relay-backends/modelscope.json`` 与注册名模板
``relay-backends/modelscope-cn-stickland.json`` 带完整 policy 字段（参照同目录
kaggle-balsercamps 系列），同步进 executors 目录后字段完整、不坏 policy 同步。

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


def _complete_ms_policy(name: str, backend_port: int) -> dict:
    doc = json.loads(
        (ROOT / "harness" / "relay-backends" / f"{name}.json").read_text(encoding="utf-8")
    )
    assert doc["version"] == 1
    assert doc["name"] == name
    assert doc["kind"] == "modelscope"
    assert doc["tunnel"] == EXPECTED_MODELSCOPE_TUNNEL
    # relay_policy 同步进 executors 策略目录后 relay 可读的完整字段集（对齐同目录模板）。
    assert doc["token_file"] == "~/.config/bridge/modelscope.token"
    assert doc["lease_file"] == "~/.config/bridge/modelscope-lease.json"
    assert doc["roots"]
    assert doc["sessions"]["max"] >= 1
    assert doc["listen"] == {"backend": backend_port, "relay": 18882}
    return doc


def test_relay_backends_modelscope_json_is_complete_policy():
    """relay-backends/modelscope.json 带完整字段，reconcile 同步后不被 relay 拒读。"""
    _complete_ms_policy("modelscope", 19024)


def test_relay_backends_modelscope_cn_stickland_json_is_complete_policy():
    """注册名模板 modelscope-cn-stickland.json 完整且 backend=19019（05:48 实证口）。"""
    _complete_ms_policy("modelscope-cn-stickland", 19019)


def test_relay_policy_reconcile_syncs_complete_policies(tmp_path: Path):
    """executor policy 同步不坏：reconcile 全量同步后 ms/colab 策略字段均完整。"""
    import relay_policy

    src = ROOT / "harness" / "relay-backends"
    summary = relay_policy.reconcile(tmp_path, src, {})
    for name in ("modelscope.json", "modelscope-cn-stickland.json", "colab-a.json"):
        assert name in summary["written"]
        doc = json.loads((tmp_path / name).read_text(encoding="utf-8"))
        assert doc["token_file"]
        assert doc["listen"]["backend"]
    ms = json.loads((tmp_path / "modelscope.json").read_text(encoding="utf-8"))
    assert ms["tunnel"] == EXPECTED_MODELSCOPE_TUNNEL
    assert ms["listen"]["relay"] == 18882
    colab_a = json.loads((tmp_path / "colab-a.json").read_text(encoding="utf-8"))
    assert colab_a["listen"] == {"backend": 19002, "relay": 18881}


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


def test_backend_tunnel_modelscope_cn_resolves_and_falls_back(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """注册名 modelscope-cn-stickland：仓内文件解析、缺文件时家族兜底均为 register-kaggle。"""
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("modelscope-cn-stickland") == EXPECTED_MODELSCOPE_TUNNEL
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    assert app.backend_tunnel("modelscope-cn-stickland") == lease.DEFAULT_MODELSCOPE_RELAY_URL


def test_backend_tunnel_colab_behavior_unchanged(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """colab 既有行为不变：从 executor-colab.json 读隧道；缺文件回落 lease relay_url。"""
    expected = json.loads((ROOT / "harness" / "executor-colab.json").read_text())["tunnel"]
    app = _app_with_relay(SENTINEL_RELAY_URL)
    assert app.backend_tunnel("colab") == expected
    monkeypatch.setattr(aa, "HARNESS_DIR", tmp_path)
    assert app.backend_tunnel("colab") == SENTINEL_RELAY_URL
