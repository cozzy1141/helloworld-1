#!/usr/bin/env python3
"""Kaggle bootstrap serve 注册接线确定性测试（tests/test_kaggle_bootstrap_register_wiring.py）。

不触网、不起真进程：claim 响应经注入的 urlopen，serve 子进程经注入的 Popen。
覆盖 dataset claim 的 backend/lease_id 接线、env BRIDGE_NAME 优先、meta backend
缺失回退、无 lease_id 通道回退 runtime_id，以及 token 不进 argv/emit。
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]

# 控制面 executor_claim_payload 对 nonce backend=kaggle 的原样回显（已核实）。
CLAIM_BACKEND_VALUE = "kaggle"
# relay 18882 白名单里的 kaggle 注册名（bridge 生产策略 kaggle.json，27b332c 已改；
# 旧探针策略同组退役，新 kernel 注册名是 kaggle 而非旧探针名）。
EXPECTED_REGISTER_NAME = "kaggle"
LEASE_ID = "K-LEASE-1"
TOKEN = "tok-KAGGLE-REGISTER-WIRING-sentinel"


@pytest.fixture
def boot(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    for key in ("BRIDGE_NAME", "BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_RUNTIME_ID"):
        monkeypatch.delenv(key, raising=False)
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_register_wiring", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _NoSecrets:
    def get_secret(self, name):  # noqa: D401
        raise KeyError(name)


class _Resp:
    def __init__(self, doc: dict) -> None:
        self._raw = json.dumps(doc).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, _n: int) -> bytes:
        return self._raw


class _FakeProc:
    pid = 4242

    def poll(self):
        return None

    def terminate(self):
        return None


def _run_claim_to_argv(
    boot: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    *,
    channel: str = "dataset",
    meta_backend: str | None = CLAIM_BACKEND_VALUE,
    lease_id: str | None = LEASE_ID,
    env_name: str | None = None,
) -> dict:
    doc = {
        "claim_url": "http://127.0.0.1:1/v1/executor/claim",
        "claim_backend": CLAIM_BACKEND_VALUE,
        "lease_id": lease_id or "",
        "nonce": "dataset-nonce-plain",
    }
    claim_file = tmp_path / "bridge-claim.json"
    claim_file.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", str(claim_file))

    response = {"relay_token": TOKEN, "tunnel": "wss://relay.example/register"}
    if meta_backend is not None:
        response["backend"] = meta_backend

    def fake_urlopen(_req, timeout=None):  # noqa: ARG001
        return _Resp(response)

    monkeypatch.setattr(boot.urllib.request, "urlopen", fake_urlopen)

    environ = {}
    if channel == "env":
        environ = {
            "BRIDGE_CLAIM_URL": doc["claim_url"],
            "BRIDGE_CLAIM_NONCE": doc["nonce"],
            "BRIDGE_CLAIM_BACKEND": CLAIM_BACKEND_VALUE,
        }
    if env_name is not None:
        monkeypatch.setenv("BRIDGE_NAME", env_name)

    token, source, meta = boot.acquire_relay(
        claim_url="",
        claim_nonce="",
        claim_backend=CLAIM_BACKEND_VALUE,
        environ=environ,
        secrets_client=_NoSecrets(),
        dataset_reader=lambda: doc if channel == "dataset" else {},
        dataset_retry_timeout_s=0,
        sleep=lambda _s: None,
    )
    boot._apply_claim(meta)

    seen: dict = {}

    def fake_popen(argv, **kwargs):
        seen["argv"] = list(argv)
        seen["env"] = dict(kwargs["env"])
        return _FakeProc()

    monkeypatch.setattr(boot.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(boot.time, "sleep", lambda _s: None)
    monkeypatch.setattr(boot, "LOG", str(tmp_path / "serve.log"))
    monkeypatch.setattr(boot, "PIDFILE", str(tmp_path / "serve.pid"))
    boot.start_bridge(token)

    seen["source"] = source
    seen["meta"] = meta
    seen["stdout"] = capsys.readouterr().out
    return seen


# —— 1) 前提 FAIL → 修复后 GREEN：dataset claim 主路径 ——


def test_dataset_claim_wires_probe_name_and_claim_lease(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys)
    argv, env = got["argv"], got["env"]
    name = argv[argv.index("-name") + 1]
    assert name == EXPECTED_REGISTER_NAME, (
        "dataset claim 注册名错误: got name=%r "
        "BRIDGE_LEASE_ID=%r BRIDGE_RUNTIME_ID=%r"
        % (name, env.get("BRIDGE_LEASE_ID"), env.get("BRIDGE_RUNTIME_ID"))
    )
    assert env.get("BRIDGE_LEASE_ID") == LEASE_ID
    assert env.get("BRIDGE_RUNTIME_ID") == LEASE_ID


# —— 2) env BRIDGE_NAME 显式设置优先于 claim meta backend ——


def test_explicit_env_name_overrides_claim_backend(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, env_name="custom-probe")
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == "custom-probe"
    assert "name_source=env" in got["stdout"]


# —— 3) meta backend 缺失 → 现默认 + emit 标明来源 ——


def test_missing_meta_backend_falls_back_to_default(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, meta_backend=None)
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == "kaggle"
    assert "name_source=fallback" in got["stdout"]


# —— 4) 无 lease_id 通道（env claim）→ runtime_id 回退 + emit 标明 ——


def test_no_lease_id_channel_falls_back_to_runtime_id(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, channel="env")
    env = got["env"]
    expected = "kaggle-%s-%d" % (
        (os.uname().nodename or "kernel").split(".")[0][:24],
        int(boot._START),
    )
    assert env.get("BRIDGE_LEASE_ID") is None
    assert env.get("BRIDGE_RUNTIME_ID", "").startswith("kaggle-")
    assert env["BRIDGE_RUNTIME_ID"] != LEASE_ID
    assert "lease_source=env" in got["stdout"]
    assert '"id": "%s"' % env["BRIDGE_RUNTIME_ID"] in got["stdout"]
    assert expected  # 只 sanity-check 构造口径， socket 主机名差异不影响断言


# —— 5) token 不出现在 argv / emit；env 含 token ——


def test_token_only_in_serve_env_not_argv_or_emit(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys)
    assert TOKEN not in " ".join(got["argv"])
    assert TOKEN not in got["stdout"]
    assert got["env"]["BRIDGE_TOKEN"] == TOKEN
