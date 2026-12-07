#!/usr/bin/env python3
"""F4：claim dataset 查找失败时的 /kaggle/input 挂载面证据（离线确定性测试）。"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def boot() -> ModuleType:
    """以非 __main__ 名字加载执行端 bootstrap，不触发 main()。"""
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_f4", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_mounted_input_lists_paths_with_pattern_and_hit_count(
    boot: ModuleType, capsys, monkeypatch
) -> None:
    pattern = "/kaggle/input/**/bridge-claim.json"
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", pattern)

    def fake_walk(root: str):
        assert root == "/kaggle/input"
        yield "/kaggle/input", ["bridge-nonce-0", "empty-dir"], []
        yield "/kaggle/input/bridge-nonce-0", ["v1"], ["bridge-claim.json", "notes.txt"]
        yield "/kaggle/input/bridge-nonce-0/v1", [], ["bridge-claim.json"]
        yield "/kaggle/input/empty-dir", [], []

    def fake_glob(found_pattern: str, *, recursive: bool = False):
        assert found_pattern == pattern
        assert recursive is True
        return [
            "/kaggle/input/bridge-nonce-0/bridge-claim.json",
            "/kaggle/input/bridge-nonce-0/v1/bridge-claim.json",
        ]

    boot.emit_claim_input_evidence(walk=fake_walk, glob_fn=fake_glob)
    out = capsys.readouterr().out

    assert "root=/kaggle/input" in out
    assert "glob=%s" % pattern in out
    assert "bridge_claim_hits=2" in out
    assert "递归清单 count=6" in out
    assert "path=/kaggle/input/bridge-nonce-0/bridge-claim.json" in out
    assert "path=/kaggle/input/bridge-nonce-0/v1/bridge-claim.json" in out
    assert "path=/kaggle/input/bridge-nonce-0/notes.txt" in out
    assert "path=/kaggle/input/empty-dir" in out
    assert "为空" not in out


def test_missing_input_reports_explicitly_empty(boot: ModuleType, capsys, monkeypatch) -> None:
    pattern = "/kaggle/input/**/bridge-claim.json"
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", pattern)

    def fake_walk(root: str):
        assert root == "/kaggle/input"
        return iter(())

    def fake_glob(found_pattern: str, *, recursive: bool = False):
        assert found_pattern == pattern
        assert recursive is True
        return []

    boot.emit_claim_input_evidence(walk=fake_walk, glob_fn=fake_glob)
    out = capsys.readouterr().out

    assert "glob=%s" % pattern in out
    assert "bridge_claim_hits=0" in out
    assert "/kaggle/input 为空" in out
    assert "path=" not in out


def test_evidence_never_prints_file_contents(boot: ModuleType, capsys, monkeypatch, tmp_path) -> None:
    root = tmp_path / "input"
    (root / "dataset-slug").mkdir(parents=True)
    claim = root / "dataset-slug" / "bridge-claim.json"
    claim.write_text(
        '{"claim_value": "SENTINEL-CLAIM-VALUE", "secret_value": "SENTINEL-SECRET-VALUE"}',
        encoding="utf-8",
    )
    note = root / "dataset-slug" / "notes.txt"
    note.write_text("SENTINEL-FILE-BODY", encoding="utf-8")
    monkeypatch.setattr(boot, "KAGGLE_INPUT_ROOT", str(root))
    monkeypatch.setattr(boot, "CLAIM_DATASET_GLOB", str(root / "**" / "bridge-claim.json"))

    def fake_glob(found_pattern: str, *, recursive: bool = False):
        assert recursive is True
        return [str(claim)]

    # 故意用真实文件系统遍历 + mock glob：证明只列路径，不打开/回显文件。
    boot.emit_claim_input_evidence(glob_fn=fake_glob)
    out = capsys.readouterr().out

    assert "SENTINEL-CLAIM-VALUE" not in out
    assert "SENTINEL-SECRET-VALUE" not in out
    assert "SENTINEL-FILE-BODY" not in out
    assert "path=%s" % claim in out
    assert "path=%s" % note in out
    assert "bridge_claim_hits=1" in out


def test_main_emits_evidence_before_fail_on_dataset_lookup_error(
    boot: ModuleType, capsys, monkeypatch
) -> None:
    monkeypatch.setattr(boot.signal, "signal", lambda *args, **kwargs: None)

    def fake_evidence() -> None:
        boot.emit("__TEST_INPUT_EVIDENCE__", "called")

    def bad_acquire():
        raise boot.ClaimConfigurationError("missing-claim-config")

    monkeypatch.setattr(boot, "emit_claim_input_evidence", fake_evidence)
    monkeypatch.setattr(boot, "acquire_relay", bad_acquire)

    with pytest.raises(SystemExit) as exc:
        boot.main()
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert out.index("__TEST_INPUT_EVIDENCE__") < out.index("__KAGGLE_ERROR__")
    assert "missing-claim-config" in out


def test_main_skips_mount_evidence_for_other_claim_errors(
    boot: ModuleType, capsys, monkeypatch
) -> None:
    monkeypatch.setattr(boot.signal, "signal", lambda *args, **kwargs: None)

    def unexpected_evidence():
        pytest.fail("非 dataset 查找失败不应打印挂载面证据")

    def http_error():
        raise boot.ClaimError("claim HTTP 503")

    monkeypatch.setattr(boot, "emit_claim_input_evidence", unexpected_evidence)
    monkeypatch.setattr(boot, "acquire_relay", http_error)

    with pytest.raises(SystemExit) as exc:
        boot.main()
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "__KAGGLE_ERROR__" in out and "claim HTTP 503" in out


if __name__ == "__main__":
    sys.exit(pytest.main([__file__]))
