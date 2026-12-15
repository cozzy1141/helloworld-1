#!/usr/bin/env python3
"""执行端 bootstrap 单元证据行（2026-12-15 lane，EXECUTOR-UNITS-LINE）。

契约：

* ``__EXECUTOR_UNITS__=<json>`` 行在装载后输出，payload 含 ``profile``、
  ``source`` / ``source_kind`` / ``config_source``、``units``；
* 同源 payload 持久化在 ``evidence.json`` 的 ``evidence_line`` 字段，并把原始
  行旁路落盘到 evidence 同目录的 ``evidence.line``；
* 三种验收情形：无运行时配置（image/default）、运行时勾选 claude
  （config-dir/runtime + claude 单元）、非法运行时配置回退（image-fallback，
  行内标 fallback，且不影响租约池/装载）。

全部离线：只写 tmp_path，不碰真实 /work/.executor，不联网。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import executor_loader as ex  # noqa: E402

IMAGE_CONFIG = ROOT / "executor.yaml"


def _installers():
    return {
        "npm": lambda _u, _f: "installed:1.8.0",
        "artifact": lambda _u, _f: "downloaded",
        "unavailable": lambda _u, _f: "unavailable",
    }


def _parse_units_line(lines: list[str]) -> tuple[str, dict]:
    evidence = [line for line in lines if line.startswith(ex.EVIDENCE_MARKER + "=")]
    assert len(evidence) == 1, lines
    line = evidence[0]
    payload = json.loads(line.split("=", 1)[1])
    return line, payload


def _run_bundle(bundle: dict, state_dir: Path) -> tuple[dict, list[str], str, dict]:
    lines: list[str] = []
    loader = ex.ExecutorLoader(
        bundle["config"],
        config_dir=state_dir,
        manifests=bundle["manifests"],
        origin=bundle["origin"],
    )
    result = loader.install(
        "default",
        installers=_installers(),
        facts={"node_version": "22.23.4"},
        state_path=state_dir / "state.json",
        emit=lines.append,
    )
    line, payload = _parse_units_line(lines)
    return result, lines, line, payload


def _assert_line_persisted(state_dir: Path, line: str, payload: dict, source: str):
    doc = json.loads((state_dir / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["evidence_line"] == line
    assert doc["evidence_line_path"] == str(state_dir / ex.EVIDENCE_LINE_FILE_NAME)
    assert doc["profile"] == payload["profile"]
    assert doc["config_source"] == source == payload["source"] == payload["config_source"]
    assert doc["unit_count"] == payload["unit_count"] == len(doc["units"])
    assert doc["units"]
    sibling = state_dir / ex.EVIDENCE_LINE_FILE_NAME
    assert sibling.read_text(encoding="utf-8") == line + "\n"
    state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_line_path"] == str(sibling)
    assert state["evidence_line_ok"] is True
    return doc


# ── 情形 1：无运行时配置 → image/default 单元 ───────────────────────────────


def test_units_line_default_image_profile_persisted(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(tmp_path / "cfg-empty"))
    bundle = el._executor_bundle(el.LeaseConfig())
    assert bundle["origin"]["source"] == "image"
    state_dir = tmp_path / "state-default"
    result, _lines, line, payload = _run_bundle(bundle, state_dir)

    assert result["fatal"] == []
    assert line.startswith("__EXECUTOR_UNITS__={")
    assert payload["profile"] == "default"
    assert payload["source"] == "image"
    assert payload["source_kind"] == "image"
    assert payload["unit_names"] == ["pi", "pi-acp-pkg"]
    assert "fallback" not in payload

    doc = _assert_line_persisted(state_dir, line, payload, "image")
    assert [u["name"] for u in doc["units"]] == ["pi", "pi-acp-pkg"]
    assert doc["config_origin"]["source"] == "image"


# ── 情形 2：运行时勾选 claude → runtime/config-dir + claude 单元 ────────────


def test_units_line_runtime_selected_claude(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    runtime_dir = cfg_dir / "executor"
    runtime_dir.mkdir(parents=True)
    doc = json.loads(IMAGE_CONFIG.read_text(encoding="utf-8"))
    doc["profiles"]["default"]["agents"].append(
        {"enabled": True, "manifest": "agents/claude.json"}
    )
    (runtime_dir / "executor.yaml").write_text(
        json.dumps(doc, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))

    bundle = el._executor_bundle(el.LeaseConfig())
    assert bundle["origin"]["source"] == "config-dir"
    state_dir = tmp_path / "state-claude"
    result, _lines, line, payload = _run_bundle(bundle, state_dir)

    assert result["fatal"] == []
    assert payload["profile"] == "default"
    assert payload["source"] == "config-dir"
    assert payload["source_kind"] == "runtime"
    assert "claude" in payload["unit_names"]
    assert set(payload["unit_names"]) == {"pi", "pi-acp-pkg", "claude"}
    assert "fallback" not in payload

    doc = _assert_line_persisted(state_dir, line, payload, "config-dir")
    assert "claude" in [u["name"] for u in doc["units"]]
    assert doc["config_origin"]["source"] == "config-dir"


# ── 情形 3：非法运行时配置 → image-fallback，行内标 fallback，不拖垮租约池 ──


def test_units_line_invalid_runtime_config_marks_fallback_and_keeps_lease(
    tmp_path: Path, monkeypatch, caplog
):
    import logging

    cfg_dir = tmp_path / "cfg"
    runtime_dir = cfg_dir / "executor"
    runtime_dir.mkdir(parents=True)
    (runtime_dir / "executor.yaml").write_text("{ this is: not, valid\n", encoding="utf-8")
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))

    with caplog.at_level(logging.ERROR, logger="executor_lease"):
        bundle = el._executor_bundle(el.LeaseConfig())
    assert "executor_config_invalid" in caplog.text
    assert bundle["origin"]["source"] == "image-fallback"
    assert bundle["origin"]["fallback"]["source"] == "config-dir"

    state_dir = tmp_path / "state-fallback"
    result, _lines, line, payload = _run_bundle(bundle, state_dir)

    # 租约池不受影响：装载继续走镜像默认单元，fatal 为空。
    assert result["fatal"] == []
    assert payload["profile"] == "default"
    assert payload["source"] == "image-fallback"
    assert payload["source_kind"] == "fallback"
    assert payload["unit_names"] == ["pi", "pi-acp-pkg"]
    assert payload["fallback"]["source"] == "config-dir"
    assert "fallback" in line

    doc = _assert_line_persisted(state_dir, line, payload, "image-fallback")
    assert doc["config_origin"]["fallback"]["source"] == "config-dir"
    assert doc["units"] and [u["name"] for u in doc["units"]] == ["pi", "pi-acp-pkg"]
