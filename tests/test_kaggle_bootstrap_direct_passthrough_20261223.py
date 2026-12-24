#!/usr/bin/env python3
"""Kaggle bootstrap direct-fetch 残留小修（tests/test_kaggle_bootstrap_direct_passthrough_20261223.py）。

两处与 Colab direct 形态对齐：
1. ``kaggle/bootstrap.py::start_bridge`` 必须设 ``BRIDGE_CRED_DIRECT_FETCH=1``
   并通过 ``-env-passthrough`` 让 serve 内的 elf 子进程继承；否则 kernel 里
   ``bridge cred install`` 又被重写成 broker 导流形态。
2. ``harness/gitcred_capability.py`` 的通用 helper 常量必须是
   ``!cred-git-helper --direct``（与 colab_templates / workspace_provision 同值）。

冒烟不真起 Kaggle 租约：start_bridge 用假 Popen 捕获真实 argv/env；capability
片段在临时 HOME 里真跑 git config，再读回 pushInsteadOf 双 URL 与 --direct helper。
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import workspace_provision as wp  # noqa: E402

#: 明显占位值，不是任何真实凭据。
CRED_ENV = {
    "BRIDGE_CRED_URL": "https://cred.example",
    "BRIDGE_CRED_TOKEN": "cbt_not-a-real-token-000000",
    "BRIDGE_CRED_EXPIRES": "2030-01-01T00:00:00Z",
    "BRIDGE_CRED_MAX_EXPIRES": "2030-01-02T00:00:00Z",
    "BRIDGE_CRED_ID": "cap-smoke",
    "BRIDGE_CRED_LANE": "kaggle-smoke",
    "BRIDGE_CRED_LEASE": "lease-smoke",
}


class _FakeProc:
    pid = 4242

    def poll(self):
        return None


@pytest.fixture
def boot(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    for key in ("BRIDGE_NAME", "BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_RUNTIME_ID"):
        monkeypatch.delenv(key, raising=False)
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_direct_passthrough", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_start_bridge_sets_and_passes_direct_fetch(boot, monkeypatch, tmp_path):
    seen: dict = {}

    def fake_popen(argv, **kwargs):
        seen["argv"] = list(argv)
        seen["env"] = dict(kwargs["env"])
        return _FakeProc()

    monkeypatch.setattr(boot.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(boot.time, "sleep", lambda _s: None)
    monkeypatch.setattr(boot, "LOG", str(tmp_path / "serve.log"))
    monkeypatch.setattr(boot, "PIDFILE", str(tmp_path / "serve.pid"))

    assert boot.start_bridge("tok-smoke-not-real") == _FakeProc.pid
    argv = seen["argv"]
    idx = argv.index("-env-passthrough")
    assert argv[idx + 1] == "BRIDGE_CRED_DIRECT_FETCH"
    assert seen["env"]["BRIDGE_CRED_DIRECT_FETCH"] == "1"
    assert "tok-smoke-not-real" not in " ".join(argv)


def test_gitcred_capability_generic_helper_is_direct():
    assert gc.CAPABILITY_HELPER == "!cred-git-helper --direct"
    assert gc.CAPABILITY_HELPER == wp.CAPABILITY_HELPER
    assert 'GIT_CRED_CAPABILITY_HELPER = "!cred-git-helper --direct"' in ct._GIT_CRED_CAPABILITY_TEMPLATE


def test_capability_template_generates_direct_fetch_config(monkeypatch, tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    fake_helper = tmp_path / "cred-git-helper"
    fake_helper.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_helper.chmod(0o755)
    stage = tmp_path / "stage"
    stage.mkdir()
    for key, value in CRED_ENV.items():
        monkeypatch.setenv(key, value)

    ns: dict = {"os": os, "shutil": shutil, "subprocess": subprocess}
    exec(compile(ct._GIT_CRED_CAPABILITY_TEMPLATE, "<gitcred-capability>", "exec"), ns)
    ns["GIT_CRED_SCRUB_DIRS"] = (str(stage),)
    ns["GIT_CRED_SCRUB_FILES"] = ()
    ns["GIT_CRED_HELPER_CONFIGS"] = ()
    ns["GIT_CRED_CAPABILITY_HELPER_PATH"] = str(fake_helper)
    state = ns["ensure_git_cred_capability"](homes=(str(home),))
    assert state["helper"] == "!cred-git-helper --direct"

    cfg = home / ".gitconfig"

    def get_all(key: str) -> tuple[int, list[str]]:
        r = subprocess.run(
            ["git", "config", "--file", str(cfg), "--get-all", key],
            capture_output=True,
            text=True,
        )
        return r.returncode, r.stdout.splitlines()

    assert get_all("credential.https://github.com.helper") == (
        0,
        ["!cred-git-helper --direct"],
    )
    rc, pushes = get_all("url.https://cred.example/v1/git/git/github/.pushInsteadOf")
    assert rc == 0
    assert pushes == ["https://github.com/", "git@github.com:"]
    rc, instead = get_all("url.https://cred.example/v1/git/git/github/.insteadOf")
    assert rc != 0 and instead == []
    assert get_all("credential.https://github.com.useHttpPath") == (0, ["true"])
