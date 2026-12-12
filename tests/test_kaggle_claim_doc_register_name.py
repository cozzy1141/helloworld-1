#!/usr/bin/env python3
"""dataset claim 文档契约：可选 register_name 与四字段向后兼容。

复现 2026-12-13 Kaggle successor kernel 故障：控制面 per-slot 注册名开启后
写出的 claim 文档带第五字段 ``register_name``，而 ``read_claim_dataset`` 用
``set(doc) != required`` 精确比对四字段 → 每份文档被 continue 跳过 →
``wait_for_claim_dataset`` 等满 1800s 抛 ``ClaimConfigurationError``，relay
从未注册（agents=0）。

本文件按 Kaggle 实际挂载布局 ``/kaggle/input/datasets/<owner>/<slug>/
bridge-claim.json`` 构造目录，锁定契约：

* 四字段旧文档：行为不变（接受，返回值不含 register_name）。
* 五字段（+register_name 非空字符串）：接受，且 register_name 原样带回。
* 必需四字段缺失/空/非字符串：拒绝。
* 未知多余字段：拒绝（即使带了合法 register_name）。
* register_name 为空串/全空白：视为未提供（接受，不带回）。写入端
  ``build_dataset`` 只在非空时写该字段，空串语义等同缺省。
* register_name 为非字符串（None/int/list/...）：拒绝（契约漂移不静默）。

只断言键与键名，不回显任何 nonce/URL 值。
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]

OWNER = "balsercamps"
SLUG = "bridge-nonce-3-20261213t101500"
NONCE = "doc-contract-nonce-sentinel"
CLAIM_URL = "http://127.0.0.1:8790/v1/executor/claim"
LEASE_ID = "balsercamps/bridge-kaggle-balsercamps-4-20261213T101500"

REQUIRED = {"claim_url", "claim_backend", "lease_id", "nonce"}


@pytest.fixture
def boot(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    for key in ("BRIDGE_NAME", "BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_RUNTIME_ID"):
        monkeypatch.delenv(key, raising=False)
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_claim_doc_contract", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _kaggle_input_doc(tmp_path: Path, doc: object) -> Path:
    """按真实挂载布局写 claim 文件，返回其路径。"""
    dataset_dir = tmp_path / "kaggle" / "input" / "datasets" / OWNER / SLUG
    dataset_dir.mkdir(parents=True, exist_ok=True)
    claim_file = dataset_dir / "bridge-claim.json"
    claim_file.write_text(
        json.dumps(doc, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8"
    )
    return claim_file


def _glob_for(tmp_path: Path) -> str:
    return str(
        tmp_path / "kaggle" / "input" / "datasets" / "*" / "*" / "bridge-claim.json"
    )


def _base_doc(**overrides: object) -> dict:
    doc = {
        "claim_url": CLAIM_URL,
        "claim_backend": "kaggle",
        "lease_id": LEASE_ID,
        "nonce": NONCE,
    }
    doc.update(overrides)
    return doc


# ── 接受 ──────────────────────────────────────────────────────────────────


def test_five_field_doc_with_register_name_is_accepted_and_returned(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """per-slot 注册名开启时的实际文档形状必须通过（回归主用例）。"""
    register_name = "kaggle-balsercamps-4"
    _kaggle_input_doc(tmp_path, _base_doc(register_name=register_name))
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    got = boot.read_claim_dataset()

    assert set(got) == REQUIRED | {"register_name"}
    assert got["register_name"] == register_name
    assert got["lease_id"] == LEASE_ID


def test_legacy_four_field_doc_is_unchanged(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """旧批次（无 register_name）行为不变：四字段原样返回，不凭空加键。"""
    _kaggle_input_doc(tmp_path, _base_doc())
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    got = boot.read_claim_dataset()

    assert got == {
        "claim_url": CLAIM_URL,
        "claim_backend": "kaggle",
        "lease_id": LEASE_ID,
        "nonce": NONCE,
    }


def test_empty_register_name_is_treated_as_absent(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """空串/全空白 == 未提供：写入端仅在非空时写字段，空串不阻断 claim。"""
    for value in ("", "   "):
        _kaggle_input_doc(tmp_path, _base_doc(register_name=value))
        monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))
        got = boot.read_claim_dataset()
        assert set(got) == REQUIRED, value
        assert "register_name" not in got, value


# ── 拒绝 ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("missing", sorted(REQUIRED))
def test_missing_required_field_is_rejected(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    doc = _base_doc()
    doc.pop(missing)
    _kaggle_input_doc(tmp_path, doc)
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    assert boot.read_claim_dataset() == {}


@pytest.mark.parametrize("field", sorted(REQUIRED))
@pytest.mark.parametrize("bad", ["", "   ", 7, None, ["x"]])
def test_non_string_or_empty_required_field_is_rejected(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str, bad: object
) -> None:
    _kaggle_input_doc(tmp_path, _base_doc(**{field: bad}))
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    assert boot.read_claim_dataset() == {}


def test_unknown_extra_field_is_still_rejected(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """严格性保留：只有 register_name 是白名单可选项，其余多余字段即拒。"""
    _kaggle_input_doc(tmp_path, _base_doc(register_name="kaggle-balsercamps-4", extra="x"))
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    assert boot.read_claim_dataset() == {}


@pytest.mark.parametrize("bad", [None, 7, True, ["kaggle"], {"n": "kaggle"}])
def test_non_string_register_name_is_rejected(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bad: object
) -> None:
    """非字符串是非空字符串契约之外的漂移：拒绝而不是静默退回 lease_id 派生。"""
    _kaggle_input_doc(tmp_path, _base_doc(register_name=bad))
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    assert boot.read_claim_dataset() == {}


# ── 端到端：文档里的 register_name 必须落到 serve 注册名 ──────────────────


def test_acquire_relay_carries_register_name_from_dataset_document(
    boot: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """读取端不得丢弃 register_name：acquire_relay 的 meta 必须带上它。"""
    register_name = "kaggle-balsercamps-4"
    _kaggle_input_doc(
        tmp_path,
        _base_doc(
            lease_id="balsercamps/bridge-kaggle-balsercamps-1-20261213T101500",
            register_name=register_name,
        ),
    )
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", _glob_for(tmp_path))

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read(self, _n: int) -> bytes:
            return json.dumps({"relay_token": "relay-token-sentinel"}).encode()

    monkeypatch.setattr(boot.urllib.request, "urlopen", lambda *_a, **_k: _Resp())

    class _NoSecrets:
        def get_secret(self, name):
            raise KeyError(name)

    token, source, meta = boot.acquire_relay(
        claim_url="",
        claim_nonce="",
        claim_backend="kaggle",
        environ={},
        secrets_client=_NoSecrets(),
        dataset_retry_timeout_s=0,
        sleep=lambda _s: None,
    )

    assert source == "claim"  # acquire_relay 固定回 "claim"（来源证据在 meta）
    assert token == "relay-token-sentinel"
    # 只有 dataset 通道会带 lease_id/register_name 键名证据。
    assert {"lease_id", "register_name"} <= set(meta["claim_doc_keys"])
    assert meta["lease_source"] == "claim"
    assert meta["register_name"] == register_name
    # 显式名压过 lease_id 派生（派生名会是裸 kaggle）。
    assert boot.register_name_from_claim(meta)[0] == register_name
