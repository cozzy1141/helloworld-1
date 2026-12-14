#!/usr/bin/env python3
"""执行端装载证据落盘单测（2026-12-14 lane，EXECUTOR-EVIDENCE-PERSIST-20261214）。

事故背景（4883 只读核查）：部署后回测要求“新租约能核到 ``__EXECUTOR_UNITS__``
证据”，但该证据行只打到 bootstrap stdout，租约落盘物里只有 pi 版本信息；同目录
的 ``/work/.executor/executor.yaml`` 是 stale 副本（无 foresight profile）且
**没有任何读取方**，却被当成配置在核。本 lane 的契约：

1. ``install()`` 把证据（单元清单 + 配置**实际读取路径**/来源 + profile + 时间戳
   + manifest 读取方式）原子落盘到 state 目录的 ``evidence.json``（与 state.json
   同目录，最小改动），``state.json`` 里也留指针/来源字段；
2. 证据写失败**不阻断 bootstrap**（降级成 ``__EXECUTOR_EVIDENCE__`` 告警行）；
3. state 目录里不再生成 ``executor.yaml`` 副本（改名 ``executor.snapshot.json``），
   旧副本只在“确认是装载器自己的 state 目录 + 不是读取源”时清除。

全部离线：不联网、不装包、不碰真实 ``/work/.executor``。
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402

CONFIG_PATH = ROOT / "executor.yaml"
MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"
ORIGIN = {"path": "/app/executor.yaml", "source": "image"}


def _config_text(profile: str = "default") -> str:
    return json.dumps({
        "version": 1,
        "default_profile": profile,
        "profiles": {
            profile: {
                "default_model": "pi/1.8.0",
                "agents": [{"manifest": "agents/pi.json"}],
                "artifacts": [{"manifest": "artifacts/pi-acp-pkg.json"}],
            }
        },
    })


def _loader(*, config_dir: Path, origin=ORIGIN) -> ex.ExecutorLoader:
    text = _config_text()
    manifests = ex.collect_manifest_files(
        text, config_dir=ROOT, manifest_root=MANIFEST_ROOT
    )
    return ex.ExecutorLoader(
        text, config_dir=config_dir, manifests=manifests, origin=origin
    )


def _installers(detail: str = "installed:1.8.0"):
    return {
        "npm": lambda _u, _f: detail,
        "artifact": lambda _u, _f: "downloaded",
        "unavailable": lambda _u, _f: "unavailable",
    }


def _install(tmp_path: Path, *, origin=ORIGIN, emit=None, detail="installed:1.8.0"):
    loader = _loader(config_dir=tmp_path, origin=origin)
    return loader.install(
        "default",
        installers=_installers(detail),
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=emit or (lambda _line: None),
    )


# ── 1. 证据内容：units + config_path + profile + 时间戳 ─────────────────────


def test_evidence_file_has_units_config_path_profile_and_ts(tmp_path: Path):
    result = _install(tmp_path)
    path = tmp_path / ex.EVIDENCE_FILE_NAME
    assert result["evidence_ok"] is True
    assert result["evidence_path"] == str(path)
    doc = json.loads(path.read_text(encoding="utf-8"))

    assert doc["version"] == ex.EVIDENCE_VERSION
    assert doc["marker"] == "__EXECUTOR_UNITS__"
    assert doc["profile"] == "default"
    assert doc["default_model"]  # profile 语义的其余部分也留档
    # 配置**实际读取路径**：报告里被质疑的那一项。
    assert doc["config_path"] == "/app/executor.yaml"
    assert doc["config_source"] == "image"
    assert doc["config_sha256"] == hashlib.sha256(_config_text().encode()).hexdigest()
    # 时间戳：机器可读 + 人可读各一份。
    assert isinstance(doc["ts"], int) and doc["ts"] > 0
    assert doc["ts_iso"].endswith("Z") and "T" in doc["ts_iso"]
    # 单元清单与 state.json / stdout 证据行同源。
    names = [u["name"] for u in doc["units"]]
    assert names == ["pi", "pi-acp-pkg"]
    assert doc["unit_count"] == 2
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert doc["units"] == state["units"]
    assert state["config_path"] == "/app/executor.yaml"
    assert state["config_source"] == "image"
    assert state["evidence_path"] == str(path) and state["evidence_ok"] is True
    assert doc["state_path"] == str(tmp_path / "state.json")


def test_evidence_records_manifest_read_sources_and_never_reads_state_dir(tmp_path: Path):
    """manifest 全部随 bootstrap 嵌入：证据里必须看得出“没读 state 目录里的副本”。"""
    _install(tmp_path)
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    keys = {m["key"]: m for m in doc["manifests"]}
    assert keys["agents/pi.json"]["via"] == "embedded"
    assert keys["artifacts/pi-acp-pkg.json"]["via"] == "embedded"
    # 证据里的快照被显式标注为**非**读取源。
    assert doc["config_snapshot_is_read_source"] is False
    assert doc["config_snapshot"].endswith(ex.CONFIG_SNAPSHOT_NAME)


def test_evidence_includes_fallback_and_overlay_origin(tmp_path: Path):
    origin = {
        "path": "/app/executor.yaml",
        "source": "image-fallback",
        "fallback": {"path": "/home/bridge/.config/colab-lab/executor/executor.yaml",
                     "source": "config-dir", "reason": "ConfigError: boom"},
        "overlay_root": "/home/bridge/.config/colab-lab/executor/manifests",
    }
    _install(tmp_path, origin=origin)
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["config_source"] == "image-fallback"
    assert doc["config_origin"]["fallback"]["reason"] == "ConfigError: boom"
    assert doc["config_origin"]["overlay_root"].endswith("manifests")


# ── 2. 原子写：读方永远看不到半截文件 ────────────────────────────────────────


def test_evidence_write_is_atomic_no_tmp_left_behind(tmp_path: Path):
    _install(tmp_path)
    path = tmp_path / ex.EVIDENCE_FILE_NAME
    assert path.is_file()
    assert [p.name for p in tmp_path.iterdir() if p.name.endswith(".tmp")] == []
    json.loads(path.read_text(encoding="utf-8"))  # 完整可解析


def test_evidence_replace_failure_keeps_previous_file_intact(tmp_path: Path, monkeypatch):
    """os.replace 是原子提交点：它坏了，旧证据必须原样保留（不是被截断）。"""
    path = tmp_path / ex.EVIDENCE_FILE_NAME
    path.write_text('{"old": true}\n', encoding="utf-8")

    real_replace = ex.os.replace

    def boom(src, dst, *a, **kw):
        # 只打在证据文件的原子提交点上，其余写入照旧走真实现。
        if Path(dst).name == ex.EVIDENCE_FILE_NAME:
            raise OSError("disk gone")
        return real_replace(src, dst, *a, **kw)

    monkeypatch.setattr(ex.os, "replace", boom)
    result = _install(tmp_path)
    assert result["evidence_ok"] is False
    assert path.read_text(encoding="utf-8") == '{"old": true}\n'
    assert not (tmp_path / (ex.EVIDENCE_FILE_NAME + ".tmp")).exists()


# ── 3. 失败不阻断 bootstrap ─────────────────────────────────────────────────


def test_evidence_failure_does_not_block_install(tmp_path: Path, monkeypatch):
    lines: list[str] = []
    real = ex._atomic_write_text

    def flaky(path, text, **kw):
        if Path(path).name == ex.EVIDENCE_FILE_NAME:
            raise OSError("state dir read-only")
        return real(path, text, **kw)

    monkeypatch.setattr(ex, "_atomic_write_text", flaky)
    result = _install(tmp_path, emit=lines.append)

    # 装载照常完成：单元状态、fatal、state.json 都还在。
    assert result["fatal"] == []
    assert {r["name"]: r["status"] for r in result["units"]}["pi"] == "ok"
    assert result["evidence_ok"] is False
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["evidence_ok"] is False
    assert "read-only" in state["evidence_error"]
    # stdout 仍给出 __EXECUTOR_UNITS__ 证据行 + 一条落盘失败告警。
    assert any(line.startswith(ex.EVIDENCE_MARKER) for line in lines)
    warn = [line for line in lines if line.startswith(ex.EVIDENCE_PERSIST_MARKER)]
    assert len(warn) == 1
    payload = json.loads(warn[0][len(ex.EVIDENCE_PERSIST_MARKER) + 1:])
    assert payload["ok"] is False and "read-only" in payload["error"]


def test_evidence_success_emits_path_marker(tmp_path: Path):
    lines: list[str] = []
    _install(tmp_path, emit=lines.append)
    payload = [
        json.loads(line[len(ex.EVIDENCE_PERSIST_MARKER) + 1:])
        for line in lines if line.startswith(ex.EVIDENCE_PERSIST_MARKER)
    ][-1]
    assert payload["ok"] is True
    assert payload["path"] == str(tmp_path / ex.EVIDENCE_FILE_NAME)


def test_evidence_line_matches_stdout_payload(tmp_path: Path):
    """落盘证据必须能替代 stdout 行被复验（profile + units 完全一致）。"""
    lines: list[str] = []
    _install(tmp_path, emit=lines.append)
    stdout_payload = json.loads(
        [line for line in lines if line.startswith(ex.EVIDENCE_MARKER)][-1][
            len(ex.EVIDENCE_MARKER) + 1:
        ]
    )
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["profile"] == stdout_payload["profile"]
    assert doc["units"] == stdout_payload["units"]


# ── 4. stale /work/.executor/executor.yaml 不再误导 ─────────────────────────


def test_legacy_config_copy_removed_and_replaced_by_snapshot(tmp_path: Path):
    # 先按旧版行为造一份 stale 副本 + 一个“上一次装载”的痕迹（state.json）。
    (tmp_path / "state.json").write_text('{"version": 1}\n', encoding="utf-8")
    legacy = tmp_path / ex.DEFAULT_CONFIG_NAME
    legacy.write_text(json.dumps({"version": 1, "default_profile": "old",
                                  "profiles": {"old": {"agents": []}}}), encoding="utf-8")
    result = _install(tmp_path)

    assert not legacy.exists()  # 不再误导审计
    snapshot = tmp_path / ex.CONFIG_SNAPSHOT_NAME
    assert snapshot.exists()
    assert json.loads(snapshot.read_text(encoding="utf-8"))["default_profile"] == "default"
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["legacy_config_copy_removed"] is True
    assert result["config_path"] == "/app/executor.yaml"


def test_legacy_copy_is_kept_when_it_is_the_read_source(tmp_path: Path):
    """配置读取源恰好就是该文件时绝不删（防误删真配置）。"""
    (tmp_path / "state.json").write_text('{"version": 1}\n', encoding="utf-8")
    legacy = tmp_path / ex.DEFAULT_CONFIG_NAME
    legacy.write_text(_config_text(), encoding="utf-8")
    _install(tmp_path, origin={"path": str(legacy), "source": "config-dir"})
    assert legacy.exists()
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["legacy_config_copy_removed"] is False


def test_legacy_copy_is_kept_outside_loader_state_dir(tmp_path: Path):
    """不是装载器 state 目录（无 state.json / units/）就不动别人的 executor.yaml。"""
    assert ex.drop_legacy_config_copy(tmp_path) is False
    legacy = tmp_path / ex.DEFAULT_CONFIG_NAME
    legacy.write_text(json.dumps({"version": 1, "profiles": {}}), encoding="utf-8")
    assert ex.drop_legacy_config_copy(tmp_path) is False
    assert legacy.exists()


def test_legacy_copy_with_non_config_content_is_kept(tmp_path: Path):
    (tmp_path / "units").mkdir()  # 看起来像 state 目录
    legacy = tmp_path / ex.DEFAULT_CONFIG_NAME
    legacy.write_text("not: json\n", encoding="utf-8")
    assert ex.drop_legacy_config_copy(tmp_path) is False
    assert legacy.exists()


# ── 5. 控制面 → 租约侧的 origin 传递 ────────────────────────────────────────


def test_bootstrap_carries_config_origin_and_renders_without_placeholders():
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-token")
    assert "@@EXECUTOR_CONFIG_ORIGIN@@" not in code
    assert "@@" not in code
    origin = el._executor_render_values(el.LeaseConfig())["EXECUTOR_CONFIG_ORIGIN"]
    assert origin["path"].endswith("executor.yaml")
    assert origin["source"] == "image"  # 仓库内配置 = 镜像配置
    compile(code, "<bootstrap>", "exec")


def test_load_config_origin_normalizes_blank_and_scalar():
    assert ex.normalize_origin("") == {}
    assert ex.normalize_origin(None) == {}
    assert ex.normalize_origin("/app/executor.yaml") == {"path": "/app/executor.yaml"}
    assert ex.normalize_origin({"path": "/x", "source": "", "fallback": None}) == {"path": "/x"}


# ── 6. 模拟 bootstrap 装载一次：stdout 与落盘证据同源 ────────────────────────


def test_bootstrap_simulated_load_persists_matching_evidence(tmp_path: Path, capsys):
    """把内嵌 bootstrap 的 loader 段拿到本进程跑一次（离线 installer 桩）。"""
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "executor_evidence_probe"}
    exec(compile(script, "<executor-evidence-probe>", "exec"), ns)  # noqa: S102
    ns["EXECUTOR_STATE_DIR"] = str(tmp_path)
    ns["executor_installers"] = lambda: _installers("cache-hit:1.8.0")
    ns["npm_cache_dir"] = lambda: str(tmp_path / "cache" / "npm")

    result = ns["run_executor_units"]("22.23.4")
    out = [line for line in capsys.readouterr().out.splitlines()
           if line.startswith(ex.EVIDENCE_MARKER)]
    assert len(out) == 1

    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["profile"] == result["profile"]
    assert doc["units"] == json.loads(out[0][len(ex.EVIDENCE_MARKER) + 1:])["units"]
    # 真实 bootstrap 里 origin 来自控制面，不再是空。
    assert doc["config_path"].endswith("executor.yaml")
    assert doc["config_source"] in ("image", "config-dir", "env")


@pytest.mark.parametrize("profile", ["default", "agents"])
def test_evidence_profile_matches_selected_profile(tmp_path: Path, profile: str):
    text = json.dumps({
        "version": 1,
        "default_profile": "default",
        "profiles": {
            "default": {"agents": [{"manifest": "agents/pi.json"}]},
            "agents": {"agents": [{"manifest": "agents/pi.json"},
                                  {"manifest": "agents/claude.json"}]},
        },
    })
    loader = ex.ExecutorLoader(
        text, config_dir=tmp_path, origin=ORIGIN,
        manifests=ex.collect_manifest_files(text, config_dir=ROOT, manifest_root=MANIFEST_ROOT),
    )
    loader.install(
        profile, installers=_installers(), facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json", emit=lambda _line: None,
    )
    doc = json.loads((tmp_path / ex.EVIDENCE_FILE_NAME).read_text(encoding="utf-8"))
    assert doc["profile"] == profile
    assert doc["default_profile"] == "default"
