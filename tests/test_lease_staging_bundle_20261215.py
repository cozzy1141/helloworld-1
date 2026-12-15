#!/usr/bin/env python3
"""新租约 staging 完整性回归（2026-12-15）。

覆盖两条路径：
- staging 完整：bootstrap 落下 okx_hygiene + gitcred（staged 或 capability）可用
  -> __BRIDGE_STAGING__ ready=true；
- staging 缺失：缺 okx_hygiene 或缺 gitcred -> ready=false、missing 明确、
  不报 ready（且错误文本不含凭据值）。

同时校验 colab / kernel-blocking 渲染都嵌入 staging 源码与自检模板，且
bootstrap 失败/成功分支都保留证据行。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import okx_hygiene as oh  # noqa: E402
import provider_bootstrap as pb  # noqa: E402
import staging_bundle as sb  # noqa: E402


def _staging_defs() -> dict:
    ns: dict = {"__name__": "staging_bundle_fake", "base64": base64, "hashlib": hashlib, "os": os}
    exec(compile(ct._STAGING_BUNDLE_TEMPLATE, "<staging-bundle>", "exec"), ns)
    return ns


CAPABILITY_KEYS = [
    "BRIDGE_CRED_TOKEN",
    "BRIDGE_CRED_RELAY_URL",
    "BRIDGE_CRED_BROKER_URL",
    "BRIDGE_CRED_LEASE_ID",
    "BRIDGE_CRED_TASK_ID",
    "BRIDGE_CRED_REPO",
    "BRIDGE_CRED_SCOPE",
]


def test_staging_complete_path_okx_module_and_capability_ready(tmp_path: Path):
    ns = _staging_defs()
    stage_dir = tmp_path / "staged-harness"
    source = "def clone_lane(*args, **kwargs):\n    return None\n"
    harness = ns["stage_harness_modules"]({"okx_hygiene.py": source}, str(stage_dir), encoding="text")
    assert harness["errors"] == []
    assert harness["modules"][0]["name"] == "okx_hygiene.py"
    assert harness["modules"][0]["path"] == str(stage_dir / "okx_hygiene.py")
    assert (stage_dir / "okx_hygiene.py").read_text() == source
    assert harness["modules"][0]["bytes"] == len(source.encode())
    assert harness["modules"][0]["sha256"] == hashlib.sha256(source.encode()).hexdigest()

    gitcred = {"keys": CAPABILITY_KEYS, "helper_found": True}
    result = ns["staging_self_check"](
        harness, gitcred, capability=True, gitcred_configured=True
    )
    assert result["ready"] is True
    assert result["missing"] == []
    assert result["gitcred"] == {
        "mode": "capability",
        "ready": True,
        "keys": 7,
        "helper_found": True,
    }
    line = ns["STAGING_MARKER"] + " " + json.dumps(result, sort_keys=True)
    assert line.startswith("__BRIDGE_STAGING__ ")
    json.loads(line.split(" ", 1)[1])


def test_staging_complete_path_with_staged_credentials_ready(tmp_path: Path):
    ns = _staging_defs()
    stage_dir = tmp_path / "staged-harness"
    harness = ns["stage_harness_modules"](
        {"okx_hygiene.py": "VALUE = 1\n"}, str(stage_dir), encoding="text"
    )
    # 自检只检查既有 ls-remote 结果与 src 是否存在，不读取凭据内容。
    gitcred = {"src": "/work/gitcred-stage/.git-credentials", "ls_remote_rc": 0}
    result = ns["staging_self_check"](
        harness, gitcred, capability=False, gitcred_configured=True
    )
    assert result["ready"] is True
    assert result["gitcred"] == {
        "mode": "staging",
        "ready": True,
        "ls_remote_rc": 0,
        "staged": True,
    }


def test_staging_missing_paths_report_not_ready(tmp_path: Path):
    ns = _staging_defs()
    empty = tmp_path / "empty-harness"
    missing_harness = ns["staging_self_check"](
        {"dir": str(empty), "modules": [], "errors": []},
        {"src": "", "ls_remote_rc": None, "error": "gitcred staging missing: roots=[]"},
        capability=False,
        gitcred_configured=True,
        module_names=["okx_hygiene.py"],
    )
    assert missing_harness["ready"] is False
    assert missing_harness["missing"] == ["harness_modules", "gitcred"]
    assert missing_harness["harness"]["missing"] == ["okx_hygiene.py"]
    assert missing_harness["gitcred"]["ready"] is False
    assert "error" in missing_harness["gitcred"]

    # harness 完整但 capability 缺 key / helper：仍不 ready。
    stage_dir = tmp_path / "staged-harness"
    harness = ns["stage_harness_modules"](
        {"okx_hygiene.py": "VALUE = 1\n"}, str(stage_dir), encoding="text"
    )
    no_helper = ns["staging_self_check"](
        harness, {"keys": CAPABILITY_KEYS, "helper_found": False},
        capability=True, gitcred_configured=True,
    )
    assert no_helper["ready"] is False
    assert no_helper["missing"] == ["gitcred"]

    short_keys = ns["staging_self_check"](
        harness, {"keys": CAPABILITY_KEYS[:-1], "helper_found": True},
        capability=True, gitcred_configured=True,
    )
    assert short_keys["ready"] is False
    assert short_keys["gitcred"]["keys"] == 6


def test_stage_harness_modules_write_failure_is_not_ready(tmp_path: Path):
    ns = _staging_defs()
    blocker = tmp_path / "not-a-dir"
    blocker.write_text("x")
    harness = ns["stage_harness_modules"](
        {"okx_hygiene.py": "VALUE = 1\n"}, str(blocker), encoding="text"
    )
    assert harness["modules"] == []
    assert harness["errors"]
    result = ns["staging_self_check"](
        harness,
        {"src": "/work/gitcred-stage/.git-credentials", "ls_remote_rc": 0},
        capability=False,
        gitcred_configured=True,
    )
    assert result["ready"] is False
    assert result["missing"] == ["harness_modules"]


def test_gitcred_disabled_is_not_applicable_for_generic_kernel(tmp_path: Path):
    ns = _staging_defs()
    stage_dir = tmp_path / "staged-harness"
    harness = ns["stage_harness_modules"](
        {"okx_hygiene.py": "VALUE = 1\n"}, str(stage_dir), encoding="text"
    )
    result = ns["staging_self_check"](
        harness, {"mode": "disabled"}, capability=False, gitcred_configured=False
    )
    assert result["ready"] is True
    assert result["gitcred"] == {"mode": "disabled", "ready": True}


def test_staging_bundle_collects_okx_hygiene_source_only():
    sources = sb.stage_sources()
    assert set(sources) == {"okx_hygiene.py"}
    decoded = base64.b64decode(sources["okx_hygiene.py"]).decode("utf-8")
    assert "def clone_lane(" in decoded
    assert sb.STAGE_DIR == "/work/.colab-lab/harness"


def test_staging_complete_path_decodes_base64_injected_source(tmp_path: Path):
    ns = _staging_defs()
    source = "STAGED_OKX = True\n"
    encoded = base64.b64encode(source.encode()).decode("ascii")
    stage_dir = tmp_path / "b64-harness"
    harness = ns["stage_harness_modules"]({"okx_hygiene.py": encoded}, str(stage_dir))
    assert harness["errors"] == []
    assert (stage_dir / "okx_hygiene.py").read_text() == source
    assert harness["modules"][0]["sha256"] == hashlib.sha256(source.encode()).hexdigest()


def test_colab_bootstrap_renders_staging_module_and_self_check():
    code = el.build_bootstrap(el.LeaseConfig(), "tok")
    compile(code, "<colab-staging-bootstrap>", "exec")
    assert ct._BOOTSTRAP_TEMPLATE.count("def stage_harness_modules(") == 1
    assert ct._BOOTSTRAP_TEMPLATE.count("def staging_self_check(") == 1
    assert "__BRIDGE_STAGING__" in code
    assert "STAGING-INCOMPLETE" in code
    assert "HARNESS_STAGE_SOURCES = {'okx_hygiene.py':" in code
    assert "/work/.colab-lab/harness" in code
    # 裸源码不进 bootstrap（disk_usage 等维护字符串不得出现在 cell 文本里）。
    assert "disk_usage" not in ct._BOOTSTRAP_TEMPLATE
    assert "def clone_lane(" not in ct._BOOTSTRAP_TEMPLATE
    # 先自检再报 bootstrap ok；不 ready 时 fail。
    idx_staging = code.index("STAGING_MARKER, json.dumps(staging_state")
    idx_fail = code.index('fail("staging incomplete: "')
    assert idx_staging < idx_fail


def test_kernel_blocking_renders_staging_module_and_self_check():
    spec = pb.BootstrapSpec(
        provider="kaggle",
        name="kaggle",
        profile="kernel-blocking",
        git_cred_capability=True,
    )
    rendered = pb.render_kernel_blocking(spec, {"artifacts": []})
    compile(rendered, "<kernel-staging-bootstrap>", "exec")
    assert "__BRIDGE_STAGING__" in rendered
    assert "STAGING-INCOMPLETE" in rendered
    assert "HARNESS_STAGE_SOURCES = {'okx_hygiene.py':" in rendered
    assert "HARNESS_STAGE_DIR = '/work/.colab-lab/harness'" in rendered
    assert "def clone_lane(" not in rendered


def test_lane_instructions_prefers_staged_harness_when_clone_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    staged = tmp_path / "staged"
    staged.mkdir()
    (staged / "okx_hygiene.py").write_text("# staged\n")
    monkeypatch.setattr(oh, "STAGED_HARNESS_DIR", str(staged))
    text = oh.lane_instructions("lane-1", "feat/x")
    assert str(staged) in text

    (staged / "okx_hygiene.py").unlink()
    text_absent = oh.lane_instructions("lane-1", "feat/x")
    assert str(staged) not in text_absent
    assert oh.DEFAULT_HARNESS_DIR in text_absent
