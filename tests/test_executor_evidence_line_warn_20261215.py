#!/usr/bin/env python3
"""evidence.line 写失败 stdout 告警单测（2026-12-15 lane，EVIDENCE-LINE-WARN-1948）。

背景（5249 实证）：``evidence.line`` 写失败时此前只有 ``state.json`` 里的
``evidence_line_ok=False``，bootstrap stdout 无任何告警，与 ``evidence.json``
写失败有 ``__EXECUTOR_EVIDENCE__`` 告警行不一致，租约侧事后翻 stdout 不可见。

契约：

1. line 写失败降级为一条 ``__EXECUTOR_EVIDENCE__`` stdout 告警行
   （``ok=false`` + ``path`` + ``file="evidence.line"`` + 截断 ``error``），
   不阻断 bootstrap，原始 ``__EXECUTOR_UNITS__=`` 行照常输出；
2. payload 边界：告警 payload 只含上述四键，error 截断 180 字，绝不回显
   原始证据行内容（单元名/sha/哨兵串不进告警）；
3. 成功不发 line 告警，``state.json`` 新增 ``evidence_line_error`` 仅失败时出现；
4. bootstrap 内嵌 loader（控制面下发的那份）同样带该告警。

全部离线：只写 tmp_path，不碰真实 /work/.executor，不联网。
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
SECRET_SENTINEL = "RAW-LINE-SENTINEL-do-not-leak-5249"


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
    return ex.ExecutorLoader(text, config_dir=config_dir, manifests=manifests, origin=ORIGIN)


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


def _warn_payloads(lines: list[str]) -> list[dict]:
    out = []
    for line in lines:
        if line.startswith(ex.EVIDENCE_PERSIST_MARKER + " "):
            out.append(json.loads(line[len(ex.EVIDENCE_PERSIST_MARKER) + 1:]))
    return out


def _line_warns(lines: list[str]) -> list[dict]:
    return [
        p for p in _warn_payloads(lines)
        if p.get("file") == ex.EVIDENCE_LINE_FILE_NAME
        or str(p.get("path") or "").endswith(ex.EVIDENCE_LINE_FILE_NAME)
    ]


def _fail_line_write(monkeypatch, message: str = "state dir read-only"):
    real = ex._atomic_write_text

    def flaky(path, text, **kw):
        if Path(path).name == ex.EVIDENCE_LINE_FILE_NAME:
            raise OSError(message)
        return real(path, text, **kw)

    monkeypatch.setattr(ex, "_atomic_write_text", flaky)
    return real


# ── 1. 直调 _persist_evidence_line：成功无告警、失败告警+边界 ─────────────────


def test_persist_evidence_line_success_no_warn(tmp_path: Path):
    lines: list[str] = []
    path = tmp_path / ex.EVIDENCE_LINE_FILE_NAME
    raw = f"{ex.EVIDENCE_MARKER}={{\"units\": []}}"
    ok, error = ex._persist_evidence_line(path, raw, emit=lines.append)
    assert (ok, error) == (True, "")
    assert lines == []
    assert path.read_text(encoding="utf-8") == raw + "\n"


def test_persist_evidence_line_failure_warns_with_bounded_payload(tmp_path, monkeypatch):
    long_msg = "disk gone " + "x" * 400
    _fail_line_write(monkeypatch, long_msg)
    lines: list[str] = []
    path = tmp_path / ex.EVIDENCE_LINE_FILE_NAME
    raw = f"{ex.EVIDENCE_MARKER}={{\"unit_names\": [\"{SECRET_SENTINEL}\"], \"sha256\": \"deadbeef\"}}"
    ok, error = ex._persist_evidence_line(path, raw, emit=lines.append)

    assert ok is False
    assert error == f"OSError: {long_msg[:180]}"
    assert len(error) == len("OSError: ") + 180
    # 恰一条告警行，payload 边界严格：四键、error 截断，不含原始行任何内容。
    assert len(lines) == 1
    assert lines[0].startswith(ex.EVIDENCE_PERSIST_MARKER + " ")
    payload = json.loads(lines[0][len(ex.EVIDENCE_PERSIST_MARKER) + 1:])
    assert set(payload) == {"ok", "path", "file", "error"}
    assert payload["ok"] is False
    assert payload["path"] == str(path)
    assert payload["file"] == ex.EVIDENCE_LINE_FILE_NAME
    assert payload["error"] == error
    assert SECRET_SENTINEL not in lines[0]
    assert "deadbeef" not in lines[0]
    assert ex.EVIDENCE_MARKER not in lines[0]


def test_persist_evidence_line_failure_warn_broken_emit_does_not_raise(tmp_path, monkeypatch):
    _fail_line_write(monkeypatch)

    def bad_emit(_line):
        raise BrokenPipeError("stdout gone")

    ok, error = ex._persist_evidence_line(
        tmp_path / ex.EVIDENCE_LINE_FILE_NAME, "__EXECUTOR_UNITS__={}", emit=bad_emit
    )
    assert ok is False and "read-only" in error


# ── 2. install 级：line 写失败不阻断、原始行照常、state 留痕 ───────────────────


def test_install_line_write_failure_warns_and_keeps_raw_line(tmp_path, monkeypatch):
    _fail_line_write(monkeypatch)
    lines: list[str] = []
    result = _install(tmp_path, emit=lines.append)

    # 不阻断：单元/evidence.json/state 照常，原始证据行恰一行。
    assert result["fatal"] == []
    assert result["evidence_ok"] is True
    assert result["evidence_line_ok"] is False
    assert "read-only" in result["evidence_line_error"]
    raw_lines = [ln for ln in lines if ln.startswith(ex.EVIDENCE_MARKER + "=")]
    assert len(raw_lines) == 1
    raw_payload = json.loads(raw_lines[0][len(ex.EVIDENCE_MARKER) + 1:])
    assert raw_payload["profile"] == "default"
    assert raw_payload["unit_names"] == ["pi", "pi-acp-pkg"]

    # stdout 告警：恰一条 evidence.line 的 __EXECUTOR_EVIDENCE__ 失败行，
    # 外加 evidence.json 的成功行（不被 line 的失败污染）。
    warns = _line_warns(lines)
    assert len(warns) == 1
    assert warns[0]["ok"] is False
    assert warns[0]["path"] == str(tmp_path / ex.EVIDENCE_LINE_FILE_NAME)
    assert "read-only" in warns[0]["error"]
    assert SECRET_SENTINEL not in json.dumps(warns[0])
    json_warns = [p for p in _warn_payloads(lines) if p.get("file") != ex.EVIDENCE_LINE_FILE_NAME]
    assert json_warns and json_warns[-1]["ok"] is True

    # state.json 留痕：ok=False + error；evidence.json 里原始行仍可复验。
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_line_ok"] is False
    assert "read-only" in state["evidence_line_error"]
    assert state["evidence_ok"] is True
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["evidence_line"] == raw_lines[0]
    # 写失败未落盘半截文件。
    assert not (tmp_path / ex.EVIDENCE_LINE_FILE_NAME).exists()


def test_install_line_failure_keeps_previous_line_file_intact(tmp_path, monkeypatch):
    """原子写提交点坏了，旧 evidence.line 原样保留（与 evidence.json 同语义）。"""
    path = tmp_path / ex.EVIDENCE_LINE_FILE_NAME
    path.write_text("previous-line\n", encoding="utf-8")
    _fail_line_write(monkeypatch)
    lines: list[str] = []
    result = _install(tmp_path, emit=lines.append)
    assert result["evidence_line_ok"] is False
    assert path.read_text(encoding="utf-8") == "previous-line\n"
    assert len(_line_warns(lines)) == 1


def test_install_success_no_line_warn_and_no_error_key(tmp_path):
    lines: list[str] = []
    result = _install(tmp_path, emit=lines.append)
    assert result["evidence_line_ok"] is True
    assert result["evidence_line_error"] == ""
    assert _line_warns(lines) == []
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_line_ok"] is True
    assert "evidence_line_error" not in state
    sibling = tmp_path / ex.EVIDENCE_LINE_FILE_NAME
    raw = [ln for ln in lines if ln.startswith(ex.EVIDENCE_MARKER + "=")][-1]
    assert sibling.read_text(encoding="utf-8") == raw + "\n"


def test_install_both_evidence_writes_fail_warns_are_distinguishable(tmp_path, monkeypatch):
    real = ex._atomic_write_text

    def flaky(path, text, **kw):
        if Path(path).name in (ex.EVIDENCE_FILE_NAME, ex.EVIDENCE_LINE_FILE_NAME):
            raise OSError("state dir read-only")
        return real(path, text, **kw)

    monkeypatch.setattr(ex, "_atomic_write_text", flaky)
    lines: list[str] = []
    result = _install(tmp_path, emit=lines.append)

    assert result["fatal"] == []
    assert result["evidence_ok"] is False and result["evidence_line_ok"] is False
    failed = [p for p in _warn_payloads(lines) if p["ok"] is False]
    assert len(failed) == 2
    paths = {p["path"] for p in failed}
    assert paths == {
        str(tmp_path / ex.EVIDENCE_FILE_NAME),
        str(tmp_path / ex.EVIDENCE_LINE_FILE_NAME),
    }
    assert len(_line_warns(lines)) == 1
    # 原始行仍输出，正是它让旁路写失败可被发现。
    assert len([ln for ln in lines if ln.startswith(ex.EVIDENCE_MARKER + "=")]) == 1


# ── 3. bootstrap 内嵌 loader：原始行 + line 告警同出 ──────────────────────────


def test_bootstrap_raw_line_and_line_warn_when_line_write_fails(tmp_path, monkeypatch, capsys):
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    assert "@@" not in code
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "evidence_line_warn_probe"}
    exec(compile(script, "<evidence-line-warn-probe>", "exec"), ns)  # noqa: S102
    ns["EXECUTOR_STATE_DIR"] = str(tmp_path)
    ns["executor_installers"] = lambda: _installers()
    ns["npm_cache_dir"] = lambda: str(tmp_path / "cache" / "npm")

    real = ns["_atomic_write_text"]

    def flaky(path, text, **kw):
        if Path(path).name == ex.EVIDENCE_LINE_FILE_NAME:
            raise OSError("state dir read-only")
        return real(path, text, **kw)

    ns["_atomic_write_text"] = flaky

    result = ns["run_executor_units"]("22.23.4")
    out = capsys.readouterr().out.splitlines()

    assert result["evidence_line_ok"] is False
    assert "read-only" in result["evidence_line_error"]
    # bootstrap 原始行：恰一行 __EXECUTOR_UNITS__，且与 evidence.json 同源。
    raw = [ln for ln in out if ln.startswith(ex.EVIDENCE_MARKER + "=")]
    assert len(raw) == 1
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["evidence_line"] == raw[0]
    payload = json.loads(raw[0][len(ex.EVIDENCE_MARKER) + 1:])
    assert doc["units"] == payload["units"] and doc["profile"] == payload["profile"]
    # stdout 告警行在原始行之外，让只看 stdout 的核查当场可见。
    warns = _line_warns(out)
    assert len(warns) == 1
    assert warns[0]["ok"] is False
    assert warns[0]["path"] == str(tmp_path / ex.EVIDENCE_LINE_FILE_NAME)
    assert "read-only" in warns[0]["error"]
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_line_ok"] is False
    assert "read-only" in state["evidence_line_error"]
