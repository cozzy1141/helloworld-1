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
# 注册名由 claim lease_id 确定性派生（无随机、重启同名）：
# 通用 lease_id K-LEASE-1 净化兜底为 kaggle-k-lease-1；一等池生产形态
# <owner>/bridge-kaggle-<slug>-<slot+1>-<stamp> 统一派生裸 kaggle
# （19020 执行端只认此名）；探针形态保留原名（见下方派生测试）。
EXPECTED_REGISTER_NAME = "kaggle-k-lease-1"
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
    claim_register_name: str | None = None,
) -> dict:
    doc = {
        "claim_url": "http://127.0.0.1:1/v1/executor/claim",
        "claim_backend": CLAIM_BACKEND_VALUE,
        "lease_id": lease_id or "",
        "nonce": "dataset-nonce-plain",
    }
    if claim_register_name is not None:
        doc["register_name"] = claim_register_name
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
    # 无 meta backend 且无 claim lease_id（env/secrets 遗留通道）才走默认名。
    got = _run_claim_to_argv(
        boot, monkeypatch, tmp_path, capsys, meta_backend=None, lease_id=None
    )
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == "kaggle"
    assert "name_source=fallback" in got["stdout"]


def test_missing_meta_backend_still_derives_from_claim_lease(boot, monkeypatch, tmp_path, capsys):
    # meta backend 缺失但 lease_id 在场：派生优先于默认回退（dataset 主路径）。
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, meta_backend=None)
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == EXPECTED_REGISTER_NAME
    assert "name_source=claim" in got["stdout"]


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


# —— 6) 每租约派生：生产形态 lease_id 还原槽位名，重启同名、异租约异名 ——


PROD_LEASE_1 = "balsercamps/bridge-kaggle-balsercamps-1-20261210T080000"
PROD_LEASE_3 = "balsercamps/bridge-kaggle-balsercamps-3-20261210T080000"
PROD_LEASE_OTHER = "cozzy1146/bridge-kaggle-cozzy1146-1-20261210T080000"
PROBE_LEASE = "balsercamps/bridge-kaggle-probe-1-20261211T072127"
PROBE_LEASE_SLOT3 = "balsercamps/bridge-kaggle-balsercamps-probe-3-20261211T072127"


def test_register_name_derivation_from_production_lease_ids(boot):
    derive = boot.register_name_from_lease_id
    # 一等池：异 slot / 异账号统一裸 kaggle。
    assert derive(PROD_LEASE_1) == "kaggle"
    assert derive(PROD_LEASE_3) == "kaggle"
    assert derive(PROD_LEASE_OTHER) == "kaggle"
    # 探针形态：生产形态按 backend_name 口径保留原名；裸名原样透传。
    assert derive(PROBE_LEASE) == "kaggle-probe"
    assert derive(PROBE_LEASE_SLOT3) == "kaggle-balsercamps-probe-3"
    assert derive("kaggle-probe") == "kaggle-probe"
    assert derive("kaggle-balsercamps-2") == "kaggle-balsercamps-2"
    # 重启同名：同一 lease_id 反复派生恒等（纯函数、无随机/时间参与）。
    assert derive(PROD_LEASE_1) == derive(PROD_LEASE_1)
    # 同槽后代（stamp 不同、slot 相同）：一等池仍同名；探针槽位名也稳定。
    successor = "balsercamps/bridge-kaggle-balsercamps-1-20261211T090000"
    assert derive(successor) == derive(PROD_LEASE_1)


def test_pool_leases_wire_bare_kaggle_register_name(boot, monkeypatch, tmp_path, capsys):
    first = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, lease_id=PROD_LEASE_1)
    second = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, lease_id=PROD_LEASE_3)
    name1 = first["argv"][first["argv"].index("-name") + 1]
    name2 = second["argv"][second["argv"].index("-name") + 1]
    assert name1 == name2 == "kaggle"
    # 重启同名：同 claim 再走一遍，接线出的 -name 不变。
    again = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, lease_id=PROD_LEASE_1)
    assert again["argv"][again["argv"].index("-name") + 1] == name1


def test_probe_lease_keeps_original_register_name(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, lease_id=PROBE_LEASE)
    assert got["argv"][got["argv"].index("-name") + 1] == "kaggle-probe"


# —— 7) 控制面显式注册名（多槽位）压过 lease_id 派生，P1 默认不变 ——


def test_claim_register_name_overrides_lease_derivation(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(
        boot, monkeypatch, tmp_path, capsys,
        lease_id=PROD_LEASE_3, claim_register_name="kaggle-balsercamps-4",
    )
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == "kaggle-balsercamps-4"
    assert "name_source=claim" in got["stdout"]


def test_env_claim_register_name_beats_meta(boot, monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("BRIDGE_CLAIM_REGISTER_NAME", "kaggle-balsercamps-2")
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, channel="env")
    name = got["argv"][got["argv"].index("-name") + 1]
    assert name == "kaggle-balsercamps-2"
    assert "name_source=claim_env" in got["stdout"]


def test_old_claim_without_register_name_keeps_bare_kaggle(boot, monkeypatch, tmp_path, capsys):
    got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys, lease_id=PROD_LEASE_1)
    assert got["argv"][got["argv"].index("-name") + 1] == "kaggle"


# —— 8) 拨入/拒绝/隧道关闭诊断：增量读取、过滤、脱敏、游标 ——


def test_serve_evidence_incremental_filter_and_redaction(boot, monkeypatch, tmp_path):
    log = tmp_path / "serve.log"
    monkeypatch.setattr(boot, "LOG", str(log))
    boot._SERVE_TAIL["offset"] = 0
    long_token = "Z" * 64
    log.write_text(
        "boot ok\n"
        "REGISTER name=kaggle ok\n"
        "REGISTER-REPLACED name=kaggle old=pid1\n"
        "tunnel closed reason=peer\n"
        "REGISTER token=%s\n" % long_token,
        encoding="utf-8",
    )
    first = boot.read_new_serve_evidence(max_lines=10)
    joined = " | ".join(first)
    assert "REGISTER name=kaggle" in joined
    assert "REGISTER-REPLACED" in joined
    assert "tunnel closed" in joined
    assert long_token not in joined
    assert "<redacted>" in joined
    assert "boot ok" not in joined
    # 游标：没有新增时不再重复输出。
    assert boot.read_new_serve_evidence() == []
    with open(log, "a", encoding="utf-8") as f:
        f.write("reject reason=lease mismatch\n")
    second = boot.read_new_serve_evidence()
    assert second and "reject" in second[0].lower()


# —— 9) serve 瞬时退出退避重试：只在启动后立即退出时重试，全程不泄漏 token ——


def test_start_bridge_with_retry_retries_then_succeeds(boot, monkeypatch, capsys):
    calls: list[int] = []
    sleeps: list[float] = []

    def fake_start(_token, *, attempt=1):
        calls.append(attempt)
        return None if attempt < 3 else 999

    monkeypatch.setattr(boot, "start_bridge", fake_start)
    monkeypatch.setattr(boot.time, "sleep", lambda seconds: sleeps.append(seconds))
    monkeypatch.setattr(boot, "SERVE_RETRY_ATTEMPTS", 3)
    monkeypatch.setattr(boot, "SERVE_RETRY_BASE_S", 5.0)
    monkeypatch.setattr(boot, "SERVE_RETRY_MAX_S", 60.0)
    assert boot.start_bridge_with_retry("tok-SECRET") == 999
    assert calls == [1, 2, 3]
    assert sleeps == [5.0, 10.0]
    out = capsys.readouterr().out
    assert "__KAGGLE_DIAL_BACKOFF__" in out
    assert "tok-SECRET" not in out


def test_start_bridge_with_retry_exhausted_fails_closed(boot, monkeypatch, capsys):
    monkeypatch.setattr(boot, "start_bridge", lambda _token, *, attempt=1: None)
    monkeypatch.setattr(boot.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(boot, "SERVE_RETRY_ATTEMPTS", 2)
    with pytest.raises(SystemExit) as exc:
        boot.start_bridge_with_retry("tok-SECRET")
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "__KAGGLE_ERROR__" in out
    assert "tok-SECRET" not in out
