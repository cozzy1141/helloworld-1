#!/usr/bin/env python3
"""evidence.line 写失败告警回归（2026-12-18 lane，EVIDENCE-LINE-WARNING）。

背景：``evidence.line`` 的 stdout 告警已在 f12fb4b（EVIDENCE-LINE-WARN-1948）
补齐。本 lane 复核 main 后不重写实现，只补一条**不 monkeypatch 写入函数**的
回归测试：用真实文件系统错误（``evidence.line`` 位置被目录占住，原子提交
``os.replace`` 必然失败）证明：

1. 失败会发恰一条 ``__EXECUTOR_EVIDENCE__`` 告警（ok=false + path + file +
   带 errno 的截断 error），不静默 rc=0；
2. 不阻断主流程：原始 ``__EXECUTOR_UNITS__`` 行、``evidence.json``、
   ``state.json`` 照常产出，state 留 ``evidence_line_ok=false`` +
   ``evidence_line_error``；
3. 告警不回显原始证据行内容（单元清单/哨兵串），成功路径零告警。

全部离线：只写 tmp_path。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402

MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"
ORIGIN = {"path": "/app/executor.yaml", "source": "image"}
SECRET_SENTINEL = "RAW-LINE-SENTINEL-20261218"


def _config_text() -> str:
    return json.dumps({
        "version": 1,
        "default_profile": "default",
        "profiles": {
            "default": {
                "default_model": "pi/1.8.0",
                "agents": [{"manifest": "agents/pi.json"}],
                "artifacts": [{"manifest": "artifacts/pi-acp-pkg.json"}],
            }
        },
    })


def _loader(config_dir: Path) -> ex.ExecutorLoader:
    text = _config_text()
    manifests = ex.collect_manifest_files(
        text, config_dir=ROOT, manifest_root=MANIFEST_ROOT
    )
    return ex.ExecutorLoader(
        text, config_dir=config_dir, manifests=manifests, origin=ORIGIN
    )


def _installers():
    return {
        "npm": lambda _u, _f: "installed:1.8.0",
        "artifact": lambda _u, _f: "downloaded",
        "unavailable": lambda _u, _f: "unavailable",
    }


def _install(tmp_path: Path, emit) -> dict:
    return _loader(config_dir=tmp_path).install(
        "default",
        installers=_installers(),
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=emit,
    )


def _line_warns(lines: list[str]) -> list[dict]:
    out = []
    for line in lines:
        if not line.startswith(ex.EVIDENCE_PERSIST_MARKER + " "):
            continue
        payload = json.loads(line[len(ex.EVIDENCE_PERSIST_MARKER) + 1:])
        if payload.get("file") == ex.EVIDENCE_LINE_FILE_NAME:
            out.append(payload)
    return out


def test_real_os_error_on_evidence_line_is_warned_not_silent(tmp_path: Path):
    """不 patch 写入函数：evidence.line 被目录占位，真实 EISDIR/ENOTEMPTY。"""
    (tmp_path / ex.EVIDENCE_LINE_FILE_NAME).mkdir()
    lines: list[str] = []

    result = _install(tmp_path, emit=lines.append)

    # 不阻断：单元与其余证据照常，只有 line 落盘失败。
    assert result["fatal"] == []
    assert result["evidence_ok"] is True
    assert result["evidence_line_ok"] is False

    # 恰一条 line 告警，带路径与 errno，不回显原始行内容。
    # （先钉告警本身：修前这里是静默 0 条，而不是 state 里的事后痕迹。）
    warns = _line_warns(lines)
    assert len(warns) == 1
    assert result.get("evidence_line_error")
    assert warns[0]["ok"] is False
    assert warns[0]["path"] == str(tmp_path / ex.EVIDENCE_LINE_FILE_NAME)
    assert "Errno" in warns[0]["error"]
    assert SECRET_SENTINEL not in json.dumps(warns[0])
    assert ex.EVIDENCE_MARKER not in json.dumps(warns[0])

    # 原始证据行仍输出，且与 evidence.json 同源可复验。
    raw = [ln for ln in lines if ln.startswith(ex.EVIDENCE_MARKER + "=")]
    assert len(raw) == 1
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["evidence_line"] == raw[0]
    payload = json.loads(raw[0][len(ex.EVIDENCE_MARKER) + 1:])
    assert payload["profile"] == "default"
    assert payload["unit_names"] == ["pi", "pi-acp-pkg"]

    # state.json 留痕，供事后核查。
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_line_ok"] is False
    assert state["evidence_line_error"]
    assert state["evidence_ok"] is True


def test_success_path_has_no_line_warn(tmp_path: Path):
    lines: list[str] = []
    result = _install(tmp_path, emit=lines.append)

    assert result["evidence_line_ok"] is True
    assert result.get("evidence_line_error", "") == ""
    assert _line_warns(lines) == []
    sibling = tmp_path / ex.EVIDENCE_LINE_FILE_NAME
    raw = [ln for ln in lines if ln.startswith(ex.EVIDENCE_MARKER + "=")][-1]
    assert sibling.read_text(encoding="utf-8") == raw + "\n"
