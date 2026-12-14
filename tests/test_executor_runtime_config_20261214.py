#!/usr/bin/env python3
"""运行时 executor.yaml + manifests overlay 单测（2026-12-14 lane）。

覆盖：

0. 路径契约（与 bridge UI 支共用）：默认运行时配置 =
   ``~/.config/colab-lab/executor/executor.yaml``，overlay 根 =
   ``~/.config/colab-lab/executor/manifests/``；配置根下的旧布局
   （``<config>/executor.yaml`` + ``<config>/executor-manifests/``）不再被读取。
1. 三级优先级：``COLAB_LEASE_EXECUTOR_CONFIG`` > 专用配置子目录 executor.yaml >
   镜像内 /app/executor.yaml；显式路径不存在时向下回退。
2. overlay：同相对路径覆盖镜像 manifest，新文件即新增单元，skill 目录整目录覆盖；
   overlay 只读，不复制进镜像路径。
3. 非法运行时配置（解析失败 / profile 引用不存在 / 含凭据字段 / overlay 清单损坏）
   回退镜像配置 + error 日志，不抛给租约池。
4. 无运行时文件时与现状完全一致（config/manifests 与显式镜像路径逐字节相同）。
5. 生效时机：每次 build_bootstrap 重新读盘（改文件后新租约即生效）。

全部离线：只读仓库内 executor.yaml / manifests，写 tmp_path。
"""

from __future__ import annotations

import json
import logging
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import executor_loader as ex  # noqa: E402

IMAGE_CONFIG = ROOT / "executor.yaml"
IMAGE_MANIFESTS = ROOT / "harness" / "executor" / "manifests"


def _config_text(*, default_profile: str = "default", extra_agents: tuple[str, ...] = ()) -> str:
    """最小合法配置：default 引用镜像 agents/pi.json，可加 overlay 新单元。"""
    agents = [{"manifest": "agents/pi.json"}, *({"manifest": rel} for rel in extra_agents)]
    profiles = {
        "default": {"agents": agents, "artifacts": [], "mcp": [], "skills": []},
        "alt": {
            "agents": [{"manifest": "agents/pi.json"}],
            "artifacts": [],
            "mcp": [],
            "skills": [],
            "description": "另一个 profile",
        },
    }
    return json.dumps(
        {"version": 1, "default_profile": default_profile, "profiles": profiles},
        ensure_ascii=False,
        indent=2,
    )


def _runtime_dir(cfg_dir: Path) -> Path:
    """契约布局：配置根下的专用子目录 ``executor/``（不是配置根本身）。"""
    return cfg_dir / ex.DEFAULT_RUNTIME_SUBDIR


def _overlay_dir(cfg_dir: Path) -> Path:
    """契约布局：``executor/manifests/``（旧布局 ``executor-manifests/`` 不读）。"""
    return _runtime_dir(cfg_dir) / ex.DEFAULT_OVERLAY_DIR_NAME


def _write_runtime_config(cfg_dir: Path, text: str) -> Path:
    runtime_dir = _runtime_dir(cfg_dir)
    runtime_dir.mkdir(parents=True, exist_ok=True)
    path = runtime_dir / ex.DEFAULT_CONFIG_NAME
    path.write_text(text, encoding="utf-8")
    return path


def _manifest_doc(name: str, *, version: str = "9.9.9") -> str:
    return json.dumps(
        {
            "name": name,
            "version": version,
            "installer": "npm",
            "source": {"type": "npm", "package": f"@example/{name}@{version}"},
            "enabled_when": "explicit",
        },
        ensure_ascii=False,
    )


# ── 0. 路径契约 ───────────────────────────────────────────────────────────────


def test_runtime_config_contract_paths():
    """契约钉死：专用子目录 executor/ + executor.yaml，overlay 为 manifests/。"""
    assert ex.DEFAULT_RUNTIME_SUBDIR == "executor"
    assert ex.DEFAULT_CONFIG_NAME == "executor.yaml"
    assert ex.DEFAULT_OVERLAY_DIR_NAME == "manifests"

    root = el.config.config_dir()
    assert el.runtime_executor_config_dir() == root / "executor"
    assert el.runtime_executor_config() == root / "executor" / "executor.yaml"
    assert el.runtime_executor_manifest_root() == root / "executor" / "manifests"


def test_default_runtime_path_under_dot_config_colab_lab_executor(tmp_path: Path, monkeypatch):
    """无 env 覆盖时默认落在 ``~/.config/colab-lab/executor/``（不是配置根）。

    ``config.DEFAULT_CONFIG_DIR`` 在 import 时展开，所以这里断言相对结构：
    默认根尾段是 ``.config/colab-lab``，子目录固定为 ``executor``。
    """
    monkeypatch.delenv("COLAB_LAB_CONFIG", raising=False)
    root = el.config.config_dir()
    assert root.parts[-2:] == (".config", "colab-lab")
    assert root.name == "colab-lab"
    assert el.runtime_executor_config() == root / "executor" / "executor.yaml"
    assert el.runtime_executor_manifest_root() == root / "executor" / "manifests"
    # 旧布局位置（配置根下）明确不是默认运行时路径。
    assert el.runtime_executor_config() != root / "executor.yaml"
    assert el.runtime_executor_manifest_root() != root / "executor-manifests"


def test_legacy_root_layout_is_ignored(tmp_path: Path, monkeypatch):
    """旧 4791 布局（配置根下 executor.yaml + executor-manifests/）等同无运行时文件。"""
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    (cfg_dir / "executor.yaml").write_text(_config_text(default_profile="alt"), encoding="utf-8")
    legacy_overlay = cfg_dir / "executor-manifests" / "agents"
    legacy_overlay.mkdir(parents=True)
    (legacy_overlay / "pi.json").write_text(_manifest_doc("pi-legacy"), encoding="utf-8")

    path, source = el.resolve_executor_config_path(el.LeaseConfig())
    assert (path, source) == (IMAGE_CONFIG, "image")

    bundle = el._executor_bundle(el.LeaseConfig())
    assert bundle["config"] == IMAGE_CONFIG.read_text(encoding="utf-8")
    assert "fallback" not in bundle
    # 旧 overlay 不被采纳：既没覆盖也没新增单元。
    assert bundle["manifests"]["overlay"]["root"] == ""
    assert bundle["manifests"]["files"] == {
        rel: (IMAGE_MANIFESTS / rel).read_text(encoding="utf-8")
        for rel in bundle["manifests"]["files"]
    }
    assert "pi-legacy" not in json.dumps(bundle["manifests"])


# ── 1. 三级优先级 ─────────────────────────────────────────────────────────────


def test_priority_image_when_nothing_runtime(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(tmp_path / "cfg-empty"))
    path, source = el.resolve_executor_config_path(el.LeaseConfig())
    assert source == "image"
    assert path == el.default_executor_config() == IMAGE_CONFIG


def test_priority_config_dir_over_image(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    runtime = _write_runtime_config(cfg_dir, _config_text())

    path, source = el.resolve_executor_config_path(el.LeaseConfig())
    assert (path, source) == (runtime, "config-dir")


def test_priority_env_over_config_dir(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, _config_text())
    explicit = tmp_path / "explicit.yaml"
    explicit.write_text(_config_text(default_profile="alt"), encoding="utf-8")

    path, source = el.resolve_executor_config_path(el.LeaseConfig(executor_config=str(explicit)))
    assert (path, source) == (explicit, "env")

    # 走真实 bundle：env 配置的 default_profile 生效（alt），不是配置目录那份额。
    cfg = el.LeaseConfig(executor_config=str(explicit))
    bundle = el._executor_bundle(cfg)
    assert bundle["config"] == explicit.read_text(encoding="utf-8")
    assert json.loads(bundle["config"])["default_profile"] == "alt"


def test_missing_env_path_falls_back_without_breaking_lease(tmp_path: Path, monkeypatch, caplog):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    runtime = _write_runtime_config(cfg_dir, _config_text())

    cfg = el.LeaseConfig(executor_config=str(tmp_path / "does-not-exist.yaml"))
    with caplog.at_level(logging.WARNING, logger="executor_lease"):
        path, source = el.resolve_executor_config_path(cfg)
    assert (path, source) == (runtime, "config-dir")
    assert "executor_config_missing" in caplog.text


# ── 2. overlay 覆盖 / 新增 ────────────────────────────────────────────────────


def test_overlay_overrides_manifest_without_touching_image(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, _config_text())
    overlay = _overlay_dir(cfg_dir)
    (overlay / "agents").mkdir(parents=True)
    (overlay / "agents" / "pi.json").write_text(
        _manifest_doc("pi-overlay", version="2.0.0"), encoding="utf-8"
    )
    image_before = (IMAGE_MANIFESTS / "agents" / "pi.json").read_text(encoding="utf-8")

    bundle = el._executor_bundle(el.LeaseConfig())
    loader = ex.ExecutorLoader(
        bundle["config"],
        config_dir=_runtime_dir(cfg_dir),
        manifests=bundle["manifests"],
        overlay_dir=str(overlay),
    )
    units = loader.resolve(loader.select())
    assert [u["name"] for u in units] == ["pi-overlay"]
    assert bundle["manifests"]["overlay"]["files"] == ["agents/pi.json"]
    # overlay 只读：镜像清单一个字节都没变，也没有被复制进镜像路径。
    assert (IMAGE_MANIFESTS / "agents" / "pi.json").read_text(encoding="utf-8") == image_before
    assert not (IMAGE_MANIFESTS / "agents" / "pi-overlay.json").exists()


def test_overlay_adds_new_unit_referenced_by_runtime_profile(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, _config_text(extra_agents=("agents/extra.json",)))
    overlay = _overlay_dir(cfg_dir)
    (overlay / "agents").mkdir(parents=True)
    (overlay / "agents" / "extra.json").write_text(_manifest_doc("extra-agent"), encoding="utf-8")

    bundle = el._executor_bundle(el.LeaseConfig())
    loader = ex.ExecutorLoader(
        bundle["config"],
        config_dir=_runtime_dir(cfg_dir),
        manifests=bundle["manifests"],
        overlay_dir=str(overlay),
    )
    units = loader.resolve(loader.select())
    assert [u["name"] for u in units] == ["pi", "extra-agent"]
    assert "agents/extra.json" in bundle["manifests"]["files"]
    assert bundle["manifests"]["overlay"]["files"] == ["agents/extra.json"]


def test_overlay_skill_dir_whole_override(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    text = json.dumps(
        {
            "version": 1,
            "default_profile": "default",
            "profiles": {
                "default": {
                    "agents": [{"manifest": "agents/pi.json"}],
                    "artifacts": [],
                    "mcp": [],
                    "skills": [{"dir": "skills/executor-probe", "enabled": True}],
                }
            },
        }
    )
    _write_runtime_config(cfg_dir, text)
    overlay = _overlay_dir(cfg_dir)
    skill_dir = overlay / "skills" / "executor-probe"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: overlay-probe\nversion: 2\ndescription: overlay 覆盖的 skill\n---\nbody\n",
        encoding="utf-8",
    )

    bundle = el._executor_bundle(el.LeaseConfig())
    assert bundle["manifests"]["overlay"]["dirs"] == ["skills/executor-probe"]
    loader = ex.ExecutorLoader(
        bundle["config"],
        config_dir=_runtime_dir(cfg_dir),
        manifests=bundle["manifests"],
        overlay_dir=str(overlay),
    )
    units = loader.resolve(loader.select())
    skill = next(u for u in units if u["section"] == "skills")
    assert skill["name"] == "overlay-probe"


# ── 3. 非法运行时配置：回退镜像 + error 日志 ─────────────────────────────────


def _assert_image_fallback(bundle: dict, cfg_dir: Path) -> None:
    assert bundle["config"] == IMAGE_CONFIG.read_text(encoding="utf-8")
    assert bundle["fallback"]["path"] == str(_runtime_dir(cfg_dir) / ex.DEFAULT_CONFIG_NAME)
    assert bundle["fallback"]["source"] == "config-dir"


def test_unparsable_runtime_config_falls_back(tmp_path: Path, monkeypatch, caplog):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, "{ this is: not, valid\n")

    with caplog.at_level(logging.ERROR, logger="executor_lease"):
        bundle = el._executor_bundle(el.LeaseConfig())
    _assert_image_fallback(bundle, cfg_dir)
    assert "executor_config_invalid" in caplog.text
    assert str(_runtime_dir(cfg_dir) / ex.DEFAULT_CONFIG_NAME) in caplog.text
    assert "回退镜像配置" in caplog.text


def test_missing_profile_reference_falls_back(tmp_path: Path, monkeypatch, caplog):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, _config_text(default_profile="ghost"))

    with caplog.at_level(logging.ERROR, logger="executor_lease"):
        bundle = el._executor_bundle(el.LeaseConfig())
    _assert_image_fallback(bundle, cfg_dir)
    assert "default_profile" in caplog.text


def test_secret_field_in_runtime_config_rejected_and_falls_back(
    tmp_path: Path, monkeypatch, caplog
):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    doc = json.loads(_config_text())
    doc["profiles"]["default"]["agents"][0]["token"] = "sentinel-not-a-real-token"
    _write_runtime_config(cfg_dir, json.dumps(doc))

    with caplog.at_level(logging.ERROR, logger="executor_lease"):
        bundle = el._executor_bundle(el.LeaseConfig())
    _assert_image_fallback(bundle, cfg_dir)
    assert "凭据字段" in caplog.text
    assert "sentinel-not-a-real-token" not in json.dumps(bundle)


def test_secret_field_in_overlay_manifest_rejected_and_overlay_disabled(
    tmp_path: Path, monkeypatch, caplog
):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    _write_runtime_config(cfg_dir, _config_text())
    overlay = _overlay_dir(cfg_dir)
    (overlay / "agents").mkdir(parents=True)
    bad = json.loads(_manifest_doc("pi-bad"))
    bad["api_key"] = "sentinel-not-a-real-key"
    (overlay / "agents" / "pi.json").write_text(json.dumps(bad), encoding="utf-8")
    image_pi = (IMAGE_MANIFESTS / "agents" / "pi.json").read_text(encoding="utf-8")

    with caplog.at_level(logging.ERROR, logger="executor_lease"):
        bundle = el._executor_bundle(el.LeaseConfig())
    _assert_image_fallback(bundle, cfg_dir)
    # 回退时 overlay 关闭：清单回到镜像内版本，而不是坏 overlay。
    assert bundle["manifests"]["files"]["agents/pi.json"] == image_pi
    assert bundle["manifests"]["overlay"]["root"] == ""
    assert "凭据字段" in caplog.text


def test_loader_still_rejects_secret_in_runtime_config_text(tmp_path: Path):
    text = _config_text().replace('"version": 1', '"version": 1, "api_key": "sentinel"')
    with pytest.raises(ex.ConfigError, match="凭据字段"):
        ex.load_config(text)


# ── 4. 无运行时文件：与现状一致（零回归） ─────────────────────────────────────


def test_no_runtime_file_matches_image_bundle(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(tmp_path / "cfg-empty"))
    implicit = el._executor_bundle(el.LeaseConfig())
    explicit = el._executor_bundle(el.LeaseConfig(executor_config=str(IMAGE_CONFIG)))
    assert implicit["config"] == explicit["config"] == IMAGE_CONFIG.read_text(encoding="utf-8")
    assert implicit["manifests"]["files"] == explicit["manifests"]["files"]
    assert implicit["manifests"]["dirs"] == explicit["manifests"]["dirs"]
    assert "fallback" not in implicit

    # 真实 bootstrap 仍可渲染且内嵌镜像配置（不引入新依赖/新占位符）。
    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    assert "__EXECUTOR_UNITS__" in code
    assert json.loads(IMAGE_CONFIG.read_text(encoding="utf-8"))["default_profile"] == "default"


# ── 5. 生效时机：每次 build_bootstrap 重新读盘 ─────────────────────────────────


def test_edit_takes_effect_on_next_bootstrap_without_restart(tmp_path: Path, monkeypatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("COLAB_LAB_CONFIG", str(cfg_dir))
    runtime = _write_runtime_config(cfg_dir, _config_text(default_profile="default"))
    cfg = el.LeaseConfig()

    first = el._executor_bundle(cfg)
    assert json.loads(first["config"])["default_profile"] == "default"

    # 同一进程、同一 cfg 对象：只改盘上文件，下一次 build 就换 profile。
    runtime.write_text(_config_text(default_profile="alt"), encoding="utf-8")
    second = el._executor_bundle(cfg)
    assert json.loads(second["config"])["default_profile"] == "alt"

    # 删除运行时文件后立即回到镜像默认（无进程级缓存）。
    runtime.unlink()
    third = el._executor_bundle(cfg)
    assert third["config"] == IMAGE_CONFIG.read_text(encoding="utf-8")
    assert "fallback" not in third


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))
