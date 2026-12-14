#!/usr/bin/env python3
"""执行端装载器 Phase 1 单测：清单解析 / 多 profile / 幂等 / 单元降级。

全部离线：不联网、不装 npm 包、不碰真实 /work/.executor。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402

CONFIG_PATH = ROOT / "executor.yaml"
MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"


def _text_config() -> str:
    return CONFIG_PATH.read_text(encoding="utf-8")


def _loader(config: str | dict | None = None, *, config_dir: Path | None = None) -> ex.ExecutorLoader:
    text = _text_config() if config is None else config
    manifests = (
        ex.collect_manifest_files(
            text, config_dir=config_dir or ROOT, manifest_root=MANIFEST_ROOT
        )
        if isinstance(text, str)
        else {"files": {}, "dirs": {}}
    )
    return ex.ExecutorLoader(
        text, config_dir=config_dir or ROOT, manifests=manifests
    )


def test_parse_yaml_subset_and_manifests():
    doc = ex.parse_yaml(
        "# comment\nversion: 1\ndefault_profile: default\n"
        "profiles:\n  default:\n    agents: []\n    mcp: []\n"
        "    skills: []\n    default_model: \"pi/1.8.0\"\n"
    )
    assert doc["version"] == 1
    assert doc["profiles"]["default"]["agents"] == []
    assert doc["profiles"]["default"]["default_model"] == "pi/1.8.0"

    cfg = _loader()
    default = cfg.select()
    units = cfg.resolve(default)
    by_name = {u["name"]: u for u in units}
    assert set(by_name) == {"pi", "pi-acp-pkg"}
    assert by_name["pi"]["source"]["package"] == "@earendil-works/pi-coding-agent@1.8.0"
    assert by_name["pi"]["version"] == "1.8.0"
    assert by_name["pi"]["bootstrap_fatal"] is True
    assert by_name["pi"]["marker"] == "__BRIDGE_PI__"
    assert by_name["pi-acp-pkg"]["sha256"].startswith("1477fc85")
    assert by_name["pi-acp-pkg"]["bootstrap_fatal"] is True
    assert all(u["section"] in ("agents", "artifacts") for u in units)


def test_multiple_profiles_can_be_selected():
    cfg = _loader()
    default = cfg.select()
    custom = cfg.select("pi-plus")
    assert custom["name"] == "pi-plus"
    assert default["name"] == "default"
    names = {u["name"] for u in cfg.resolve(custom)}
    assert {"claude", "qoder", "codex", "io.colab-lab/executor-probe", "executor-probe"} <= names
    # Phase 5：可选单元都有真实 installer（npm-prefix / artifact / mcp / skill），
    # 不再有 installer: unavailable 的占位；仍必须是显式 opt-in 且非 fatal。
    optional = {
        u["name"]: u for u in cfg.resolve(custom) if u["name"] not in ("pi", "pi-acp-pkg")
    }
    assert optional and all(u["explicit_optin"] for u in optional.values())
    assert all(u["installer"] != "unavailable" for u in optional.values())
    assert all(not u["bootstrap_fatal"] for u in optional.values())
    with pytest.raises(ex.ConfigError):
        cfg.select("does-not-exist")


def test_idempotent_rerun_writes_marker_and_state(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    state = tmp_path / "state.json"
    calls: list[str] = []

    def npm(unit, facts):
        calls.append(f"{unit['name']}:{facts['node_version']}")
        return "installed:1.8.0" if len(calls) == 1 else "cached:1.8.0"

    def artifact(unit, _facts):
        return "cached"

    installers = {"npm": npm, "artifact": artifact, "unavailable": lambda *_: "unavailable"}
    lines: list[str] = []
    first = cfg.install(
        "default", installers=installers,
        facts={"node_version": "22.23.4"}, state_path=state,
        emit=lines.append,
    )
    second = cfg.install(
        "default", installers=installers,
        facts={"node_version": "22.23.4"}, state_path=state,
        emit=lines.append,
    )
    assert first["fatal"] == [] and second["fatal"] == []
    assert calls == ["pi:22.23.4", "pi:22.23.4"]  # loader 仍调用 installer 做版本比对
    rows = {r["name"]: r for r in second["units"]}
    assert rows["pi"]["status"] == "cached" and rows["pi"]["detail"] == "cached:1.8.0"
    assert rows["pi"]["marker_hit"] is True
    assert rows["pi-acp-pkg"]["status"] == "cached"
    evidence = [line for line in lines if line.startswith(ex.EVIDENCE_MARKER)]
    assert len(evidence) == 2
    assert json.loads(evidence[-1][len(ex.EVIDENCE_MARKER) + 1:])["profile"] == "default"
    assert any(line == "__BRIDGE_PI__ 1.8.0" for line in lines)
    doc = json.loads(state.read_text())
    assert doc["profile"] == "default"
    assert doc["updated"] > 0
    assert (tmp_path / "units" / "pi.sha256").read_text().strip() == rows["pi"]["sha256"]
    # 20261214 lane：配置副本改名成显式 snapshot，且 state 目录里不再出现
    # 会被误当成读取源的 ``executor.yaml``（旧版行为）。
    assert (tmp_path / ex.CONFIG_SNAPSHOT_NAME).exists()
    assert not (tmp_path / ex.DEFAULT_CONFIG_NAME).exists()
    assert json.loads((tmp_path / ex.CONFIG_SNAPSHOT_NAME).read_text())["version"] == 1
    assert (tmp_path / ex.EVIDENCE_FILE_NAME).exists()
    assert doc["evidence_path"] == str(tmp_path / ex.EVIDENCE_FILE_NAME)
    assert doc["evidence_ok"] is True


def test_single_unit_failure_degrades_and_only_fatal_units_block(tmp_path: Path):
    cfg = ex.ExecutorLoader({
        "version": 1,
        "default_profile": "p",
        "profiles": {
            "p": {
                "agents": [
                    {"name": "optional", "version": "1", "installer": "bad", "enabled": True,
                     "bootstrap_fatal": False},
                    {"name": "core", "version": "1", "installer": "good", "enabled": True,
                     "bootstrap_fatal": True},
                ]
            }
        },
    }, config_dir=tmp_path)
    installers = {
        "bad": lambda _u, _f: (_ for _ in ()).throw(RuntimeError("boom")),
        "good": lambda _u, _f: "installed:1",
    }
    result = cfg.install(
        installers=installers, facts={}, state_path=tmp_path / "state.json", emit=lambda _: None
    )
    rows = {r["name"]: r for r in result["units"]}
    assert rows["optional"]["status"] == "failed"
    assert "RuntimeError" in rows["optional"]["detail"]
    assert rows["core"]["status"] == "ok"
    assert result["fatal"] == []

    # 只有 bootstrap_fatal 单元失败才上报 fatal（由 bootstrap 调 fail()）。
    cfg.config["profiles"]["p"]["agents"][1]["bootstrap_fatal"] = True
    installers["good"] = lambda _u, _f: "npm-failed"
    result = cfg.install(
        installers=installers, facts={}, state_path=tmp_path / "state.json", emit=lambda _: None
    )
    assert result["fatal"] and all("core:" in f for f in result["fatal"])


def test_disabled_and_condition_units_are_skipped(tmp_path: Path):
    cfg = ex.ExecutorLoader({
        "version": 1,
        "default_profile": "p",
        "profiles": {
            "p": {
                "agents": [
                    {"name": "old-node", "version": "1", "installer": "npm",
                     "dependencies": {"node_min": "24.0"}},
                    {"name": "off", "version": "1", "installer": "npm", "enabled": False},
                    {"name": "explicit", "version": "1", "installer": "npm",
                     "enabled_when": "explicit", "enabled": True},
                ]
            }
        },
    }, config_dir=tmp_path)
    result = cfg.install(
        installers={"npm": lambda *_: "installed:1"},
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lambda _: None,
    )
    rows = {r["name"]: r["status"] for r in result["units"]}
    assert rows == {"old-node": "degraded", "off": "skipped", "explicit": "ok"}


def test_credentials_rejected_in_config_and_manifest():
    with pytest.raises(ex.ConfigError):
        ex.ExecutorLoader({
            "version": 1, "default_profile": "p",
            "profiles": {"p": {"agents": []}},
            "relay_token": "must-not-be-here",
        }, config_dir=ROOT)

    with pytest.raises(ex.ConfigError):
        ex.assert_no_credentials({"url": "https://user:pass@example.invalid/x"})


def test_embedded_loader_does_not_run_cli_as_main():
    """bootstrap 自身是 __main__；嵌入 loader 不能误跑离线自检 CLI。"""
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "__main__"}
    exec(compile(script, "<embedded-loader-main>", "exec"), ns)  # noqa: S102
    assert ns["EXECUTOR_EMBEDDED"] is True
    assert callable(ns["ExecutorLoader"])
    assert ns["EVIDENCE_MARKER"] == "__EXECUTOR_UNITS__"


def test_evaluate_when_uses_versions_not_strings():
    assert ex.evaluate_when("node>=22.19", {"node_version": "22.23.4"})
    assert not ex.evaluate_when("node>=22.19", {"node_version": "22.18.9"})
    assert ex.evaluate_when("explicit", {}, {"explicit_optin": True})
    assert not ex.evaluate_when("explicit", {}, {})
