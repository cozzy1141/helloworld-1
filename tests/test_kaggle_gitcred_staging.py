#!/usr/bin/env python3
"""Kaggle bootstrap git credential staging 的离线确定性测试。

全部使用临时 staging + 假 subprocess，不触网、不读写真实凭据：
1. staging 成功：凭据落位 0600、显式远端 ls-remote rc 记录、返回值/日志不含凭据值；
2. staging 缺失：不抛错退出，返回 degraded 状态并输出明确降级 marker（只读 lane 仍可跑）；
3. 与 Colab staging 片段行为一致（同一 helper/常量/返回结构）；
4. ls-remote 失败也显式 degraded，不静默。
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import stat
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402

#: 合成哨兵值，不是任何真实凭据；只用于断言它不进返回值/日志。
SENTINEL = "https://sentinel-kaggle-user:sentinel-pass@github.com"
EXPLICIT_REMOTE = "https://github.com/stickland1101/colab-lab.git"


class FakeSubprocess:
    def __init__(self, ls_remote_rc: int = 0) -> None:
        self.calls: list[dict] = []
        self.ls_remote_rc = ls_remote_rc

    def run(self, argv, **kwargs):
        self.calls.append({"argv": list(argv), "kwargs": kwargs})
        rc = self.ls_remote_rc if "ls-remote" in list(argv) else 0
        return SimpleNamespace(returncode=rc, stdout="", stderr="")


@pytest.fixture
def boot(monkeypatch: pytest.MonkeyPatch):
    for key in ("BRIDGE_NAME", "BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_RUNTIME_ID"):
        monkeypatch.delenv(key, raising=False)
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_gitcred_staging", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_stage(root: Path, rel: str = ".git-credentials") -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(SENTINEL + "\n", encoding="utf-8")
    os.chmod(p, 0o600)
    return p


def _install_fake(boot, monkeypatch, fake: FakeSubprocess):
    monkeypatch.setattr(boot, "subprocess", fake)
    # 默认 staged 文件指到不存在路径，避免本机真实 staging 干扰确定性测试。
    monkeypatch.setattr(boot, "GIT_CRED_DEFAULT_STAGE_FILE", "/nonexistent/kaggle-test-staged")
    monkeypatch.setattr(boot, "GIT_CRED_SESSION_HOMES", ())


# —— 1) staging 成功：0600 + ls-remote 显式远端 + 无凭据回显 ——


def test_kaggle_staging_success_0600_and_no_secret_in_state_or_logs(
    boot, monkeypatch, tmp_path, capsys
):
    stage = tmp_path / "credstage"
    _make_stage(stage)
    home = tmp_path / "home-root"  # 初始不存在，验证自动建 ~/.config/git
    fake = FakeSubprocess(ls_remote_rc=0)
    _install_fake(boot, monkeypatch, fake)

    state = boot.stage_git_credentials(stage_roots=[str(stage)], home=str(home))
    dst = home / ".config" / "git" / "credentials"
    assert dst.is_file()
    assert stat.S_IMODE(dst.stat().st_mode) == 0o600
    assert state["state"] == "staged"
    assert state["degraded"] is False
    assert state["reason"] == ""
    assert state["dst"] == str(dst)
    assert state["mode"] == "0o600"
    assert state["bytes"] == len(SENTINEL) + 1
    assert state["ls_remote_rc"] == 0
    assert SENTINEL not in json.dumps(state, ensure_ascii=False)

    cfg_calls = [c for c in fake.calls if c["argv"][:3] == ["git", "config", "--global"]]
    assert cfg_calls and cfg_calls[0]["argv"][3:] == ["credential.helper", "store"]
    ls_calls = [c for c in fake.calls if "ls-remote" in c["argv"]]
    assert len(ls_calls) == 1
    assert ls_calls[0]["argv"] == ["git", "ls-remote", EXPLICIT_REMOTE, "HEAD"]
    assert ls_calls[0]["kwargs"]["env"]["GIT_TERMINAL_PROMPT"] == "0"

    boot.emit_git_cred_evidence(state)
    out = capsys.readouterr()
    combined = out.out + out.err
    assert "__KAGGLE_GITCRED__" in out.out
    assert "__BRIDGE_GITCRED__" in out.out
    assert "__KAGGLE_GITCRED_DEGRADED__" not in combined
    assert SENTINEL not in combined


# —— 2) staging 缺失：显式 degraded，不抛错、不落凭据、不跑 ls-remote ——


def test_kaggle_staging_missing_is_explicit_degraded_not_silent(
    boot, monkeypatch, tmp_path, capsys
):
    empty = tmp_path / "empty-stage"
    empty.mkdir()
    home = tmp_path / "home"
    fake = FakeSubprocess()
    _install_fake(boot, monkeypatch, fake)

    state = boot.stage_git_credentials(stage_roots=[str(empty)], home=str(home))
    assert state["state"] == "degraded"
    assert state["degraded"] is True
    assert state["reason"] == "staging_missing"
    assert "RuntimeError" in state["error"] and "gitcred staging missing" in state["error"]
    assert not (home / ".config" / "git" / "credentials").exists()
    assert not [c for c in fake.calls if "ls-remote" in c["argv"]]
    assert SENTINEL not in json.dumps(state, ensure_ascii=False)

    boot.emit_git_cred_evidence(state)
    out = capsys.readouterr()
    combined = out.out + out.err
    assert "__KAGGLE_GITCRED_DEGRADED__" in combined
    assert "reason=staging_missing" in combined
    assert '"degraded": true' in out.out
    # 降级路径必须继续，而不是 fail()（不抛 SystemExit/异常）。
    assert "Traceback" not in combined


def test_kaggle_missing_staging_direct_helper_raises_like_colab(boot, monkeypatch, tmp_path):
    empty = tmp_path / "empty-stage"
    empty.mkdir()
    _install_fake(boot, monkeypatch, FakeSubprocess())
    with pytest.raises(RuntimeError, match="gitcred staging missing"):
        boot.ensure_git_credentials(
            stage_roots=[str(empty)], home=str(tmp_path / "h")
        )


# —— 3) ls-remote 自证失败：显式 degraded，仍无凭据回显 ——


def test_kaggle_ls_remote_failure_marks_degraded_and_keeps_rc(
    boot, monkeypatch, tmp_path, capsys
):
    stage = tmp_path / "credstage"
    _make_stage(stage)
    fake = FakeSubprocess(ls_remote_rc=128)
    _install_fake(boot, monkeypatch, fake)

    state = boot.stage_git_credentials(
        stage_roots=[str(stage)], home=str(tmp_path / "home")
    )
    assert state["ls_remote_rc"] == 128
    assert state["degraded"] is True
    assert state["reason"] == "ls_remote_failed"
    assert SENTINEL not in json.dumps(state, ensure_ascii=False)
    boot.emit_git_cred_evidence(state)
    out = capsys.readouterr()
    assert "__KAGGLE_GITCRED_DEGRADED__" in out.out
    assert SENTINEL not in out.out + out.err


# —— 4) 与 Colab staging 片段同一实现：常量与落位结果一致 ——


def test_kaggle_staging_matches_colab_snippet_constants_and_result(
    boot, monkeypatch, tmp_path
):
    stage = tmp_path / "credstage"
    _make_stage(stage)
    home = tmp_path / "shared-home"

    fake_colab = FakeSubprocess(ls_remote_rc=0)
    ns: dict = {"os": os, "shutil": shutil, "subprocess": fake_colab}
    exec(compile(ct._GIT_CRED_STAGE_TEMPLATE, "<colab-gitcred-stage>", "exec"), ns)

    assert boot.GIT_CRED_REMOTE == ns["GIT_CRED_REMOTE"] == EXPLICIT_REMOTE
    assert tuple(boot.GIT_CRED_STAGE_ROOTS) == tuple(ns["GIT_CRED_STAGE_ROOTS"])
    assert tuple(boot.GIT_CRED_STAGE_FILES) == tuple(ns["GIT_CRED_STAGE_FILES"])
    assert boot.GIT_CRED_DEFAULT_HELPER == ns["GIT_CRED_DEFAULT_HELPER"]
    assert tuple(boot.GIT_CRED_SESSION_HOMES) == tuple(ns["GIT_CRED_SESSION_HOMES"])
    ns["GIT_CRED_DEFAULT_STAGE_FILE"] = "/nonexistent/colab-test-staged"
    ns["GIT_CRED_SESSION_HOMES"] = ()

    fake_kaggle = FakeSubprocess(ls_remote_rc=0)
    _install_fake(boot, monkeypatch, fake_kaggle)
    kaggle_result = boot.ensure_git_credentials(
        stage_roots=[str(stage)], home=str(home)
    )
    colab_result = ns["ensure_git_credentials"](
        stage_roots=[str(stage)], home=str(home)
    )
    assert kaggle_result == colab_result
    assert set(kaggle_result) == {
        "src", "dst", "mode", "bytes", "ls_remote_rc", "default_helper"
    }
    assert [c["argv"] for c in fake_kaggle.calls] == [
        c["argv"] for c in fake_colab.calls
    ]


def test_kaggle_bootstrap_main_calls_staging_and_continue_on_degrade():
    """main 里 staging 在 ensure_roots 后执行，且降级 helper 不 fail/raise。"""
    src = (ROOT / "kaggle" / "bootstrap.py").read_text(encoding="utf-8")
    assert "def ensure_git_credentials(" in src
    assert "def ensure_git_default_credential(" in src
    assert "gitcred_state = stage_git_credentials()" in src
    assert "emit_git_cred_evidence(gitcred_state)" in src
    assert src.index("ensure_roots()") < src.index("gitcred_state = stage_git_credentials()")
    # 脚本源码只保留显式远端与路径常量，不含测试哨兵/真实凭据。
    assert SENTINEL not in src
