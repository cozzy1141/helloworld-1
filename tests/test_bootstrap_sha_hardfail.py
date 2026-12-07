#!/usr/bin/env python3
"""bootstrap artifact sha 硬失败守卫：假数据注入、精确断言、无网络/无 sleep/retry。"""

from __future__ import annotations

import ast
import hashlib
import json
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import provider_bootstrap as pb  # noqa: E402


def _colab_defs(tmp_path: Path) -> dict:
    """执行 Colab kernel 模板的定义段（停止在 assert_cpu，无副作用）。"""
    script = ct._BOOTSTRAP_TEMPLATE.split("\nassert_cpu()\n", 1)[0]
    script = re.sub(r"@@([A-Z0-9_]+)@@", lambda m: repr(""), script)
    ns: dict = {"__name__": "bootstrap_fake"}
    exec(compile(script, "<colab-bootstrap-defs>", "exec"), ns)  # noqa: S102
    ns["ARTIFACT_CACHE"] = str(tmp_path / "cache")
    ns["ARTIFACT_MANIFEST"] = str(tmp_path / "manifest.json")
    return ns


def _file_artifact(tmp_path: Path, name: str, want: str, klass: str = "adapter") -> dict:
    return {
        "name": name,
        "url": "https://artifacts.invalid/fake/" + name,
        "sha256": want,
        "kind": "file",
        "dest": str(tmp_path / "dest" / name),
        "class": klass,
    }


def _inject_colab_payload(ns: dict, payload: bytes) -> list[str]:
    calls: list[str] = []

    def fake_download(url: str) -> bytes:
        calls.append(url)
        return payload

    ns["_download"] = fake_download
    return calls


def _kernel_spec() -> pb.BootstrapSpec:
    return pb.BootstrapSpec(provider="kaggle", name="kaggle", profile="kernel-blocking")


def _kernel_ns(manifest: dict, tmp_path: Path) -> dict:
    rendered = pb.render_kernel_blocking(_kernel_spec(), manifest)
    script = rendered.split("\ndef main()\n", 1)[0]
    ns: dict = {"__name__": "kernel_bootstrap_fake"}
    exec(compile(script, "<kernel-blocking-defs>", "exec"), ns)  # noqa: S102
    ns["ROOTS"] = str(tmp_path / "roots")
    return ns


def _inject_kernel_payload(ns: dict, payload: bytes) -> list[tuple[str, str]]:
    calls: list[tuple[str, str]] = []

    def fake_download(url: str, dest: str) -> str:
        calls.append((url, dest))
        path = Path(dest)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        return hashlib.sha256(payload).hexdigest()

    ns["download"] = fake_download
    return calls


def test_colab_sha_mismatch_hard_fails_not_silent(tmp_path: Path, capsys) -> None:
    payload = b"wrong-bytes"
    want = "0" * 64
    actual = hashlib.sha256(payload).hexdigest()
    artifact = _file_artifact(tmp_path, "fake-adapter", want)
    ns = _colab_defs(tmp_path)
    ns["ARTIFACTS"] = [artifact]
    calls = _inject_colab_payload(ns, payload)

    with pytest.raises(SystemExit) as exc:
        ns["ensure_artifacts"]()

    assert exc.value.code == 1
    assert calls == [artifact["url"]]
    out = capsys.readouterr().out
    assert "__BRIDGE_ERROR__" in out and "artifact 安装硬失败" in out
    assert "fake-adapter:fatal-sha-mismatch" in out
    assert "expected=%s" % want in out and "actual=%s" % actual in out
    doc = json.loads((tmp_path / "manifest.json").read_text())
    assert doc["artifacts"]["fake-adapter"]["status"].startswith("fatal-sha-mismatch")
    assert not Path(artifact["dest"]).exists()


def test_colab_sha_match_passes_and_installs(tmp_path: Path, capsys) -> None:
    payload = b"good-bytes"
    want = hashlib.sha256(payload).hexdigest()
    artifact = _file_artifact(tmp_path, "fake-adapter", want)
    ns = _colab_defs(tmp_path)
    ns["ARTIFACTS"] = [artifact]
    _inject_colab_payload(ns, payload)

    assert ns["ensure_artifacts"]() == {"fake-adapter": "downloaded"}
    assert Path(artifact["dest"]).read_bytes() == payload
    assert "__BRIDGE_ERROR__" not in capsys.readouterr().out


def test_kernel_blocking_sha_mismatch_hard_fails(tmp_path: Path, capsys) -> None:
    payload = b"kernel-wrong-bytes"
    want = "1" * 64
    actual = hashlib.sha256(payload).hexdigest()
    artifact = _file_artifact(tmp_path, "fake-adapter", want)
    artifact["required"] = False
    artifact["dest_dir"] = ""
    artifact["members"] = []
    manifest = {"artifacts": [artifact]}
    ns = _kernel_ns(manifest, tmp_path)
    calls = _inject_kernel_payload(ns, payload)

    with pytest.raises(SystemExit) as exc:
        ns["ensure_artifacts"]()

    assert exc.value.code == 1
    assert calls == [(artifact["url"], artifact["dest"] + ".tmp")]
    out = capsys.readouterr().out
    assert "__BRIDGE_ERROR__" in out and "artifact 安装硬失败" in out
    assert "fake-adapter:fatal-sha-mismatch" in out
    assert "expected=%s" % want in out and "actual=%s" % actual in out
    assert not Path(artifact["dest"]).exists()


def test_kernel_blocking_sha_match_passes_and_installs(tmp_path: Path, capsys) -> None:
    payload = b"kernel-good-bytes"
    want = hashlib.sha256(payload).hexdigest()
    artifact = _file_artifact(tmp_path, "fake-adapter", want)
    artifact["required"] = False
    artifact["dest_dir"] = ""
    artifact["members"] = []
    ns = _kernel_ns({"artifacts": [artifact]}, tmp_path)
    _inject_kernel_payload(ns, payload)

    assert ns["ensure_artifacts"]() == {"fake-adapter": "downloaded"}
    assert Path(artifact["dest"]).read_bytes() == payload
    assert "__BRIDGE_ERROR__" not in capsys.readouterr().out


def test_kernel_blocking_pin_drift_explicit_error(tmp_path: Path, capsys) -> None:
    manifest = json.loads((ROOT / "harness" / "artifacts-colab.json").read_text())
    original = next(a for a in manifest["artifacts"] if a["name"] == "claude-agent-acp")
    drift_pin = "f" * 64
    assert drift_pin != original["sha256"]
    drifted = json.loads(json.dumps(manifest))
    next(a for a in drifted["artifacts"] if a["name"] == "claude-agent-acp")["sha256"] = drift_pin
    payload = b"artifact-built-at-released-pin"
    actual = hashlib.sha256(payload).hexdigest()
    assert actual != drift_pin
    ns = _kernel_ns(drifted, tmp_path)
    _inject_kernel_payload(ns, payload)

    with pytest.raises(SystemExit) as exc:
        ns["ensure_artifacts"]()

    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "claude-agent-acp:fatal-sha-mismatch" in out
    assert "expected=%s" % drift_pin in out and "actual=%s" % actual in out


def test_render_kernel_blocking_forwards_required_and_class(tmp_path: Path) -> None:
    manifest = json.loads((ROOT / "harness" / "artifacts-colab.json").read_text())
    rendered = pb.render_kernel_blocking(_kernel_spec(), manifest)
    line = next(x for x in rendered.splitlines() if x.startswith("ARTIFACTS = "))
    entries = ast.literal_eval(line[len("ARTIFACTS = "):])
    by_name = {a["name"]: a for a in entries}
    for name in ("claude-agent-acp", "pi-acpinator"):
        assert by_name[name]["class"] == "adapter"
        assert by_name[name]["required"] is False
    ns = _kernel_ns(manifest, tmp_path)
    adapters = [a for a in entries if a["class"] == "adapter"]
    assert len(adapters) == 2
    assert all(ns["_is_required_artifact"](a) for a in adapters)
