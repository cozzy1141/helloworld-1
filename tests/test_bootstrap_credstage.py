#!/usr/bin/env python3
"""bootstrap 自带 gitcred staging 的确定性测试（tests/test_bootstrap_credstage.py）。

覆盖任务要求的三项确定性断言，全部用假 staging 目录 + 假 subprocess 注入，
不触网、不读写真实凭据：

1. 假 staging 注入 -> 凭据落位 ~/.config/git/credentials、mode 0600、
   ls-remote rc 记入返回值（且返回值/序列化结果不含任何凭据值）；
2. staging 缺失 -> ensure_git_credentials 明确抛错（不静默放行）；
3. HOME 指到无 .config/git 的临时目录（模拟 HOME=/tmp）-> 自动建目录成功。

另有渲染层断言：colab 租约 bootstrap（executor_lease.build_bootstrap）与
generic kernel-blocking 渲染都内嵌同一份 staging 片段（各一份、可编译、
含 __BRIDGE_GITCRED__ marker 与显式远端），generic 路径默认关闭、
配置 git_cred_stage_roots 后开启。
"""

from __future__ import annotations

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
import provider_bootstrap as pb  # noqa: E402

#: 假凭据哨兵值：只用于断言"值不进返回值"，本身不是任何真实凭据。
SENTINEL = "https://sentinel-user:sentinel-pass@github.com"
EXPLICIT_REMOTE = "https://github.com/stickland1101/colab-lab.git"


class FakeSubprocess:
    """记录 run 调用；ls-remote 可注入 rc，其余返回 rc=0。不触网。"""

    def __init__(self, ls_remote_rc: int = 0) -> None:
        self.calls: list[dict] = []
        self.ls_remote_rc = ls_remote_rc

    def run(self, argv, **kwargs):
        self.calls.append({"argv": list(argv), "kwargs": kwargs})
        rc = self.ls_remote_rc if "ls-remote" in list(argv) else 0
        return SimpleNamespace(returncode=rc, stdout="", stderr="")


def load_snippet(fake_subprocess: FakeSubprocess) -> dict:
    ns: dict = {"os": os, "shutil": shutil, "subprocess": fake_subprocess}
    exec(compile(ct._GIT_CRED_STAGE_TEMPLATE, "<gitcred-stage>", "exec"), ns)
    return ns


def make_stage(root: Path, rel: str = ".git-credentials") -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(SENTINEL + "\n", encoding="utf-8")
    os.chmod(p, 0o600)
    return p


# —— 1) 假 staging 注入：落位 + 0600 + ls-remote rc 记录 ——


def test_fake_staging_lands_credentials_0600_and_records_ls_remote_rc(tmp_path):
    stage = tmp_path / "credstage"
    make_stage(stage, ".git-credentials")
    home = tmp_path / "home"  # 初始不存在，模拟 HOME=/tmp 且无 .config/git
    fake = FakeSubprocess(ls_remote_rc=0)
    ns = load_snippet(fake)
    result = ns["ensure_git_credentials"](stage_roots=[str(stage)], home=str(home))

    dst = home / ".config" / "git" / "credentials"
    assert dst.is_file()
    assert stat.S_IMODE(dst.stat().st_mode) == 0o600
    assert dst.read_text(encoding="utf-8") == SENTINEL + "\n"
    assert result["dst"] == str(dst)
    assert result["mode"] == "0o600"
    assert result["bytes"] == len(SENTINEL) + 1
    assert result["ls_remote_rc"] == 0
    assert set(result) == {"src", "dst", "mode", "bytes", "ls_remote_rc", "default_helper"}

    # credential.helper 写 store；ls-remote 走显式远端 + GIT_TERMINAL_PROMPT=0
    cfg_calls = [c for c in fake.calls if c["argv"][:3] == ["git", "config", "--global"]]
    assert cfg_calls and cfg_calls[0]["argv"][3:] == ["credential.helper", "store"]
    ls_calls = [c for c in fake.calls if "ls-remote" in c["argv"]]
    assert len(ls_calls) == 1
    assert ls_calls[0]["argv"] == ["git", "ls-remote", EXPLICIT_REMOTE, "HEAD"]
    assert ls_calls[0]["kwargs"]["env"]["GIT_TERMINAL_PROMPT"] == "0"

    # 凭据值零泄漏：返回值序列化不含哨兵
    assert SENTINEL not in json.dumps(result, ensure_ascii=False)


def test_ls_remote_rc_recorded_only_on_failure(tmp_path):
    """ls-remote 失败也只记录 rc（不抛、不上抛输出文本）。"""
    stage = tmp_path / "credstage"
    make_stage(stage)
    fake = FakeSubprocess(ls_remote_rc=128)
    ns = load_snippet(fake)
    result = ns["ensure_git_credentials"](stage_roots=[str(stage)], home=str(tmp_path / "h"))
    assert result["ls_remote_rc"] == 128
    assert set(result) == {"src", "dst", "mode", "bytes", "ls_remote_rc", "default_helper"}
    assert SENTINEL not in json.dumps(result, ensure_ascii=False)


@pytest.mark.parametrize("rel", [".git-credentials", ".config/git/credentials", "credentials"])
def test_standard_staging_paths_all_hit(tmp_path, rel):
    stage = tmp_path / ("stage-" + rel.replace("/", "_"))
    make_stage(stage, rel)
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    result = ns["ensure_git_credentials"](stage_roots=[str(stage)], home=str(tmp_path / "h"))
    assert result["src"].endswith(rel)
    assert result["ls_remote_rc"] == 0


# —— 1b) 默认 helper 指向 staged 凭据；缺文件静默跳过 ——


def test_default_helper_written_for_bootstrap_and_session_homes(tmp_path):
    stage_file = make_stage(tmp_path / "gitcred-stage")
    boot_home = tmp_path / "root"
    session_home = tmp_path / "tmp"
    boot_home.mkdir()
    session_home.mkdir()
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    result = ns["ensure_git_default_credential"](
        stage_file=str(stage_file), homes=[str(boot_home), str(session_home)],
        home=str(boot_home),
    )
    assert result == {
        "helper": "store --file=/work/gitcred-stage/.git-credentials",
        "configs": [
            str(boot_home / ".gitconfig"),
            str(session_home / ".gitconfig"),
        ],
        "skipped": False,
    }
    cfg_calls = [c for c in fake.calls if c["argv"][:3] == ["git", "config", "--file"]]
    assert [c["argv"][3:] for c in cfg_calls] == [
        [str(boot_home / ".gitconfig"), "credential.helper",
         "store --file=/work/gitcred-stage/.git-credentials"],
        [str(session_home / ".gitconfig"), "credential.helper",
         "store --file=/work/gitcred-stage/.git-credentials"],
    ]
    assert SENTINEL not in json.dumps(result, ensure_ascii=False)
    assert not tmp_path.joinpath("root", ".gitconfig").exists()  # 假 subprocess 不落盘


def test_default_helper_silently_skips_when_staged_file_missing(tmp_path):
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    missing = tmp_path / "gitcred-stage" / ".git-credentials"
    result = ns["ensure_git_default_credential"](
        stage_file=str(missing), homes=[str(tmp_path / "root")]
    )
    assert result["skipped"] is True
    assert result["configs"] == []
    assert fake.calls == []
    assert not missing.exists(), "缺文件时绝不能创建空凭据文件"


def test_ensure_git_credentials_wires_default_helper(tmp_path):
    stage = tmp_path / "credstage"
    make_stage(stage)
    staged_default = tmp_path / "gitcred-stage" / ".git-credentials"
    make_stage(staged_default.parent)
    boot_home = tmp_path / "root"
    session_home = tmp_path / "tmp"
    boot_home.mkdir()
    session_home.mkdir()
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    # 把片段里的默认路径/HOME 指到临时目录，测试不碰真实 /root、/tmp 配置。
    ns["GIT_CRED_DEFAULT_STAGE_FILE"] = str(staged_default)
    ns["GIT_CRED_SESSION_HOMES"] = (str(session_home),)
    result = ns["ensure_git_credentials"](
        stage_roots=[str(stage)], home=str(boot_home)
    )
    assert result["default_helper"]["skipped"] is False
    assert result["default_helper"]["helper"] == (
        "store --file=/work/gitcred-stage/.git-credentials"
    )
    assert result["default_helper"]["configs"] == [
        str(boot_home / ".gitconfig"), str(session_home / ".gitconfig"),
    ]
    assert SENTINEL not in json.dumps(result, ensure_ascii=False)


# —— 2) staging 缺失：明确失败，不静默放行 ——


def test_missing_staging_fails_explicitly(tmp_path):
    empty_root = tmp_path / "empty-stage"
    empty_root.mkdir()
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    with pytest.raises(RuntimeError, match="staging missing"):
        ns["ensure_git_credentials"](stage_roots=[str(empty_root)], home=str(tmp_path / "h"))
    # 失败时不应落位凭据文件，也不应跑 ls-remote
    assert not (tmp_path / "h" / ".config" / "git" / "credentials").exists()
    assert not [c for c in fake.calls if "ls-remote" in c["argv"]]


# —— 3) HOME=/tmp 且无 .config/git：自动建目录成功 ——


def test_home_without_config_git_autocreated(tmp_path):
    stage = tmp_path / "credstage"
    make_stage(stage)
    home = tmp_path / "tmp"  # 模拟 HOME=/tmp：目录存在但没有 .config/git
    home.mkdir()
    assert not (home / ".config").exists()
    fake = FakeSubprocess()
    ns = load_snippet(fake)
    result = ns["ensure_git_credentials"](stage_roots=[str(stage)], home=str(home))
    assert (home / ".config" / "git").is_dir()
    assert stat.S_IMODE((home / ".config" / "git" / "credentials").stat().st_mode) == 0o600
    assert result["ls_remote_rc"] == 0


# —— 渲染层：colab 租约 bootstrap 与 generic kernel-blocking 各内嵌一份片段 ——


def test_colab_lease_bootstrap_embeds_staging_once_and_compiles():
    import executor_lease as el

    cfg = el.LeaseConfig()
    code = el.build_bootstrap(cfg, "relay-token-sentinel-DO-NOT-LEAK")
    compile(code, "<colab-bootstrap>", "exec")
    assert code.count("def ensure_git_credentials") == 1
    assert "ensure_git_credentials()" in code
    assert "__BRIDGE_GITCRED__" in code
    assert EXPLICIT_REMOTE in code
    # 片段只一份：模板常量出现一次（定义处）
    assert ct._BOOTSTRAP_TEMPLATE.count("def ensure_git_credentials") == 1


def test_kernel_blocking_default_off_and_opt_in_roots():
    spec_off = pb.BootstrapSpec(provider="prized", name="p1", profile="kernel-blocking")
    r_off = pb.render_kernel_blocking(spec_off)
    compile(r_off, "<kb-off>", "exec")
    assert r_off.count("def ensure_git_credentials") == 1
    assert "GIT_CRED_STAGE_ROOTS = []" in r_off
    assert "__BRIDGE_GITCRED__ skipped" in r_off

    spec_on = pb.BootstrapSpec(
        provider="colab",
        name="c1",
        profile="kernel-blocking",
        git_cred_stage_roots=("/work/credstage", "/work/gitcred-stage"),
    )
    r_on = pb.render_kernel_blocking(spec_on)
    compile(r_on, "<kb-on>", "exec")
    assert "GIT_CRED_STAGE_ROOTS = ['/work/credstage', '/work/gitcred-stage']" in r_on
    assert "if GIT_CRED_STAGE_ROOTS:" in r_on  # 运行时按渲染根决定是否 staging
    assert EXPLICIT_REMOTE in r_on
    # 渲染产物不含任何凭据值（片段本身只有路径常量）
    assert SENTINEL not in r_on
    assert spec_on.public()["git_cred_stage_roots"] == ["/work/credstage", "/work/gitcred-stage"]
